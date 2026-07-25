#!/usr/bin/env python3
"""CW Studio local service.

Serves the receiver (/) and keyer (/tx.html) pages and bridges the browser to
local hardware that web pages cannot reach directly:

  GET  /rig/status?rig=1|2      -> {available, status, rigType, freq, mode}
  POST /rig/freq {rig, freq}    -> {ok}          transceiver CAT via OmniRig
  POST /rig/rit  {rig, delta|offset}             RIT tuning
  POST /key/config {port, keyLine, pttLine, ...} serial-port keyer setup
  POST /key/text {tokens: [...]}                 queue characters to key
  POST /key/stop | /key/tune {on}                abort / continuous key-down
  GET  /key/status                               keyer progress
  GET|POST /heartbeat                            page keep-alive

Degrades gracefully when OmniRig (www.dxatlas.com/omnirig) or pywin32 is not
installed: the pages simply show the hardware as not connected.

The heartbeat watchdog shuts the service down when all pages are closed
(disable with --stay). Threaded server; COM calls are serialized behind a
lock and each request thread initializes COM for itself.
"""
import ctypes
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from collections import deque
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

PORT = 8321          # preferred; the first free port from here is used
PORT_RANGE = 10      # so another application on 8321 cannot stop CW Studio
PORT_FILE = os.path.join(os.environ.get('LOCALAPPDATA') or tempfile.gettempdir(),
                         'CWStudio', 'port')
# when packaged, the web assets sit next to the executable
ROOT = (os.path.dirname(sys.executable) if getattr(sys, 'frozen', False)
        else os.path.dirname(os.path.abspath(__file__)))

MORSE_TX = {
    'A': '.-', 'B': '-...', 'C': '-.-.', 'D': '-..', 'E': '.', 'F': '..-.',
    'G': '--.', 'H': '....', 'I': '..', 'J': '.---', 'K': '-.-', 'L': '.-..',
    'M': '--', 'N': '-.', 'O': '---', 'P': '.--.', 'Q': '--.-', 'R': '.-.',
    'S': '...', 'T': '-', 'U': '..-', 'V': '...-', 'W': '.--', 'X': '-..-',
    'Y': '-.--', 'Z': '--..',
    '0': '-----', '1': '.----', '2': '..---', '3': '...--', '4': '....-',
    '5': '.....', '6': '-....', '7': '--...', '8': '---..', '9': '----.',
    '.': '.-.-.-', ',': '--..--', '?': '..--..', '-': '-....-', '/': '-..-.',
    '(': '-.--.', ')': '-.--.-', '"': '.-..-.', ':': '---...', ';': '-.-.-.',
    "'": '.----.', '=': '-...-', '+': '.-.-.', '_': '..--.-', '@': '.--.-.',
}


def token_code(token):
    """Morse code for a token: single char, or a prosign like <AR> whose
    letters are sent with no inter-letter gaps."""
    if len(token) > 1 and token.startswith('<'):
        return ''.join(MORSE_TX.get(c, '') for c in token.strip('<>'))
    return MORSE_TX.get(token.upper(), '')


def precise_sleep(secs):
    """Hybrid sleep/spin — Windows timer granularity is too coarse for CW."""
    end = time.perf_counter() + secs
    while True:
        rem = end - time.perf_counter()
        if rem <= 0:
            return
        if rem > 0.004:
            time.sleep(rem - 0.003)


# ---------------------------------------------------------------- serial ports
# One shared handle per COM port, so the keyer (DTR/RTS outputs) and the
# paddle input (CTS/DSR inputs) can use the same port at the same time.
_PORTS = {}
_PORTS_LOCK = threading.Lock()


def open_port(win32file, port):
    with _PORTS_LOCK:
        h = _PORTS.get(port)
        if h is not None:
            return h
        h = win32file.CreateFile('\\\\.\\' + port,
                                 win32file.GENERIC_READ | win32file.GENERIC_WRITE,
                                 0, None, win32file.OPEN_EXISTING, 0, None)
        _PORTS[port] = h
        return h


def close_port(win32file, port):
    with _PORTS_LOCK:
        h = _PORTS.pop(port, None)
    if h is not None:
        try:
            win32file.CloseHandle(h)
        except Exception:
            pass


