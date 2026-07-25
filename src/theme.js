/* CW Studio — day / night theme.
 * Shared by every page. Dark is the default; the choice is remembered and
 * follows you across the Decoder, Keyer, launch menu and guide, including
 * windows that are already open.
 */
(function () {
  'use strict';
  const KEY = 'cwstudio-theme';
  let current = 'dark';
  try { current = localStorage.getItem(KEY) || 'dark'; } catch {}

  function apply(theme, announce) {
    document.body.classList.toggle('light', theme === 'light');
    const btn = document.getElementById('btnTheme');
    if (btn) {
      // U+FE0E keeps these as text glyphs; without it they render as a solid
      // emoji block that looks like a smudge in the header
      btn.textContent = theme === 'light' ? '☾︎' : '☀︎';
      btn.title = theme === 'light' ? 'Switch to the dark theme'
                                    : 'Switch to the light theme';
      btn.setAttribute('aria-label', btn.title);
    }
    if (announce) window.dispatchEvent(new CustomEvent('themechange', { detail: theme }));
  }

  function set(theme) {
    current = theme;
    try { localStorage.setItem(KEY, theme); } catch {}
    apply(theme, true);
  }

  apply(current, false);
  const btn = document.getElementById('btnTheme');
  if (btn) btn.addEventListener('click', () => set(current === 'light' ? 'dark' : 'light'));

  // keep other open CW Studio windows in step
  window.addEventListener('storage', (e) => {
    if (e.key === KEY && e.newValue && e.newValue !== current) {
      current = e.newValue;
      apply(current, true);
    }
  });

  window.__cwTheme = { get: () => current, set };
})();
