/* CW Studio — Morse keyer
 * Type-ahead keyboard sending, macros with substitutions, iambic paddle,
 * sidetone (clean keyed sine for SSB-audio transmit), and hardware keying
 * through the local bridge's serial-port endpoints.
 */
'use strict';

const MORSE_TX = {
  'A':'.-','B':'-...','C':'-.-.','D':'-..','E':'.','F':'..-.','G':'--.',
  'H':'....','I':'..','J':'.---','K':'-.-','L':'.-..','M':'--','N':'-.',
  'O':'---','P':'.--.','Q':'--.-','R':'.-.','S':'...','T':'-','U':'..-',
  'V':'...-','W':'.--','X':'-..-','Y':'-.--','Z':'--..',
  '0':'-----','1':'.----','2':'..---','3':'...--','4':'....-','5':'.....',
  '6':'-....','7':'--...','8':'---..','9':'----.',
  '.':'.-.-.-',',':'--..--','?':'..--..','-':'-....-','/':'-..-.',
  '(':'-.--.',')':'-.--.-','"':'.-..-.',':':'---...',';':'-.-.-.',
  "'":'.----.','=':'-...-','+':'.-.-.','_':'..--.-','@':'.--.-.',
};
const CODE_TO_CHAR = Object.fromEntries(Object.entries(MORSE_TX).map(([c, m]) => [m, c]));

const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

const K = {
  ac: null, osc: null, keyGain: null, master: null,
  powered: false,
  tokens: [],          // {t, el, state: 'pend'|'sched'|'now'|'sent'}
  schedIdx: 0,         // next token to schedule (sidetone mode)
  at: 0,               // audio-time cursor
  timers: new Set(),
  prosignBuf: null,
  tune: false,
  serial: false,       // hardware keying active
  serialTokens: [],    // tokens shipped to the bridge, in order
  beaconNextAt: Infinity,
};

function tp() {   // timing parameters
  const wpm = +$('txWpm').value;
  const dot = 1.2 / wpm;
  const w = dot * (+$('txWeight').value) / 100;
  return {
    wpm, dot, w,
    dash: dot * (+$('txRatio').value),
    farns: +$('txFarns').value,
    edge: (+$('txEdge').value) / 1000,
    vol: (+$('txVol').value) / 100,
  };
}

// ---------------------------------------------------------------- audio
async function power() {
  if (K.powered) return;
  K.ac = new AudioContext();
  K.master = K.ac.createGain();
  K.master.gain.value = tp().vol;
  K.keyGain = K.ac.createGain();
  K.keyGain.gain.value = 0;
  K.osc = K.ac.createOscillator();
  K.osc.frequency.value = +$('txPitch').value;
  K.osc.connect(K.keyGain).connect(K.master).connect(K.ac.destination);
  K.osc.start();
  await K.ac.resume();
  K.powered = true;
  $('btnPower').textContent = '⏻ On';
  $('btnPower').classList.remove('primary');
  $('btnPower').classList.add('toggled');
  setMsg('powered — click the transmission window and type');
  $('txText').focus();
}

// schedule one token's audio starting at K.at; returns [start, end]
function scheduleTokenAudio(tok) {
  const { dot, dash, w, farns, edge } = tp();
  const start = K.at;
  const p = K.keyGain.gain;
  if (tok.t === ' ') {
    K.at += dot * 4 * farns - w;      // char gap (3) already elapsed → total 7
    return [start, K.at];
  }
  const code = tok.t.startsWith('<') ? tokenProsignCode(tok.t) : MORSE_TX[tok.t];
  for (let i = 0; i < code.length; i++) {
    const dur = (code[i] === '.' ? dot : dash) + w;
    p.setValueAtTime(0, K.at);
    p.linearRampToValueAtTime(1, K.at + edge);
    p.setValueAtTime(1, K.at + dur - edge);
    p.linearRampToValueAtTime(0, K.at + dur);
    K.at += dur;
    if (i < code.length - 1) K.at += dot - w;
  }
  K.at += dot * 3 * farns - w;        // inter-character gap
  return [start, K.at - (dot * 3 * farns - w)];
}