class SerialKeyer:
    """Keys a transmitter through a serial port's DTR/RTS control lines,
    with optional PTT on the other line and lead/tail delays. Runs its own
    timing thread so keying precision never depends on HTTP round-trips."""

    SET = {('DTR', True): 5, ('DTR', False): 6, ('RTS', True): 3, ('RTS', False): 4}

    def __init__(self):
        self.lock = threading.Lock()
        self.q = deque()
        self.sent = 0
        self.sending = False
        self.tune = False
        self.error = None
        self.handle = None
        self.cfg = {'port': '', 'keyLine': 'DTR', 'pttLine': 'NONE',
                    'pttLeadMs': 50, 'pttTailMs': 300,
                    'wpm': 25, 'ratio': 3.0, 'weight': 0}
        self.wake = threading.Event()
        try:
            import win32file
            self.win32file = win32file
            try:
                ctypes.windll.winmm.timeBeginPeriod(1)
            except Exception:
                pass
        except ImportError:
            self.win32file = None
            self.error = 'pywin32 not installed'
        threading.Thread(target=self._run, daemon=True).start()

    def configure(self, cfg):
        with self.lock:
            if cfg.get('port') is not None and cfg.get('port') != self.cfg['port']:
                self._close()
            for k, v in cfg.items():
                if k in self.cfg:
                    self.cfg[k] = v
        return self.status()

    def _open(self):
        if self.handle is not None:
            return True
        if self.win32file is None:
            return False
        if not self.cfg['port']:
            self.error = 'no serial port configured'
            return False
        try:
            self.handle = open_port(self.win32file, self.cfg['port'])
            self._line('DTR', False)
            self._line('RTS', False)
            self.error = None
            return True
        except Exception as e:
            self.handle = None
            self.error = f'cannot open {self.cfg["port"]}: {e}'
            return False

    def _close(self):
        if self.handle is not None:
            try:
                self._line('DTR', False)
                self._line('RTS', False)
            except Exception:
                pass
            close_port(self.win32file, self.cfg['port'])
        self.handle = None

    def _line(self, line, on):
        self.win32file.EscapeCommFunction(self.handle, self.SET[(line, on)])

    def _key(self, on):
        if self.handle is not None:
            self._line(self.cfg['keyLine'], on)

    def _ptt(self, on):
        if self.handle is not None and self.cfg['pttLine'] in ('DTR', 'RTS'):
            self._line(self.cfg['pttLine'], on)

    def enqueue(self, tokens):
        with self.lock:
            self.q.extend(tokens)
        self.wake.set()

    def stop(self):
        with self.lock:
            self.q.clear()
            self.tune = False
            self.sent = 0
        self.wake.set()

    def set_tune(self, on):
        with self.lock:
            self.tune = bool(on)
        self.wake.set()

    def status(self):
        with self.lock:
            return {'available': self.win32file is not None,
                    'queued': len(self.q), 'sent': self.sent,
                    'sending': self.sending or bool(self.q),
                    'tune': self.tune,
                    'portOpen': self.handle is not None,
                    'error': self.error}

    def _run(self):
        ptt_on = False
        while True:
            self.wake.wait(timeout=0.1)
            self.wake.clear()
            if self.tune:
                if self._open():
                    self._ptt(True)
                    self._key(True)
                    while self.tune:
                        time.sleep(0.05)
                    self._key(False)
                    self._ptt(False)
                    ptt_on = False
                else:
                    with self.lock:
                        self.tune = False
                continue
            if not self.q:
                if ptt_on:
                    deadline = time.time() + self.cfg['pttTailMs'] / 1000
                    while time.time() < deadline and not self.q and not self.tune:
                        time.sleep(0.02)
                    if not self.q:
                        self._ptt(False)
                        ptt_on = False
                continue
            if not self._open():
                with self.lock:
                    self.q.clear()
                continue
            with self.lock:
                cfg = dict(self.cfg)
                token = self.q.popleft()
                self.sending = True
            dot = 1.2 / max(cfg['wpm'], 5)
            w = dot * cfg['weight'] / 100.0
            if not ptt_on:
                self._ptt(True)
                ptt_on = True
                precise_sleep(cfg['pttLeadMs'] / 1000)
            if token == ' ':
                precise_sleep(max(dot * 4 - w, 0))   # char gap already elapsed
            else:
                code = token_code(token)
                for i, el in enumerate(code):
                    self._key(True)
                    precise_sleep(max((dot if el == '.' else dot * cfg['ratio']) + w, 0.001))
                    self._key(False)
                    if i < len(code) - 1:
                        precise_sleep(max(dot - w, 0.001))
                precise_sleep(max(dot * 3 - w, 0.001))
            with self.lock:
                self.sent += 1
                self.sending = bool(self.q)


