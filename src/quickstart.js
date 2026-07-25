/* CW Studio — first-run quick start.
 *
 * Shows the panel the first time a tool is opened and then stays out of the
 * way. The markup lives in each page so the wording can suit that tool; this
 * only handles showing, dismissing and remembering.
 *
 * Add ?quickstart to the URL to see it again at any time.
 */
(function () {
  'use strict';
  const box = document.getElementById('quickstart');
  if (!box) return;
  const key = box.dataset.qsKey || 'cwstudio-qs';
  const forced = new URLSearchParams(location.search).has('quickstart');

  let suppressed = false;
  try { suppressed = localStorage.getItem(key) === 'hide'; } catch {}

  function close() {
    box.hidden = true;
    const cb = document.getElementById('qsHide');
    try {
      if (cb && cb.checked) localStorage.setItem(key, 'hide');
      else localStorage.removeItem(key);
    } catch {}
  }

  function open() {
    box.hidden = false;
    const cb = document.getElementById('qsHide');
    if (cb) cb.checked = suppressed;
  }

  box.addEventListener('click', (e) => { if (e.target === box) close(); });
  document.querySelectorAll('#quickstart [data-qs-close]')
    .forEach(el => el.addEventListener('click', close));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !box.hidden) { e.stopPropagation(); close(); }
  }, true);

  if (forced || !suppressed) open();
  window.__cwQuickStart = { open, close };
})();