function tokenProsignCode(t) {
  return t.slice(1, -1).split('').map(c => MORSE_TX[c] || '').join('');
}

// ---------------------------------------------------------------- queue
function addToken(t) {
  if (t !== ' ' && !t.startsWith('<') && !MORSE_TX[t]) return;
  if (t.startsWith('<') && !tokenProsignCode(t)) return;
  const el = document.createElement('span');
  el.className = 'pend';
  el.textContent = t;
  const caret = $('txText').querySelector('.caret');
  $('txText').insertBefore(el, caret);
  const tok = { t, el, state: 'pend' };
  K.tokens.push(tok);
  if (K.serial) {
    K.serialTokens.push(tok);
    postJSON('/key/text', { tokens: [t] });
  }
  $('txText').scrollTop = $('txText').scrollHeight;
}

function backspace() {
  for (let i = K.tokens.length - 1; i >= 0; i--) {
    if (K.tokens[i].state === 'pend') {
      if (K.serial) return;   // bridge owns the queue — no unsend over the wire
      K.tokens[i].el.remove();
      K.tokens.splice(i, 1);
      return;
    }
    if (K.tokens[i].state !== 'pend') return;
  }
}

function stopAll() {
  for (const id of K.timers) clearTimeout(id);
  K.timers.clear();
  if (K.powered) {
    K.keyGain.gain.cancelScheduledValues(K.ac.currentTime);
    K.keyGain.gain.setTargetAtTime(0, K.ac.currentTime, 0.003);
    K.at = K.ac.currentTime;
  }
  // drop unsent tokens from the display
  K.tokens = K.tokens.filter(tok => {
    if (tok.state === 'sent') return true;
    tok.el.remove();
    return false;
  });
  K.schedIdx = K.tokens.length;
  K.serialTokens = K.serialTokens.filter(t => t.state === 'sent');
  if (K.serial) { postJSON('/key/stop', {}); K.serialTokens = []; }
  if (K.tune) toggleTune(false);
  keyLamp(false);
  setMsg('stopped');
}

function clearLog() {
  stopAll();
  const box = $('txText');
  box.innerHTML = '<span class="caret"></span>';
  K.tokens = [];
  K.schedIdx = 0;
  K.serialTokens = [];
  if (K.serial) postJSON('/key/stop', {});
}

function markTok(tok, state) {
  tok.state = state;
  tok.el.className = state === 'now' ? 'now' : state === 'sent' ? 'sent' : 'pend';
}

function timer(fn, ms) {
  const id = setTimeout(() => { K.timers.delete(id); fn(); }, ms);
  K.timers.add(id);
}

// sidetone scheduler — small lookahead keeps the type-ahead buffer editable
function schedTick() {
  if (!K.powered || K.serial || K.tune) return;
  const now = K.ac.currentTime;
  if (K.at < now) K.at = now + 0.05;
  while (K.schedIdx < K.tokens.length && K.at < now + 0.45) {
    const tok = K.tokens[K.schedIdx++];
    const [start, end] = scheduleTokenAudio(tok);
    markTok(tok, 'sched');
    timer(() => { markTok(tok, 'now'); keyLamp(true); }, (start - K.ac.currentTime) * 1000);
    timer(() => {
      markTok(tok, 'sent');
      if (K.schedIdx >= K.tokens.length && K.tokens.every(t => t.state === 'sent')) {
        keyLamp(false);
        K.beaconNextAt = Date.now() + (+$('beaconSecs').value) * 1000;
      }
    }, (end - K.ac.currentTime) * 1000);
  }
}
setInterval(schedTick, 90);

function keyLamp(on) { $('keyLamp').classList.toggle('on', on); }