class OmniRigBridge:
    """All COM access is serialized behind a lock and every request thread
    initializes COM for itself (ThreadingHTTPServer handles each request on
    its own thread)."""

    def __init__(self):
        self.om = None
        self.lock = threading.Lock()
        try:
            import win32com.client  # noqa: F401
            import pythoncom
            self.win32com = win32com.client
            self.pythoncom = pythoncom
            self.error = None
        except ImportError:
            self.win32com = None
            self.pythoncom = None
            self.error = 'pywin32 not installed (pip install pywin32)'

    def _ensure(self):
        if self.win32com is None:
            return False
        try:
            self.pythoncom.CoInitialize()
        except Exception:
            pass
        if self.om is not None:
            return True
        try:
            self.om = self.win32com.Dispatch('OmniRig.OmniRigX')
            self.error = None
            return True
        except Exception:
            self.om = None
            self.error = 'OmniRig not installed or not running'
            return False

    def _rig(self, n):
        return self.om.Rig2 if n == 2 else self.om.Rig1

    def status(self, n):
        with self.lock:
            if not self._ensure():
                return {'available': False, 'reason': self.error}
            try:
                r = self._rig(n)
                freq = r.Freq or r.FreqA or 0
                return {
                    'available': True,
                    'status': str(r.StatusStr),
                    'rigType': str(r.RigType),
                    'freq': int(freq),
                    'mode': int(r.Mode),
                }
            except Exception as e:
                self.om = None  # stale COM ref — re-dispatch on next call
                return {'available': False, 'reason': f'OmniRig error: {e}'}

    def set_freq(self, n, freq):
        with self.lock:
            if not self._ensure():
                return {'ok': False, 'reason': self.error}
            try:
                r = self._rig(n)
                try:
                    r.Freq = int(freq)
                except Exception:
                    r.FreqA = int(freq)
                return {'ok': True}
            except Exception as e:
                return {'ok': False, 'reason': str(e)}

    def set_rit(self, n, data):
        with self.lock:
            if not self._ensure():
                return {'ok': False, 'reason': self.error}
            try:
                r = self._rig(n)
                if 'offset' in data:
                    r.RitOffset = int(data['offset'])
                else:
                    r.RitOffset = int(r.RitOffset) + int(data.get('delta', 0))
                return {'ok': True}
            except Exception as e:
                return {'ok': False, 'reason': f'RIT not supported by this rig? {e}'}


class PaddleInput:
    """Reads a Morse key or paddle wired to a serial port's input lines
    (CTS = dit / straight key, DSR = dah). Polls at ~1 ms and streams
    transitions to the keyer page over server-sent events, where they drive
    the same iambic engine as the keyboard and on-screen pads."""

    MS_CTS_ON = 0x0010
    MS_DSR_ON = 0x0020

    def __init__(self):
        self.enabled = False
        self.port = ''
        self.handle = None
        self.error = None
        self.state = (False, False)
        self.listeners = []
        self.lock = threading.Lock()
        try:
            import win32file
            self.win32file = win32file
        except ImportError:
            self.win32file = None
            self.error = 'pywin32 not installed'
        threading.Thread(target=self._run, daemon=True).start()

    def configure(self, enabled, port):
        with self.lock:
            port = (port or '').strip().upper()
            if port != self.port:
                if self.handle is not None:
                    close_port(self.win32file, self.port)
                    self.handle = None
                self.port = port
                self.error = None
            self.enabled = bool(enabled) and self.win32file is not None
        return self.status()

    def status(self):
        return {'enabled': self.enabled, 'port': self.port,
                'available': self.win32file is not None,
                'open': self.handle is not None, 'error': self.error,
                'dit': self.state[0], 'dah': self.state[1]}

    def add_listener(self, q):
        with self.lock:
            self.listeners.append(q)

    def remove_listener(self, q):
        with self.lock:
            if q in self.listeners:
                self.listeners.remove(q)

    def _run(self):
        while True:
            if not self.enabled or not self.port or self.win32file is None:
                time.sleep(0.2)
                continue
            if self.handle is None:
                try:
                    self.handle = open_port(self.win32file, self.port)
                    self.error = None
                except Exception as e:
                    self.error = f'cannot open {self.port}: {e}'
                    time.sleep(1.0)
                    continue
            try:
                flags = self.win32file.GetCommModemStatus(self.handle)
            except Exception as e:
                self.error = f'port error: {e}'
                close_port(self.win32file, self.port)
                self.handle = None
                continue
            now = (bool(flags & self.MS_CTS_ON), bool(flags & self.MS_DSR_ON))
            if now != self.state:
                self.state = now
                evt = json.dumps({'dit': now[0], 'dah': now[1]})
                with self.lock:
                    for q in self.listeners:
                        q.put(evt)
            time.sleep(0.001)


