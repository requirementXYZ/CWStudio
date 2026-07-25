"""CW Studio tray launcher.

Puts a CW Studio icon in the system tray:

  double-click        -> open the landing page (choose Decoder or Keyer)
  right-click menu    -> Open Morse Decoder / Open Morse Keyer,
                         Start or Stop the server, Exit

The server keeps its own heartbeat watchdog, so even if the browser is closed
without touching the tray, the background service exits by itself about 90
seconds later. The tray reflects that: its status line shows whether the
server is currently running.

Pages open in the browser's app mode (no address bar) when Edge or Chrome is
available, falling back to the default browser otherwise.
"""
import os
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.request
import webbrowser

import win32api
import win32con
import win32event
import win32gui
import winerror

LOG = os.path.join(tempfile.gettempdir(), 'cwstudio-tray.log')

FROZEN = getattr(sys, 'frozen', False)
BASE = (os.path.dirname(sys.executable) if FROZEN
        else os.path.dirname(os.path.abspath(__file__)))
PORT = 8321
PORT_RANGE = 10
PORT_FILE = os.path.join(os.environ.get('LOCALAPPDATA') or tempfile.gettempdir(),
                         'CWStudio', 'port')
ICON = os.path.join(BASE, 'cwstudio.ico')


def _alive(port):
    try:
        urllib.request.urlopen('http://localhost:%d/heartbeat' % port, timeout=0.5)
        return True
    except Exception:
        return False


def base_url():
    """The service prefers 8321 but steps up if something else holds it, so
    look for a live instance rather than assuming."""
    global PORT
    if _alive(PORT):
        return 'http://localhost:%d' % PORT
    try:
        with open(PORT_FILE) as f:
            recorded = int(f.read().strip())
        if recorded != PORT and _alive(recorded):
            PORT = recorded
            return 'http://localhost:%d' % PORT
    except (OSError, ValueError):
        pass
    for p in range(8321, 8321 + PORT_RANGE):
        if p != PORT and _alive(p):
            PORT = p
            break
    return 'http://localhost:%d' % PORT

WM_TRAY = win32con.WM_USER + 20
ID_STATUS, ID_DECODER, ID_KEYER, ID_BOTH, ID_STARTSTOP, ID_EXIT = (
    1001, 1002, 1003, 1004, 1005, 1006)


def server_running():
    if _alive(PORT):
        return True
    base_url()          # re-discover in case the service moved to another port
    return _alive(PORT)


def start_server():
    if server_running():
        return True
    if FROZEN:
        cmd = [os.path.join(BASE, 'CWStudioService.exe')]
    else:
        pythonw = os.path.join(os.path.dirname(sys.executable), 'pythonw.exe')
        cmd = [pythonw if os.path.exists(pythonw) else sys.executable,
               os.path.join(BASE, 'server.py')]
    subprocess.Popen(cmd, creationflags=subprocess.CREATE_NO_WINDOW, cwd=BASE)
    for _ in range(25):
        if server_running():
            return True
        time.sleep(0.2)
    return False


def stop_server():
    try:
        urllib.request.urlopen(
            urllib.request.Request(base_url() + '/shutdown', data=b'{}', method='POST'),
            timeout=1.5)
    except Exception:
        pass


def _default_browser_exe():
    """The user's default browser exe, if it is a Chromium browser that
    supports clean --app windows. Firefox has no equivalent, so returns None."""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                r'Software\Microsoft\Windows\Shell\Associations'
                r'\UrlAssociations\https\UserChoice') as k:
            progid = winreg.QueryValueEx(k, 'ProgId')[0]
        if 'Firefox' in progid or 'Mozilla' in progid:
            return None
        with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT,
                            progid + r'\shell\open\command') as k:
            cmd = winreg.QueryValueEx(k, '')[0]
        exe = cmd.split('"')[1] if cmd.startswith('"') else cmd.split(' ')[0]
        return exe if os.path.exists(exe) else None
    except OSError:
        return None


def find_app_browser():
    exe = _default_browser_exe()
    if exe:
        return exe
    for p in (r'%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe',
              r'%ProgramFiles%\Microsoft\Edge\Application\msedge.exe',
              r'%ProgramFiles%\Google\Chrome\Application\chrome.exe',
              r'%LocalAppData%\Google\Chrome\Application\chrome.exe'):
        p = os.path.expandvars(p)
        if os.path.exists(p):
            return p
    return None


def open_page(path, pos=None):
    threading.Thread(target=lambda: _open_page(path, pos), daemon=True).start()


def _open_page(path, pos=None):
    start_server()
    browser = find_app_browser()
    if browser:
        args = [browser, '--app=' + base_url() + path]
        if pos:
            x, y, w, h = pos
            args += ['--window-position=%d,%d' % (x, y),
                     '--window-size=%d,%d' % (w, h)]
        subprocess.Popen(args)
    else:
        webbrowser.open(base_url() + path)


def open_both_tiled():
    """Open both tools, then have the service snap them to each half of the
    screen — browsers ignore placement flags when a browser is already
    running, so the tiling happens at the window-manager level."""
    def run():
        start_server()
        _open_page('/rx.html')
        time.sleep(0.6)
        _open_page('/tx.html')
        try:
            urllib.request.urlopen(
                urllib.request.Request(base_url() + '/tile', data=b'{}', method='POST'),
                timeout=2)
        except Exception:
            pass
    threading.Thread(target=run, daemon=True).start()