// ---------------------------------------------------------------- tokenizing
function tokenize(text) {
  const out = [];
  let i = 0;
  const s = text.toUpperCase();
  while (i < s.length) {
    const c = s[i];
    if (c === '<') {
      const j = s.indexOf('>', i);
      if (j > i) { out.push(s.slice(i, j + 1)); i = j + 1; continue; }
      i++; continue;
    }
    if (c === ' ' || c === '\n') out.push(' ');
    else if (MORSE_TX[c]) out.push(c);
    i++;
  }
  return out;
}

function sendText(text) {
  const toks = tokenize(text);
  if (!toks.length) return;
  const last = K.tokens[K.tokens.length - 1];
  if (last && last.t !== ' ') addToken(' ');
  toks.forEach(addToken);
}

// ---------------------------------------------------------------- macros
const DEFAULT_MACROS = [
  { label: 'CQ', text: 'CQ CQ CQ DE %m %m %m K' },
  { label: 'Reply', text: '%c DE %m %m K' },
  { label: 'Report', text: '%c UR RST %r %r BK' },
  { label: 'Exchange', text: 'TU %r %s %s' },
  { label: 'TU QRZ', text: 'TU 73 %c DE %m QRZ?' },
  { label: 'AGN', text: 'AGN AGN BK' },
  { label: 'My call', text: '%m' },
  { label: '73', text: '73 GL ES CUL %c DE %m <SK>' },
];
let macros = JSON.parse(localStorage.getItem('cwstudio-macros') || 'null') || DEFAULT_MACROS;
let editingMacros = false;

function expandMacro(text) {
  const serial = $('fSerial').value;
  const out = text
    .replaceAll('%m', $('fMyCall').value.toUpperCase() || 'N0CALL')
    .replaceAll('%c', $('fCall').value.toUpperCase())
    .replaceAll('%n', $('fName').value.toUpperCase())
    .replaceAll('%r', $('fRst').value)
    .replaceAll('%s', serial);
  // one QSO, one serial: increment once no matter how often %s appears
  if (text.includes('%s')) {
    const num = parseInt(serial, 10);
    if (!isNaN(num)) $('fSerial').value = String(num + 1).padStart(serial.length, '0');
  }
  return out;
}

function fireMacro(i) {
  if (!macros[i]) return;
  if (editingMacros) { editMacro(i); return; }
  sendText(expandMacro(macros[i].text));
}

function editMacro(i) {
  const label = prompt('Button label:', macros[i].label);
  if (label === null) return;
  const text = prompt('Macro text (%m %c %n %r %s substitute):', macros[i].text);
  if (text === null) return;
  macros[i] = { label: label || macros[i].label, text: text || macros[i].text };
  localStorage.setItem('cwstudio-macros', JSON.stringify(macros));
  renderMacros();
}

function renderMacros() {
  const grid = $('macroGrid');
  grid.innerHTML = '';
  macros.forEach((m, i) => {
    const b = document.createElement('button');
    b.innerHTML = `<span class="fk">F${i + 1}</span>`;
    b.appendChild(document.createTextNode(m.label));
    b.title = m.text;
    b.addEventListener('click', () => fireMacro(i));
    grid.appendChild(b);
  });
  const sel = $('beaconMacro');
  const prev = sel.value;
  sel.innerHTML = '';
  macros.forEach((m, i) => {
    const o = document.createElement('option');
    o.value = i;
    o.textContent = `F${i + 1} · ${m.label}`;
    sel.appendChild(o);
  });
  if (prev) sel.value = prev;
}