# ---------------------------------------------------------------- window tiling
# Browsers routinely ignore window-placement hints (an existing browser
# process discards --window-position; named windows ignore window.open
# features), so "open both side by side" is done the reliable way: find the
# two CW Studio windows on the desktop and snap them to each half.

try:
    # so window coordinates are true pixels on scaled / mixed-DPI displays
    ctypes.windll.shcore.SetProcessDpiAwareness(2)   # per-monitor aware
except Exception:
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass


def _tile_attempt():
    import win32api
    import win32con
    import win32gui

    found = {}

    def cb(hwnd, _):
        if not win32gui.IsWindowVisible(hwnd):
            return
        title = win32gui.GetWindowText(hwnd)
        if 'CW Studio' not in title:
            return
        for key in ('Morse Decoder', 'Morse Keyer'):
            if key in title:
                found[key] = (hwnd, title)

    win32gui.EnumWindows(cb, None)
    if not found:
        return {}

    # Tile on the monitor the windows are actually on — not always the
    # primary — so this works on multi-monitor setups. Whatever the monitor's
    # size, each tool gets exactly half of its work area, which is what makes
    # it correct on ultrawide screens as well as laptops.
    anchor = next(iter(found.values()))[0]
    try:
        mon = win32api.MonitorFromWindow(anchor, win32con.MONITOR_DEFAULTTONEAREST)
        left, top, right, bottom = win32api.GetMonitorInfo(mon)['Work']
    except Exception:
        left, top, right, bottom = win32api.GetMonitorInfo(
            win32api.MonitorFromPoint((0, 0)))['Work']

    half = (right - left) // 2
    targets = {
        'Morse Decoder': (left, top, half, bottom - top),
        'Morse Keyer': (left + half, top, right - left - half, bottom - top),
    }
    for key, (hwnd, _title) in found.items():
        x, y, w, h = targets[key]
        try:
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
            win32gui.SetWindowPos(hwnd, 0, x, y, w, h,
                                  win32con.SWP_NOZORDER | win32con.SWP_SHOWWINDOW)
        except Exception:
            pass
    return {k: v[1] for k, v in found.items()}


def tile_soon():
    """Retry in the background until both windows exist (they may still be
    opening when the request arrives), snapping whatever is found."""
    def run():
        deadline = time.time() + 8
        while time.time() < deadline:
            try:
                if len(_tile_attempt()) == 2:
                    return
            except Exception:
                return
            time.sleep(0.4)
    threading.Thread(target=run, daemon=True).start()


def _default_browser_exe():
    """Path to the user's *default* browser executable, if it is a
    Chromium-based one that supports --app windows (Chrome, Edge, Brave,
    Vivaldi, Opera). Firefox has no app-window equivalent, so None is returned
    and the caller falls back to a plain browser open."""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                r'Software\Microsoft\Windows\Shell\Associations'
                r'\UrlAssociations\https\UserChoice') as k:
            progid = winreg.QueryValueEx(k, 'ProgId')[0]
    except OSError:
        return None
    if 'Firefox' in progid or 'Mozilla' in progid:
        return None  # no --app support
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT,
                            progid + r'\shell\open\command') as k:
            cmd = winreg.QueryValueEx(k, '')[0]
    except OSError:
        return None
    # command looks like:  "C:\...\chrome.exe" -- "%1"
    exe = cmd.split('"')[1] if cmd.startswith('"') else cmd.split(' ')[0]
    return exe if os.path.exists(exe) else None


def find_app_browser():
    # prefer the user's own default browser so app windows open where they
    # expect, then fall back to any Chromium browser we can find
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