class Tray:
    def __init__(self):
        wc = win32gui.WNDCLASS()
        wc.hInstance = win32gui.GetModuleHandle(None)
        wc.lpszClassName = 'CWStudioTray'
        wc.lpfnWndProc = {
            WM_TRAY: self.on_tray,
            win32con.WM_COMMAND: self.on_command,
            win32con.WM_DESTROY: self.on_destroy,
        }
        atom = win32gui.RegisterClass(wc)
        self.hwnd = win32gui.CreateWindow(atom, 'CW Studio', 0, 0, 0, 0, 0,
                                          0, 0, wc.hInstance, None)
        try:
            hicon = win32gui.LoadImage(0, ICON, win32con.IMAGE_ICON, 0, 0,
                                       win32con.LR_LOADFROMFILE | win32con.LR_DEFAULTSIZE)
        except Exception:
            hicon = win32gui.LoadIcon(0, win32con.IDI_APPLICATION)
        self.hicon = hicon
        nid = (self.hwnd, 0,
               win32gui.NIF_ICON | win32gui.NIF_MESSAGE | win32gui.NIF_TIP,
               WM_TRAY, hicon, 'CW Studio')
        win32gui.Shell_NotifyIcon(win32gui.NIM_ADD, nid)

    def balloon(self, title, msg):
        nid = (self.hwnd, 0,
               win32gui.NIF_ICON | win32gui.NIF_INFO,
               WM_TRAY, self.hicon, 'CW Studio', msg, 10, title)
        try:
            win32gui.Shell_NotifyIcon(win32gui.NIM_MODIFY, nid)
        except Exception:
            pass

    def on_tray(self, hwnd, msg, wparam, lparam):
        if lparam == win32con.WM_LBUTTONDBLCLK:
            open_page('/')
        elif lparam == win32con.WM_RBUTTONUP:
            self.show_menu()
        return 0

    def show_menu(self):
        running = server_running()
        menu = win32gui.CreatePopupMenu()
        win32gui.AppendMenu(menu, win32con.MF_STRING | win32con.MF_GRAYED, ID_STATUS,
                            'Server: running' if running else 'Server: stopped')
        win32gui.AppendMenu(menu, win32con.MF_SEPARATOR, 0, '')
        win32gui.AppendMenu(menu, win32con.MF_STRING, ID_DECODER, 'Open Morse Decoder')
        win32gui.AppendMenu(menu, win32con.MF_STRING, ID_KEYER, 'Open Morse Keyer')
        win32gui.AppendMenu(menu, win32con.MF_STRING, ID_BOTH, 'Open both')
        win32gui.AppendMenu(menu, win32con.MF_SEPARATOR, 0, '')
        win32gui.AppendMenu(menu, win32con.MF_STRING, ID_STARTSTOP,
                            'Stop server' if running else 'Start server')
        win32gui.AppendMenu(menu, win32con.MF_SEPARATOR, 0, '')
        win32gui.AppendMenu(menu, win32con.MF_STRING, ID_EXIT, 'Exit')
        pos = win32gui.GetCursorPos()
        win32gui.SetForegroundWindow(self.hwnd)
        win32gui.TrackPopupMenu(menu, win32con.TPM_LEFTALIGN, pos[0], pos[1],
                                0, self.hwnd, None)
        win32gui.PostMessage(self.hwnd, win32con.WM_NULL, 0, 0)

    def on_command(self, hwnd, msg, wparam, lparam):
        cmd = win32gui.LOWORD(wparam)
        if cmd == ID_DECODER:
            open_page('/rx.html')
        elif cmd == ID_KEYER:
            open_page('/tx.html')
        elif cmd == ID_BOTH:
            open_both_tiled()
        elif cmd == ID_STARTSTOP:
            if server_running():
                stop_server()
            else:
                threading.Thread(target=start_server, daemon=True).start()
        elif cmd == ID_EXIT:
            stop_server()
            win32gui.DestroyWindow(self.hwnd)
        return 0

    def on_destroy(self, hwnd, msg, wparam, lparam):
        win32gui.Shell_NotifyIcon(win32gui.NIM_DELETE, (self.hwnd, 0))
        win32gui.PostQuitMessage(0)
        return 0


if __name__ == '__main__':
    try:
        # single instance: a second launch just opens the landing page.
        # The handle must stay referenced for the lifetime of the process —
        # if it is garbage-collected, the mutex disappears with it.
        _MUTEX = win32event.CreateMutex(None, False, 'CWStudioTrayMutex')
        if win32api.GetLastError() == winerror.ERROR_ALREADY_EXISTS:
            _open_page('/')
            sys.exit(0)
        tray = Tray()
        # make launching feel immediate: open the landing page and point at
        # the tray icon (Windows hides new tray icons behind the ^ overflow)
        open_page('/')
        tray.balloon('CW Studio is running',
                     'Find the icon in the system tray — it may be behind '
                     'the ^ overflow arrow. Right-click it for the menu.')
        win32gui.PumpMessages()
    except SystemExit:
        raise
    except Exception:
        with open(LOG, 'a', encoding='utf-8') as f:
            f.write(time.strftime('%Y-%m-%d %H:%M:%S\n'))
            f.write(traceback.format_exc() + '\n')
        raise