// ---------------------------------------------------------------- keyboard
document.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  const fk = /^F([1-8])$/.exec(e.key);
  if (fk) { e.preventDefault(); fireMacro(+fk[1] - 1); return; }
  if (e.key === 'Escape') { e.preventDefault(); stopAll(); return; }
  if (!K.powered) return;

  const pm = $('selPaddle').value;
  if (pm !== 'off') {
    if (pm === 'straight' && e.code === 'Space') { e.preventDefault(); if (!e.repeat) straightDown(); return; }
    if (pm !== 'straight' && (e.key === ',' || e.key === '.')) {
      e.preventDefault();
      if (!e.repeat) paddlePress(e.key === ',' ? 'dit' : 'dah', true);
      return;
    }
  }
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.key === 'Backspace') { e.preventDefault(); backspace(); return; }
  if (e.key === 'Enter') { e.preventDefault(); addToken(' '); return; }
  if (e.key.length !== 1) return;
  e.preventDefault();
  const c = e.key.toUpperCase();
  if (K.prosignBuf !== null) {
    if (c === '>') {
      const t = '<' + K.prosignBuf + '>';
      K.prosignBuf = null;
      addToken(t);
    } else if (/[A-Z]/.test(c) && K.prosignBuf.length < 3) {
      K.prosignBuf += c;
    } else {
      K.prosignBuf = null;
    }
    return;
  }
  if (c === '<') { K.prosignBuf = ''; return; }
  addToken(c === ' ' ? ' ' : c);
});

document.addEventListener('keyup', (e) => {
  const pm = $('selPaddle').value;
  if (pm === 'straight' && e.code === 'Space') straightUp();
  if (pm !== 'off' && pm !== 'straight' && (e.key === ',' || e.key === '.'))
    paddlePress(e.key === ',' ? 'dit' : 'dah', false);
});

// ---------------------------------------------------------------- paddle
const P = {
  dit: false, dah: false, playing: false, lastEl: null,
  memDit: false, memDah: false, elems: '', decodeT: null, straightT0: 0,
};

function paddlePress(which, down) {
  P[which === 'dit' ? 'dit' : 'dah'] = down;
  $(which === 'dit' ? 'padDit' : 'padDah').classList.toggle('on', down);
  if (down) {
    const mode = $('selPaddle').value;
    if (P.playing && mode === 'iambicB') {
      if (which === 'dit' && P.lastEl === 'dah') P.memDit = true;
      if (which === 'dah' && P.lastEl === 'dit') P.memDah = true;
    }
    if (!P.playing) paddleElement(which);
  }
}

function paddleElement(which) {
  const { dot, dash, w, edge } = tp();
  const dur = (which === 'dit' ? dot : dash) + w;
  const t = K.ac.currentTime + 0.005;
  const p = K.keyGain.gain;
  p.cancelScheduledValues(t);
  p.setValueAtTime(0, t);
  p.linearRampToValueAtTime(1, t + edge);
  p.setValueAtTime(1, t + dur - edge);
  p.linearRampToValueAtTime(0, t + dur);
  P.playing = true;
  P.lastEl = which;
  keyLamp(true);
  P.elems += which === 'dit' ? '.' : '-';
  clearTimeout(P.decodeT);
  timer(() => {
    P.playing = false;
    keyLamp(false);
    let next = null;
    if (P.memDit) { next = 'dit'; P.memDit = false; }
    else if (P.memDah) { next = 'dah'; P.memDah = false; }
    else if (P.dit && P.dah) next = P.lastEl === 'dit' ? 'dah' : 'dit';
    else if (P.dit) next = 'dit';
    else if (P.dah) next = 'dah';
    if (next) paddleElement(next);
    else schedulePaddleDecode();
  }, (dur + (dot - w)) * 1000);
}

function schedulePaddleDecode() {
  const { dot } = tp();
  clearTimeout(P.decodeT);
  P.decodeT = setTimeout(() => {
    if (P.elems) {
      appendSentChar(CODE_TO_CHAR[P.elems] || '·');
      P.elems = '';
      P.decodeT = setTimeout(() => appendSentChar(' '), dot * 4000);
    }
  }, dot * 2000);
}