def open_tools(paths):
    """Open one or more tools as their own browser windows and tile them.

    A page cannot reliably do this itself — browsers allow only one popup per
    click, so a page asking for two windows gets the second one blocked. The
    service has no such limit, so the launch menu delegates here.
    """
    def run():
        browser = find_app_browser()
        base = 'http://localhost:%d' % PORT
        for i, path in enumerate(paths):
            try:
                if browser:
                    subprocess.Popen([browser, '--app=' + base + path])
                else:
                    webbrowser.open(base + path)
            except Exception:
                pass
            if i < len(paths) - 1:
                time.sleep(0.6)
        if len(paths) > 1:
            tile_soon()
    threading.Thread(target=run, daemon=True).start()


def list_serial_ports():
    """COM ports currently present, from the registry's live device map."""
    ports = []
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                            r'HARDWARE\DEVICEMAP\SERIALCOMM') as key:
            i = 0
            while True:
                try:
                    _, val, _ = winreg.EnumValue(key, i)
                    ports.append(str(val))
                    i += 1
                except OSError:
                    break
    except OSError:
        pass
    return sorted(ports, key=lambda p: (len(p), p))


bridge = OmniRigBridge()
keyer = SerialKeyer()
paddle = PaddleInput()

# ---------------------------------------------------------------- transmit safety
# Anything that can put a signal on the air is fenced off from the decoder.
#
#   1. The keying API is only honoured for requests that came from the Keyer
#      page. A browser sets Referer itself and a page cannot forge it, so the
#      Decoder cannot reach these endpoints even by mistake.
#   2. The Keyer page has to keep checking in. If it is closed, crashes, or
#      the machine locks up, keying stops within seconds rather than leaving a
#      key held down — a stuck TUNE would otherwise sit on the air until the
#      service itself timed out.
TX_DEADMAN_S = 6.0
TX = {'alive': 0.0, 'armed': False}


def _from_keyer_page(handler):
    try:
        return urlparse(handler.headers.get('Referer') or '').path == '/tx.html'
    except ValueError:
        return False


def _tx_disarm(reason):
    TX['armed'] = False
    try:
        keyer.set_tune(False)
        keyer.stop()
        keyer.configure({'port': ''})   # drops the handle, so the lines fall
    except Exception:
        pass
    print(f'CW Studio: keying stopped ({reason})', flush=True)


def _tx_watchdog():
    while True:
        time.sleep(1.0)
        if TX['armed'] and time.time() - TX['alive'] > TX_DEADMAN_S:
            _tx_disarm('the Keyer page stopped responding')

# ---------------------------------------------------------------- watchdog
# The pages send a heartbeat every few seconds; when the browser closes, the
# beats stop and the server exits so no orphan service is left running.
# Start with a long grace period (browser not opened yet), then require a
# beat every 90 s. Disable with:  python server.py --stay
LAST_BEAT = {'t': None}