function straightDown() {
  const { edge } = tp();
  const t = K.ac.currentTime;
  K.keyGain.gain.cancelScheduledValues(t);
  K.keyGain.gain.setValueAtTime(0, t);
  K.keyGain.gain.linearRampToValueAtTime(1, t + edge);
  P.straightT0 = t;
  keyLamp(true);
  $('padDit').classList.add('on');
  clearTimeout(P.decodeT);
}
function straightUp() {
  const { dot, edge } = tp();
  const t = K.ac.currentTime;
  K.keyGain.gain.linearRampToValueAtTime(0, t + edge);
  keyLamp(false);
  $('padDit').classList.remove('on');
  const dur = t - P.straightT0;
  P.elems += dur < dot * 2 ? '.' : '-';
  schedulePaddleDecode();
}

function appendSentChar(c) {
  const el = document.createElement('span');
  el.className = 'sent';
  el.textContent = c;
  const caret = $('txText').querySelector('.caret');
  $('txText').insertBefore(el, caret);
  $('txText').scrollTop = $('txText').scrollHeight;
}

$('padDit').addEventListener('pointerdown', () => {
  if (!K.powered) return;
  $('selPaddle').value === 'straight' ? straightDown() : paddlePress('dit', true);
});
$('padDit').addEventListener('pointerup', () => {
  if (!K.powered) return;
  $('selPaddle').value === 'straight' ? straightUp() : paddlePress('dit', false);
});
$('padDah').addEventListener('pointerdown', () => { if (K.powered) paddlePress('dah', true); });
$('padDah').addEventListener('pointerup', () => { if (K.powered) paddlePress('dah', false); });

// ---------------------------------------------------------------- serial keying
async function postJSON(url, obj) {
  try {
    return await (await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj),
    })).json();
  } catch { return null; }
}

function keyerConfig() {
  return {
    port: $('serPort').value.trim().toUpperCase(),
    keyLine: $('serKeyLine').value,
    pttLine: $('serPttLine').value,
    pttLeadMs: +$('serLead').value,
    pttTailMs: +$('serTail').value,
    wpm: +$('txWpm').value,
    ratio: +$('txRatio').value,
    weight: +$('txWeight').value,
  };
}

async function pushKeyerConfig() {
  if (K.serial) await postJSON('/key/config', keyerConfig());
}

// Arming the transmitter is acknowledged every time, not once and forgotten.
// Declining leaves keying switched off rather than merely warning about it.
function askTransmitAck() {
  return new Promise((resolve) => {
    const box = $('txack'), yes = $('ackYes'), no = $('ackNo');
    const finish = (ok) => {
      box.hidden = true;
      yes.removeEventListener('click', onYes);
      no.removeEventListener('click', onNo);
      resolve(ok);
    };
    const onYes = () => finish(true);
    const onNo = () => finish(false);
    yes.addEventListener('click', onYes);
    no.addEventListener('click', onNo);
    box.hidden = false;
    no.focus();
  });
}

$('chkSerial').addEventListener('change', async () => {
  stopAll();
  if ($('chkSerial').checked) {
    $('chkSerial').checked = false;          // stays off until acknowledged
    const ok = await askTransmitAck();
    if (!ok) {
      K.serial = false;
      $('stMode').textContent = 'sidetone';
      setMsg('keying left off');
      await postJSON('/key/disarm', {});
      return;
    }
    $('chkSerial').checked = true;
  }
  K.serial = $('chkSerial').checked;
  $('stMode').textContent = K.serial ? 'serial' : 'sidetone';
  if (K.serial) await postJSON('/key/config', keyerConfig());
  else await postJSON('/key/disarm', {});   // no keying without the tick
});

// Beacon mode is the unattended case, so confirm it separately when it can
// actually reach the transmitter.
$('chkBeacon').addEventListener('change', () => {
  if ($('chkBeacon').checked && K.serial) {
    const ok = window.confirm(
      'Beacon mode will transmit repeatedly on a timer, without further input '
      + 'from you.\n\nDo not leave the station transmitting unattended.\n\n'
      + 'Start the beacon?');
    if (!ok) $('chkBeacon').checked = false;
  }
});

// The service stops keying if this page stops checking in, so a closed or
// crashed Keyer cannot leave a key held down. Check in while keying is armed.
setInterval(() => {
  if (K.serial) postJSON('/key/alive', { armed: true });
}, 2000);

// closing the page disarms immediately rather than waiting for the timeout
window.addEventListener('pagehide', () => {
  try {
    navigator.sendBeacon('/key/disarm',
      new Blob(['{}'], { type: 'application/json' }));
  } catch { /* the dead-man timeout still covers this */ }
});

setInterval(async () => {
  if (!K.serial) { $('stQueue').textContent = K.tokens.filter(t => t.state !== 'sent').length; return; }
  try {
    const st = await (await fetch('/key/status')).json();
    $('serStatus').textContent = st.error ? st.error
      : st.portOpen ? 'port open' : (st.available ? 'ready' : 'bridge unavailable');
    $('stQueue').textContent = st.queued;
    keyLamp(st.sending || st.tune);
    for (let i = 0; i < K.serialTokens.length; i++) {
      if (i < st.sent) markTok(K.serialTokens[i], 'sent');
      else if (i === st.sent && st.sending) markTok(K.serialTokens[i], 'now');
    }
    if (!st.queued && !st.sending && K.serialTokens.length &&
        K.serialTokens.every(t => t.state === 'sent') && K.beaconNextAt === Infinity) {
      K.beaconNextAt = Date.now() + (+$('beaconSecs').value) * 1000;
    }
  } catch { $('serStatus').textContent = 'bridge offline'; }
}, 400);

// ---------------------------------------------------------------- tune
function toggleTune(on) {
  K.tune = on === undefined ? !K.tune : on;
  $('btnTune').classList.toggle('toggled', K.tune);
  if (K.powered && !K.serial) {
    const t = K.ac.currentTime;
    K.keyGain.gain.cancelScheduledValues(t);
    K.keyGain.gain.setTargetAtTime(K.tune ? 1 : 0, t, 0.004);
  }
  if (K.serial) postJSON('/key/tune', { on: K.tune });
  keyLamp(K.tune);
}
$('btnTune').addEventListener('click', () => { if (K.powered || K.serial) toggleTune(); });

// ---------------------------------------------------------------- beacon
setInterval(() => {
  if (!$('chkBeacon').checked || !K.powered) return;
  const busy = K.serial
    ? K.serialTokens.some(t => t.state !== 'sent')
    : K.tokens.some(t => t.state !== 'sent');
  if (busy) { K.beaconNextAt = Infinity; return; }
  if (K.beaconNextAt === Infinity) {
    K.beaconNextAt = Date.now() + (+$('beaconSecs').value) * 1000;
    return;
  }
  if (Date.now() >= K.beaconNextAt) {
    K.beaconNextAt = Infinity;
    fireMacro(+$('beaconMacro').value || 0);
  }
}, 1000);

// ---------------------------------------------------------------- UI wiring
$('btnPower').addEventListener('click', power);
$('btnStopTx').addEventListener('click', stopAll);
$('btnClearTx').addEventListener('click', clearLog);
$('btnEditMacros').addEventListener('click', () => {
  editingMacros = !editingMacros;
  $('btnEditMacros').classList.toggle('toggled', editingMacros);
  setMsg(editingMacros ? 'edit mode — click a macro to change it' : '');
});
$('btnClearFields').addEventListener('click', () => {
  $('fCall').value = '';
  $('fName').value = '';
  $('fRst').value = '599';
});
$('txText').setAttribute('tabindex', '0');
$('txText').addEventListener('click', () => $('txText').focus());
$('selPaddle').addEventListener('change', () => {
  $('stPaddle').textContent = $('selPaddle').value;
});