def _watchdog():
    started = time.time()
    while True:
        time.sleep(5)
        if LAST_BEAT['t'] is None:
            if time.time() - started > 900:
                os._exit(0)
        elif time.time() - LAST_BEAT['t'] > 90:
            os._exit(0)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith('/rig/status'):
            q = parse_qs(urlparse(self.path).query)
            n = int(q.get('rig', ['1'])[0])
            return self._json(bridge.status(n))
        if self.path.startswith('/ports'):
            return self._json({'ports': list_serial_ports()})
        if self.path.startswith('/key/status'):
            return self._json(keyer.status())
        if self.path.startswith('/key/paddle-stream'):
            return self._paddle_stream()
        if self.path.startswith('/key/paddle'):
            return self._json(paddle.status())
        if self.path.startswith('/heartbeat'):
            LAST_BEAT['t'] = time.time()
            return self._json({'ok': True})
        return super().do_GET()

    def _paddle_stream(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        q = queue.Queue()
        paddle.add_listener(q)
        try:
            first = json.dumps({'dit': paddle.state[0], 'dah': paddle.state[1]})
            self.wfile.write(f'data: {first}\n\n'.encode())
            self.wfile.flush()
            while True:
                try:
                    evt = q.get(timeout=10)
                except queue.Empty:
                    self.wfile.write(b': keepalive\n\n')
                    self.wfile.flush()
                    continue
                self.wfile.write(f'data: {evt}\n\n'.encode())
                self.wfile.flush()
        except (ConnectionAbortedError, BrokenPipeError, OSError):
            pass
        finally:
            paddle.remove_listener(q)

    def do_POST(self):
        if self.path.startswith('/heartbeat'):
            LAST_BEAT['t'] = time.time()
            return self._json({'ok': True})
        length = int(self.headers.get('Content-Length', 0))
        try:
            data = json.loads(self.rfile.read(length) or b'{}')
        except ValueError as e:
            return self._json({'ok': False, 'reason': str(e)}, 400)
        try:
            if self.path in ('/rig/freq', '/rig/rit'):
                n = int(data.get('rig', 1))
                if self.path == '/rig/freq':
                    return self._json(bridge.set_freq(n, int(data.get('freq', 0))))
                return self._json(bridge.set_rit(n, data))
            if self.path.startswith('/key/') and self.path != '/key/paddle':
                # only the Keyer page may reach anything that can transmit
                if not _from_keyer_page(self):
                    return self._json(
                        {'ok': False,
                         'reason': 'the transmit API is only available to the Keyer'},
                        403)
            if self.path == '/key/alive':
                TX['alive'] = time.time()
                TX['armed'] = bool(data.get('armed', True))
                return self._json({'ok': True})
            if self.path == '/key/config':
                TX['alive'] = time.time()
                TX['armed'] = True
                return self._json(keyer.configure(data))
            if self.path == '/key/text':
                if not TX['armed']:
                    return self._json({'ok': False, 'reason': 'keying is not armed'}, 409)
                TX['alive'] = time.time()
                keyer.enqueue([t for t in data.get('tokens', []) if isinstance(t, str)])
                return self._json(keyer.status())
            if self.path == '/key/stop':
                keyer.stop()
                return self._json(keyer.status())
            if self.path == '/key/tune':
                on = bool(data.get('on', False))
                if on and not TX['armed']:
                    return self._json({'ok': False, 'reason': 'keying is not armed'}, 409)
                TX['alive'] = time.time()
                keyer.set_tune(on)
                return self._json(keyer.status())
            if self.path == '/key/disarm':
                _tx_disarm('the Keyer page asked to stop')
                return self._json({'ok': True})
            if self.path == '/key/paddle':
                return self._json(paddle.configure(data.get('enabled', False),
                                                   data.get('port', '')))
            if self.path == '/open':
                targets = [t for t in data.get('targets', [])
                           if isinstance(t, str) and t.startswith('/')]
                if not targets:
                    return self._json({'ok': False, 'reason': 'no targets'}, 400)
                open_tools(targets)
                return self._json({'ok': True, 'opened': targets})
            if self.path == '/tile':
                if data.get('probe'):
                    try:
                        return self._json({'ok': True, 'found': _tile_attempt()})
                    except Exception as e:
                        return self._json({'ok': False, 'reason': str(e)})
                tile_soon()
                return self._json({'ok': True})
            if self.path == '/shutdown':
                # localhost-only server; used by the tray launcher's Stop item
                self._json({'ok': True})
                threading.Timer(0.3, lambda: os._exit(0)).start()
                return
        except (ValueError, KeyError) as e:
            return self._json({'ok': False, 'reason': str(e)}, 400)
        self.send_error(404)


def serve():
    """Bind the first free port at or above the preferred one, so that another
    application already holding 8321 cannot stop CW Studio from starting. The
    chosen port is recorded for the tray launcher to find."""
    global PORT
    last = None
    for candidate in range(PORT, PORT + PORT_RANGE):
        try:
            srv = ThreadingHTTPServer(('127.0.0.1', candidate), Handler)
        except OSError as e:
            last = e
            continue
        PORT = candidate
        try:
            os.makedirs(os.path.dirname(PORT_FILE), exist_ok=True)
            with open(PORT_FILE, 'w') as f:
                f.write(str(candidate))
        except OSError:
            pass
        return srv
    raise last


if __name__ == '__main__':
    if '--stay' not in sys.argv:
        threading.Thread(target=_watchdog, daemon=True).start()
    threading.Thread(target=_tx_watchdog, daemon=True).start()
    server = serve()
    print(f'CW Studio: http://localhost:{PORT}  (rx: /  keyer: /tx.html)', flush=True)
    server.serve_forever()