function updateBadges() {
  const { wpm, dot, farns } = tp();
  $('txWpmVal').textContent = wpm;
  $('hEff').textContent = wpm;
  // overall speed with Farnsworth spacing, PARIS-standard
  const T = dot * (31 + 19 * farns);
  $('hWpm').textContent = Math.round(1.2 * 50 / T);
}
for (const [id, fmt] of [
  ['txWpm', () => updateBadges()],
  ['txRatio', () => $('txRatioVal').textContent = (+$('txRatio').value).toFixed(1)],
  ['txWeight', () => $('txWeightVal').textContent = $('txWeight').value + ' %'],
  ['txFarns', () => { $('txFarnsVal').textContent = (+$('txFarns').value).toFixed(1); updateBadges(); }],
  ['txPitch', () => {
    $('txPitchVal').textContent = $('txPitch').value + ' Hz';
    if (K.osc) K.osc.frequency.setTargetAtTime(+$('txPitch').value, K.ac.currentTime, 0.02);
  }],
  ['txVol', () => {
    $('txVolVal').textContent = $('txVol').value + ' %';
    if (K.master) K.master.gain.setTargetAtTime(tp().vol, K.ac.currentTime, 0.02);
  }],
  ['txEdge', () => $('txEdgeVal').textContent = $('txEdge').value + ' ms'],
]) {
  $(id).addEventListener('input', fmt);
  fmt();
}
for (const id of ['txWpm', 'txRatio', 'txWeight', 'serPort', 'serKeyLine', 'serPttLine', 'serLead', 'serTail'])
  $(id).addEventListener('change', pushKeyerConfig);

function setMsg(m) { $('stMsg').textContent = m; }

// ---------------------------------------------------------------- persistence
const TX_PERSIST = ['txWpm', 'txRatio', 'txWeight', 'txFarns', 'txPitch', 'txVol',
  'txEdge', 'fMyCall', 'fRst', 'fSerial', 'selPaddle', 'selPadInput', 'padPort',
  'serPort', 'serKeyLine', 'serPttLine', 'serLead', 'serTail',
  'beaconSecs', 'beaconMacro'];
let txSaveTimer = null;
function txSave() {
  const o = {};
  for (const id of TX_PERSIST) o[id] = $(id).type === 'checkbox' ? $(id).checked : $(id).value;
  try { localStorage.setItem('cwstudio-tx', JSON.stringify(o)); } catch {}
}
renderMacros();
(function txLoad() {
  let o = {};
  try { o = JSON.parse(localStorage.getItem('cwstudio-tx') || '{}'); } catch {}
  for (const id of TX_PERSIST) {
    if (o[id] === undefined) continue;
    const el = $(id);
    if (el.type === 'checkbox') el.checked = o[id]; else el.value = o[id];
    el.dispatchEvent(new Event('change'));
    el.dispatchEvent(new Event('input'));
  }
  document.addEventListener('change', () => { clearTimeout(txSaveTimer); txSaveTimer = setTimeout(txSave, 400); }, true);
  document.addEventListener('input', () => { clearTimeout(txSaveTimer); txSaveTimer = setTimeout(txSave, 400); }, true);
})();

// ---------------------------------------------------------------- serial paddle
// A key or paddle wired to a serial port's input lines (CTS = dit / straight
// key, DSR = dah). The bridge polls the lines at ~1 ms and streams
// transitions here over server-sent events; they drive the same engine as
// the keyboard and pads.
const SerPad = { es: null, prev: [false, false] };

async function updatePaddleInput() {
  const serial = $('selPadInput').value === 'serial';
  $('padPort').style.display = serial ? '' : 'none';
  if (SerPad.es) { SerPad.es.close(); SerPad.es = null; }
  const st = await postJSON('/key/paddle', {
    enabled: serial,
    port: $('padPort').value.trim().toUpperCase(),
  });
  if (!serial) { $('padStatus').textContent = ''; return; }
  $('padStatus').textContent = st && st.error ? st.error : 'listening…';
  SerPad.es = new EventSource('/key/paddle-stream');
  SerPad.es.onmessage = (e) => {
    if (!K.powered) return;
    const mode = $('selPaddle').value;
    if (mode === 'off') return;
    const s = JSON.parse(e.data);
    if (mode === 'straight') {
      if (s.dit !== SerPad.prev[0]) (s.dit ? straightDown() : straightUp());
    } else {
      if (s.dit !== SerPad.prev[0]) paddlePress('dit', s.dit);
      if (s.dah !== SerPad.prev[1]) paddlePress('dah', s.dah);
    }
    SerPad.prev = [s.dit, s.dah];
  };
  SerPad.es.onerror = () => { $('padStatus').textContent = 'bridge stream lost'; };
}
$('selPadInput').addEventListener('change', updatePaddleInput);
$('padPort').addEventListener('change', updatePaddleInput);
setInterval(async () => {
  if ($('selPadInput').value !== 'serial') return;
  try {
    const st = await (await fetch('/key/paddle')).json();
    $('padStatus').textContent = st.error ? st.error : (st.open ? 'port open' : 'listening…');
  } catch {}
}, 1500);

// ---------------------------------------------------------------- gamepad paddle
// A real paddle wired to a cheap USB gamepad/arcade-button adapter works
// natively: button 1 = dit, button 2 = dah, polled every few milliseconds.
const Gp = { active: false, prev: [false, false] };
window.addEventListener('gamepadconnected', () => {
  Gp.active = true;
  setMsg('gamepad paddle connected — set a Paddle mode to use it');
});
window.addEventListener('gamepaddisconnected', () => { Gp.active = false; });
setInterval(() => {
  if (!Gp.active || !K.powered) return;
  const mode = $('selPaddle').value;
  if (mode === 'off') return;
  for (const gp of navigator.getGamepads()) {
    if (!gp) continue;
    const dit = !!(gp.buttons[0] && gp.buttons[0].pressed);
    const dah = !!(gp.buttons[1] && gp.buttons[1].pressed);
    if (mode === 'straight') {
      if (dit !== Gp.prev[0]) (dit ? straightDown() : straightUp());
    } else {
      if (dit !== Gp.prev[0]) paddlePress('dit', dit);
      if (dah !== Gp.prev[1]) paddlePress('dah', dah);
    }
    Gp.prev = [dit, dah];
    break;
  }
}, 8);

// ---------------------------------------------------------------- port lists
// The COM-port fields are dropdowns of the ports actually present, refreshed
// so plugging in a USB adapter shows up without a reload.
async function refreshPorts() {
  let ports = [];
  try { ports = (await (await fetch('/ports')).json()).ports || []; } catch {}
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('cwstudio-tx') || '{}'); } catch {}
  for (const id of ['serPort', 'padPort']) {
    const sel = $(id);
    const cur = sel.value || saved[id] || '';
    sel.innerHTML = '';
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = ports.length ? '— select port —' : '— no ports found —';
    sel.appendChild(blank);
    for (const p of ports) {
      const o = document.createElement('option');
      o.value = p;
      o.textContent = p;
      sel.appendChild(o);
    }
    if (cur && !ports.includes(cur)) {
      const o = document.createElement('option');
      o.value = cur;
      o.textContent = cur + ' (not present)';
      sel.appendChild(o);
    }
    sel.value = cur;
  }
}
refreshPorts();
setInterval(refreshPorts, 5000);

// ---------------------------------------------------------------- heartbeat
// keeps the local service alive; when every page closes, the server exits
setInterval(() => fetch('/heartbeat').catch(() => {}), 5000);
fetch('/heartbeat').catch(() => {});

// test/automation handle
window.__tx = { K, P, get macros() { return macros; }, tokenize, expandMacro };
