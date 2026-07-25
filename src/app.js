/* CW Studio — receiver.
 * Audio graph, displays, practice generator, rig control and UI wiring.
 * The decoding itself lives in decoder.js.
 */
'use strict';

// The receiver must never be able to key a transmitter. The service refuses
// keying requests that did not come from the Keyer page, and this refuses to
// make one in the first place — so a mistake here cannot put a signal on the
// air even if it somehow got past review.
(function sealTransmitApi() {
  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = String(input && input.url ? input.url : input);
    if (/\/key\//.test(url)) {
      console.error('CW Studio: the Decoder is not permitted to use the transmit API —',
                    'refused', url);
      return Promise.reject(new Error('the Decoder cannot use the transmit API'));
    }
    return realFetch.call(this, input, init);
  };
})();
// ---------------------------------------------------------------- app state
const App = {
  ac: null, worklet: null, analyser: null,
  inputGain: null, monitorGain: null, zeroGain: null,
  micStream: null, micNode: null, micSplit: null, fileNode: null,
  timeBuf: null,
  source: 'gen',
  running: false,
  freq: 700,
  bw: 200,
  afc: false, afcRange: 50,
  autoGtm: false,
  span: 'full',
  envDtMs: 1,               // ms per envelope sample (set from sampleRate)
  envRing: new Float32Array(4096),
  envRingPos: 0,
  fftBuf: null,
  decoder: null, detector: null,
  gen: { osc: null, keyGain: null, noiseSrc: null, noiseGain: null,
         fadeGain: null, lfo: null, lfoGain: null, sending: false,
         endTime: 0, timer: null,
         contest: false, contestTimers: [], active: new Set() },
  multi: { enabled: false, chans: [], max: 4 },
  charCount: 0,
  wordNodes: [],
};

App.decoder = new MorseDecoder(appendChar);
App.detector = new KeyingDetector(App.decoder);
App.decoder.onLongSilence = () => { if (App.autoGtm && App.running) goToMax(); };

// A word has been re-read as something more plausible — swap it in place. The
// text stays live as it decodes and then visibly corrects itself, the way an
// operator revises a word once the rest of it arrives.
App.decoder.onReviseWord = (chars, word) => {
  const nodes = App.wordNodes;
  if (!nodes.length) return;
  const rx = $('rxText');
  const cursor = rx.querySelector('.cursor');
  const was = nodes.map(n => n.textContent).join('');
  nodes.forEach(n => { try { n.remove(); } catch {} });
  App.wordNodes = [];
  for (const c of chars) {
    let node;
    if (c === ' ') {
      node = document.createTextNode(' ');
    } else {
      node = document.createElement('span');
      node.className = 'fix';
      node.title = 'read as "' + was + '" — corrected from the spacing';
      node.textContent = c;
    }
    rx.insertBefore(node, cursor);
    App.wordNodes.push(node);
  }
  rx.scrollTop = rx.scrollHeight;
};

// expose for testing/automation
window.__cw = App;
window.__cw.MorseDecoder = MorseDecoder;
window.__cw.KeyingDetector = KeyingDetector;
window.__cw.TEXT_TO_MORSE = TEXT_TO_MORSE;

// ---------------------------------------------------------------- audio setup
async function ensureAudio() {
  if (App.ac) return;
  const ac = new AudioContext();
  App.ac = ac;
  await ac.audioWorklet.addModule('dsp-worklet.js?v=1');

  App.inputGain = ac.createGain();
  App.analyser = ac.createAnalyser();
  App.analyser.fftSize = 8192;
  App.analyser.smoothingTimeConstant = 0.55;
  App.analyser.minDecibels = -100;
  App.analyser.maxDecibels = -20;
  App.fftBuf = new Uint8Array(App.analyser.frequencyBinCount);
  App.timeBuf = new Uint8Array(App.analyser.fftSize);

  App.worklet = new AudioWorkletNode(ac, 'cw-processor');
  App.worklet.port.onmessage = onEnvelope;
  App.worklet.port.postMessage({ f0: App.freq, bw: App.bw });

  App.zeroGain = ac.createGain();
  App.zeroGain.gain.value = 0;
  App.monitorGain = ac.createGain();
  App.monitorGain.gain.value = $('chkMonitor').checked ? 0.5 : 0;

  App.inputGain.connect(App.analyser);
  App.inputGain.connect(App.worklet);
  App.worklet.connect(App.zeroGain).connect(ac.destination);
  App.inputGain.connect(App.monitorGain).connect(ac.destination);

  App.envDtMs = 32 / ac.sampleRate * 1000;
  buildGenerator();
}

function onEnvelope(e) {
  const env = e.data.env;
  const det = App.detector;
  for (let i = 0; i < env.length; i++) {
    det.feed(env[i], App.envDtMs);
    App.envRing[App.envRingPos] = env[i];
    App.envRingPos = (App.envRingPos + 1) % App.envRing.length;
  }
}

// ---------------------------------------------------------------- sources
async function selectSource(src) {
  App.source = src;
  ['srcMic', 'srcFile', 'srcGen'].forEach(id => $(id).classList.remove('toggled'));
  $(src === 'mic' ? 'srcMic' : src === 'file' ? 'srcFile' : 'srcGen').classList.add('toggled');
  $('stSrc').textContent = src === 'mic' ? 'audio input' : src === 'file' ? 'audio file' : 'generator';
  $('genCard').style.opacity = src === 'gen' ? 1 : 0.55;
  $('rowDevice').style.display = src === 'mic' ? '' : 'none';
  $('rowChannel').style.display = src === 'mic' ? '' : 'none';
  if (src === 'mic') listInputDevices({ prompt: true });

  if (!App.running) return;
  await attachSource();
}

async function attachSource() {
  // detach previous
  if (App.micNode) { try { App.micNode.disconnect(); } catch {} App.micNode = null; }
  if (App.micStream) { App.micStream.getTracks().forEach(t => t.stop()); App.micStream = null; }
  if (App.fileNode) { try { App.fileNode.stop(); App.fileNode.disconnect(); } catch {} App.fileNode = null; }

  if (App.micSplit) { try { App.micSplit.disconnect(); } catch {} App.micSplit = null; }

  if (App.source === 'mic') {
    try {
      // no processing: these would mangle CW
      const audio = { echoCancellation: false, noiseSuppression: false,
                      autoGainControl: false };
      const want = $('selDevice').value;
      if (want) audio.deviceId = { exact: want };
      App.micStream = await navigator.mediaDevices.getUserMedia({ audio });
      App.micNode = App.ac.createMediaStreamSource(App.micStream);

      // Many radios present audio on one channel of a stereo input, so allow
      // picking a side rather than always mixing.
      const ch = $('selChannel').value;
      if (ch === 'mono') {
        App.micNode.connect(App.inputGain);
      } else {
        App.micSplit = App.ac.createChannelSplitter(2);
        App.micNode.connect(App.micSplit);
        App.micSplit.connect(App.inputGain, ch === 'left' ? 0 : 1);
      }

      App.monitorGain.gain.value = 0;   // avoid feedback by default
      $('chkMonitor').checked = false;
      await listInputDevices();
      const track = App.micStream.getAudioTracks()[0];
      setMsg('listening on "' + (track ? track.label || 'audio input' : 'audio input') + '"');
    } catch (err) {
      setMsg('could not open audio input — ' + err.message);
    }
  } else if (App.source === 'file') {
    $('fileInput').click();
  } else {
    setMsg('generator ready — press Send');
  }
}

// List the available sound cards. Browsers withhold device *names* until audio
// permission has been granted at least once, so when the names are missing we
// ask for permission up front rather than showing unhelpful numbered entries.
async function listInputDevices({ prompt = false } = {}) {
  const sel = $('selDevice');
  try {
    let devs = (await navigator.mediaDevices.enumerateDevices())
      .filter(d => d.kind === 'audioinput');
    let denied = false;
    if (prompt && devs.length && devs.every(d => !d.label)) {
      try {
        const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
        tmp.getTracks().forEach(t => t.stop());
        devs = (await navigator.mediaDevices.enumerateDevices())
          .filter(d => d.kind === 'audioinput');
      } catch { denied = true; }
    }
    const named = devs.some(d => d.label);
    const cur = sel.value;
    sel.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = 'System default';
    sel.appendChild(def);
    devs.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || ('Audio input ' + (i + 1));
      sel.appendChild(o);
    });
    if (cur && devs.some(d => d.deviceId === cur)) sel.value = cur;
    const hint = $('deviceHint');
    if (!devs.length) {
      hint.textContent = 'No audio inputs found. Connect your radio or an audio interface, then reopen this page.';
      hint.style.display = '';
    } else if (!named) {
      hint.textContent = denied
        ? 'Audio access was blocked, so Windows will not reveal the device names. Allow microphone access for this page to see them.'
        : 'Device names appear once you allow audio access.';
      hint.style.display = '';
    } else {
      hint.style.display = 'none';
    }
  } catch { /* enumeration unavailable */ }
}

$('selDevice').addEventListener('change', () => { if (App.running) attachSource(); });
$('selChannel').addEventListener('change', () => { if (App.running) attachSource(); });

$('fileInput').addEventListener('change', async () => {
  const f = $('fileInput').files[0];
  if (!f || !App.ac) return;
  setMsg('decoding "' + f.name + '"…');
  const buf = await f.arrayBuffer();
  try {
    const audio = await App.ac.decodeAudioData(buf);
    const node = App.ac.createBufferSource();
    node.buffer = audio;
    node.connect(App.inputGain);
    node.onended = () => setMsg('file playback finished');
    node.start();
    App.fileNode = node;
    setMsg('playing "' + f.name + '" (' + audio.duration.toFixed(1) + ' s)');
  } catch (err) {
    setMsg('could not decode file: ' + err.message);
  }
});

// ---------------------------------------------------------------- generator
function buildGenerator() {
  const ac = App.ac, g = App.gen;
  g.osc = ac.createOscillator();
  g.osc.type = 'sine';
  g.osc.frequency.value = +$('genFreq').value;
  g.keyGain = ac.createGain();
  g.keyGain.gain.value = 0;
  g.fadeGain = ac.createGain();
  g.fadeGain.gain.value = 1;
  g.osc.connect(g.keyGain).connect(g.fadeGain).connect(App.inputGain);
  g.osc.start();

  // noise bed
  const len = ac.sampleRate * 2;
  const nb = ac.createBuffer(1, len, ac.sampleRate);
  const d = nb.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  g.noiseSrc = ac.createBufferSource();
  g.noiseSrc.buffer = nb;
  g.noiseSrc.loop = true;
  g.noiseGain = ac.createGain();
  g.noiseGain.gain.value = 0;
  g.noiseSrc.connect(g.noiseGain).connect(App.inputGain);
  g.noiseSrc.start();

  // QSB fading LFO
  g.lfo = ac.createOscillator();
  g.lfo.frequency.value = 0.12;
  g.lfoGain = ac.createGain();
  g.lfoGain.gain.value = 0;
  g.lfo.connect(g.lfoGain).connect(g.fadeGain.gain);
  g.lfo.start();

  updateGenNoise();
}

function updateGenNoise() {
  if (!App.gen.noiseGain) return;
  const v = +$('genNoise').value / 100;
  App.gen.noiseGain.gain.value = v * 0.18;
}

function updateQsb() {
  if (!App.gen.lfoGain) return;
  const on = $('genQsb').checked;
  App.gen.fadeGain.gain.setValueAtTime(on ? 0.62 : 1, App.ac.currentTime);
  App.gen.lfoGain.gain.setValueAtTime(on ? 0.42 : 0, App.ac.currentTime);
}

function sendMorse() {
  if (!App.ac || App.gen.sending) return;
  const g = App.gen;
  const text = $('genText').value.toUpperCase();
  const wpm = +$('genWpm').value;
  const dot = 1.2 / wpm;
  const ramp = Math.min(0.004, dot / 8);

  g.osc.frequency.setValueAtTime(+$('genFreq').value, App.ac.currentTime);

  let t = App.ac.currentTime + 0.25;
  const p = g.keyGain.gain;
  p.cancelScheduledValues(App.ac.currentTime);
  p.setValueAtTime(0, App.ac.currentTime);

  const keyDown = (dur) => {
    p.setValueAtTime(0, t);
    p.linearRampToValueAtTime(0.55, t + ramp);
    p.setValueAtTime(0.55, t + dur - ramp);
    p.linearRampToValueAtTime(0, t + dur);
    t += dur;
  };

  for (const word of text.split(/\s+/).filter(Boolean)) {
    for (let ci = 0; ci < word.length; ci++) {
      const code = TEXT_TO_MORSE[word[ci]];
      if (!code) continue;
      for (let ei = 0; ei < code.length; ei++) {
        keyDown(code[ei] === '.' ? dot : dot * 3);
        if (ei < code.length - 1) t += dot;
      }
      if (ci < word.length - 1) t += dot * 3;
    }
    t += dot * 7;
  }

  g.sending = true;
  g.endTime = t;
  $('btnSend').disabled = true;
  setMsg('sending at ' + wpm + ' wpm…');
  const remaining = (t - App.ac.currentTime) * 1000 + 150;
  g.timer = setTimeout(() => {
    g.sending = false;
    $('btnSend').disabled = false;
    if ($('genLoop').checked && App.running) sendMorse();
    else setMsg('message sent');
  }, remaining);
}

function stopSend() {
  stopContest();
  const g = App.gen;
  if (g.timer) clearTimeout(g.timer);
  g.sending = false;
  $('btnSend').disabled = false;
  if (g.keyGain) {
    g.keyGain.gain.cancelScheduledValues(App.ac.currentTime);
    g.keyGain.gain.setTargetAtTime(0, App.ac.currentTime, 0.003);
  }
  setMsg('sending stopped');
}

// ------------------------------------------------- contest pileup simulator
// MorseRunner-style practice: stations with realistic auto-generated callsigns
// call at random speeds, pitches, strengths, and fist weights.
const CALL_PREFIXES = ['W','K','N','KA','AB','WA','VE','VA','G','M','GW','DL','DJ',
  'DK','F','I','IK','EA','SM','OH','OZ','ON','PA','OK','OM','SP','HA','YO','LZ',
  'UA','UR','9A','S5','OE','HB9','JA','JH','VK','ZL','LU','PY','CE','ZS','4X','5B',
  'CT','EI','LA','ES','YL','LY'];
function randCall() {
  const p = CALL_PREFIXES[Math.floor(Math.random() * CALL_PREFIXES.length)];
  let suffix = '';
  const n = 1 + Math.floor(Math.random() * 3);
  for (let i = 0; i < n; i++) suffix += String.fromCharCode(65 + Math.floor(Math.random() * 26));
  return p + Math.floor(Math.random() * 10) + suffix;
}

// schedule a one-shot CW transmission on its own oscillator
function scheduleMorse(text, { wpm, freq, amp, weight = 0, t0 }) {
  const ac = App.ac;
  const osc = ac.createOscillator();
  osc.frequency.value = freq;
  const g = ac.createGain();
  g.gain.value = 0;
  osc.connect(g).connect(App.inputGain);
  const dot = 1.2 / wpm, W = dot * weight;
  const ramp = Math.min(0.004, dot / 8);
  const p = g.gain;
  let t = t0;
  const keyDown = (dur) => {
    p.setValueAtTime(0, t);
    p.linearRampToValueAtTime(amp, t + ramp);
    p.setValueAtTime(amp, t + dur - ramp);
    p.linearRampToValueAtTime(0, t + dur);
    t += dur;
  };
  for (const word of text.toUpperCase().split(/\s+/).filter(Boolean)) {
    for (let ci = 0; ci < word.length; ci++) {
      const code = TEXT_TO_MORSE[word[ci]];
      if (!code) continue;
      for (let ei = 0; ei < code.length; ei++) {
        keyDown((code[ei] === '.' ? dot : dot * 3) + W);
        if (ei < code.length - 1) t += dot - W;
      }
      if (ci < word.length - 1) t += dot * 3 - W;
    }
    t += dot * 7;
  }
  osc.start(Math.max(t0 - 0.02, ac.currentTime));
  osc.stop(t + 0.05);
  const entry = { osc, g };
  App.gen.active.add(entry);
  osc.onended = () => { try { g.disconnect(); } catch {} App.gen.active.delete(entry); };
  return t;
}

function contestTick(slot) {
  if (!App.gen.contest || !App.ac) return;
  const call = randCall();
  // variable speeds ON: slot 0 is anchored to the Speed slider, others roam;
  // OFF: every station sends at the slider speed
  const wpm = $('genVarSpeed').checked && slot > 0
    ? 16 + Math.floor(Math.random() * 24)
    : +$('genWpm').value;
  const freq = App.multi.enabled
    ? 400 + Math.random() * 1800                          // spread across the band
    : +$('genFreq').value + (Math.random() * 160 - 80);   // near the tuned pitch
  const amp = 0.18 + Math.random() * 0.4;
  const weight = Math.random() * 0.3 - 0.15;              // each op has a fist
  const serial = String(1 + Math.floor(Math.random() * 999)).padStart(3, '0');
  const texts = [
    `CQ TEST ${call} ${call}`,
    `${call} 599 ${serial}`,
    `TEST ${call} ${call} TEST`,
    `CQ CQ DE ${call} ${call} K`,
  ];
  const end = scheduleMorse(texts[Math.floor(Math.random() * texts.length)],
    { wpm, freq, amp, weight, t0: App.ac.currentTime + 0.1 + Math.random() * 0.6 });
  const delayMs = (end - App.ac.currentTime) * 1000 + 400 + Math.random() * 1800;
  App.gen.contestTimers[slot] = setTimeout(() => contestTick(slot), delayMs);
}

function startContest() {
  if (!App.ac || !App.running) { setMsg('press Start first'); return; }
  App.gen.contest = true;
  App.gen.contestTimers = [];
  const n = +$('numStations').value;
  for (let s = 0; s < n; s++) setTimeout(() => contestTick(s), s * 900);
  setMsg('contest pileup running — ' + n + ' station' + (n > 1 ? 's' : ''));
}

function stopContest() {
  App.gen.contest = false;
  (App.gen.contestTimers || []).forEach(t => clearTimeout(t));
  App.gen.contestTimers = [];
  for (const { osc, g } of [...App.gen.active]) {
    try {
      g.gain.cancelScheduledValues(App.ac.currentTime);
      g.gain.setValueAtTime(0, App.ac.currentTime);
      osc.stop();
    } catch {}
  }
  App.gen.active.clear();
}

// ------------------------------------------------- multi-channel decoder
// Decodes the strongest signals across the whole band in parallel, each with
// its own filter, detector, and decoder.
class MultiChannel {
  constructor(freq) {
    this.freq = freq;
    this.buf = '';
    this.lastSeen = performance.now();
    this.decoder = new MorseDecoder((ch) => {
      if (ch === null) return;
      this.buf = (this.buf + ch).slice(-160);
    });
    this.decoder.setLimits(+$('numWpmMin').value, +$('numWpmMax').value);
    this.decoder.fistAdapt = $('chkFist').checked;
    this.decoder.repair = $('chkRepair').checked;
    this.detector = new KeyingDetector(this.decoder);
    this.node = new AudioWorkletNode(App.ac, 'cw-processor');
    this.node.port.postMessage({ f0: freq, bw: 150 });
    this.node.port.onmessage = (e) => {
      const env = e.data.env;
      for (let i = 0; i < env.length; i++) this.detector.feed(env[i], App.envDtMs);
    };
    App.inputGain.connect(this.node);
    this.node.connect(App.zeroGain);
  }
  retune(f) { this.freq = f; this.node.port.postMessage({ f0: f }); }
  dispose() { try { App.inputGain.disconnect(this.node); this.node.disconnect(); } catch {} }
}

function findPeaks(fLo, fHi, maxN) {
  const sr = App.ac.sampleRate, n = App.fftBuf.length;
  const hzPerBin = sr / 2 / n;
  const iLo = Math.max(2, Math.floor(fLo / hzPerBin));
  const iHi = Math.min(n - 3, Math.ceil(fHi / hzPerBin));
  const vals = [];
  for (let i = iLo; i <= iHi; i += 3) vals.push(App.fftBuf[i]);
  vals.sort((a, b) => a - b);
  const thr = vals[vals.length >> 1] + 30;   // ~9 dB above the band median
  const peaks = [];
  for (let i = iLo + 1; i < iHi - 1; i++) {
    const v = App.fftBuf[i];
    if (v > thr && v >= App.fftBuf[i - 1] && v >= App.fftBuf[i + 1]) peaks.push({ i, v });
  }
  peaks.sort((a, b) => b.v - a.v);
  const out = [];
  for (const pk of peaks) {
    const y0 = App.fftBuf[pk.i - 1], y1 = pk.v, y2 = App.fftBuf[pk.i + 1];
    const denom = y0 - 2 * y1 + y2;
    const off = denom !== 0 ? clamp(0.5 * (y0 - y2) / denom, -0.5, 0.5) : 0;
    const f = (pk.i + off) * hzPerBin;
    if (out.every(q => Math.abs(q.freq - f) > 70)) out.push({ freq: f, mag: pk.v });
    if (out.length >= maxN) break;
  }
  return out;
}

function multiScan() {
  const now = performance.now();
  const peaks = findPeaks(250, 2850, App.multi.max + 2);
  const used = new Set();
  for (const ch of App.multi.chans) {
    let best = null;
    peaks.forEach((p, i) => {
      if (used.has(i) || Math.abs(p.freq - ch.freq) > 45) return;
      if (best === null || p.mag > peaks[best].mag) best = i;
    });
    if (best !== null) {
      used.add(best);
      const nf = ch.freq + (peaks[best].freq - ch.freq) * 0.5;
      if (Math.abs(nf - ch.freq) > 1) ch.retune(nf);
      ch.lastSeen = now;
    }
  }
  peaks.forEach((p, i) => {
    if (used.has(i)) return;
    if (App.multi.chans.length < App.multi.max) {
      App.multi.chans.push(new MultiChannel(p.freq));
    } else {
      const stale = App.multi.chans.find(c => now - c.lastSeen > 6000);
      if (stale) {
        stale.retune(p.freq);
        stale.buf = '';
        stale.decoder.reset();
        stale.lastSeen = now;
      }
    }
  });
  App.multi.chans = App.multi.chans.filter(c => {
    if (now - c.lastSeen > 15000) { c.dispose(); return false; }
    return true;
  });
}

function multiRender() {
  const box = $('multiRows');
  const chans = [...App.multi.chans].sort((a, b) => a.freq - b.freq);
  if (!chans.length) {
    if (!box.querySelector('.mempty'))
      box.innerHTML = '<div class="mempty">listening for signals…</div>';
    return;
  }
  if (box.querySelector('.mempty')) box.innerHTML = '';
  while (box.children.length > chans.length) box.removeChild(box.lastChild);
  chans.forEach((ch, i) => {
    let row = box.children[i];
    if (!row) {
      row = document.createElement('div');
      row.className = 'mrow';
      row.innerHTML = '<span class="mfreq"></span><span class="mwpm"></span><span class="mtext"></span>';
      row.addEventListener('click', () => { const f = +row.dataset.freq; if (f) setFreq(f); });
      box.appendChild(row);
    }
    row.dataset.freq = ch.freq;
    row.children[0].textContent = Math.round(ch.freq) + ' Hz';
    row.children[1].textContent = ch.detector.squelchOpen ? ch.decoder.wpm + ' wpm' : '·';
    row.children[2].textContent = ch.buf.slice(-70) || '—';
  });
}

function toggleMulti(on) {
  App.multi.enabled = on === undefined ? !App.multi.enabled : on;
  $('btnMulti').classList.toggle('toggled', App.multi.enabled);
  $('multiPanel').style.display = App.multi.enabled ? '' : 'none';
  if (!App.multi.enabled) {
    App.multi.chans.forEach(c => c.dispose());
    App.multi.chans = [];
    $('multiRows').innerHTML = '<div class="mempty">listening for signals…</div>';
  }
  sizeCanvases();
  saveSoon();
}
setInterval(() => {
  if (App.multi.enabled && App.running && App.analyser) multiScan();
}, 1500);
setInterval(() => { if (App.multi.enabled) multiRender(); }, 400);

// ---------------------------------------------------------------- tuning / AFC
function setFreq(f) {
  App.freq = clamp(Math.round(f), 100, 2900);
  if (App.worklet) App.worklet.port.postMessage({ f0: App.freq });
  $('hFreq').textContent = App.freq;
}

function viewRange() {
  if (App.span === 'half') return [0, 1500];
  if (App.span === 'zoom') {
    const c = App.freq;
    return [Math.max(0, c - 250), Math.max(500, c + 250)];
  }
  return [0, 3000];
}

function findPeak(fLo, fHi) {
  if (!App.analyser) return null;
  const sr = App.ac.sampleRate, n = App.fftBuf.length;
  const hzPerBin = sr / 2 / n;
  let iLo = Math.max(1, Math.floor(fLo / hzPerBin));
  let iHi = Math.min(n - 2, Math.ceil(fHi / hzPerBin));
  let best = -1, bi = -1;
  for (let i = iLo; i <= iHi; i++) {
    if (App.fftBuf[i] > best) { best = App.fftBuf[i]; bi = i; }
  }
  if (bi < 1 || best < 30) return null;
  // parabolic interpolation for sub-bin accuracy
  const y0 = App.fftBuf[bi - 1], y1 = App.fftBuf[bi], y2 = App.fftBuf[bi + 1];
  const denom = y0 - 2 * y1 + y2;
  const off = denom !== 0 ? 0.5 * (y0 - y2) / denom : 0;
  return { freq: (bi + clamp(off, -0.5, 0.5)) * hzPerBin, mag: best };
}

function goToMax() {
  const [lo, hi] = App.span === 'zoom' ? [200, 2900] : viewRange();
  const p = findPeak(Math.max(lo, 200), Math.min(hi, 2900));
  if (p) setFreq(p.freq);
}

let afcTick = 0;
function runAfc() {
  if (!App.afc || ++afcTick % 8 !== 0) return;
  const p = findPeak(App.freq - App.afcRange, App.freq + App.afcRange);
  if (p && p.mag > 60) {
    const nf = App.freq + (p.freq - App.freq) * 0.4;
    if (Math.abs(nf - App.freq) > 0.8) setFreq(nf);
  }
}

// ---------------------------------------------------------------- text output
function appendChar(ch, code, repaired) {
  const rx = $('rxText');
  const cursor = rx.querySelector('.cursor');
  let node;
  if (ch === null) {
    node = document.createElement('span');
    node.className = 'unk';
    node.textContent = '{' + code.replace(/\./g, '·').replace(/-/g, '−') + '}';
  } else if (repaired) {
    node = document.createElement('span');
    node.className = 'fix';
    node.title = 'corrected from ' + code;
    node.textContent = ch;
  } else {
    node = document.createTextNode(ch);
  }
  rx.insertBefore(node, cursor);
  // remember the nodes of the word in progress, so it can be re-read once the
  // word ends and corrected in place
  if (ch === ' ') App.wordNodes = [];
  else App.wordNodes.push(node);
  App.charCount++;
  // trim very long buffers
  if (App.charCount > 20000) {
    while (rx.childNodes.length > 12000) rx.removeChild(rx.firstChild);
    App.charCount = rx.textContent.length;
  }
  rx.scrollTop = rx.scrollHeight;
}

function getBufferText() {
  const rx = $('rxText').cloneNode(true);
  const c = rx.querySelector('.cursor');
  if (c) c.remove();
  return rx.textContent;
}

// ---------------------------------------------------------------- rendering
const specCv = $('spectrum'), wfCv = $('waterfall'), rulerCv = $('ruler'), scopeCv = $('scope');
const specCtx = specCv.getContext('2d');
const wfCtx = wfCv.getContext('2d');
const rulerCtx = rulerCv.getContext('2d');
const scopeCtx = scopeCv.getContext('2d');

// waterfall colormaps — one that reads well on a dark screen, one on a light
function buildCmap(stops) {
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const p = i / 255 * (stops.length - 1);
    const s = Math.min(Math.floor(p), stops.length - 2);
    const f = p - s;
    for (let c = 0; c < 3; c++)
      lut[i * 3 + c] = Math.round(stops[s][c] * (1 - f) + stops[s + 1][c] * f);
  }
  return lut;
}
const CMAP_DARK = buildCmap([
  [0, 8, 24], [8, 24, 68], [16, 64, 130], [18, 130, 180],
  [60, 200, 190], [180, 230, 120], [255, 220, 80], [255, 255, 230]
]);
const CMAP_LIGHT = buildCmap([
  [246, 249, 253], [206, 224, 240], [150, 196, 224], [86, 160, 200],
  [40, 140, 150], [120, 170, 60], [220, 150, 20], [150, 40, 10]
]);
let CMAP = CMAP_DARK;

// canvas colours follow the theme, read from the stylesheet so there is a
// single source of truth for both
let CV = {};
function readThemeColors() {
  const cs = getComputedStyle(document.body);
  const v = (n, fallback) => (cs.getPropertyValue(n).trim() || fallback);
  CV = {
    bg: v('--cv-bg', '#0a0f18'),
    rulerBg: v('--cv-rulerbg', '#10161f'),
    tick: v('--cv-tick', '#3a465a'),
    dim: v('--text-dim', '#8494ab'),
    accent: v('--accent', '#35c3f0'),
    accent2: v('--accent2', '#ffb454'),
    scope: v('--cv-scope', '#7dd3a8'),
    bad: v('--bad', '#f87171'),
  };
  CMAP = document.body.classList.contains('light') ? CMAP_LIGHT : CMAP_DARK;
}
readThemeColors();
window.addEventListener('themechange', () => {
  readThemeColors();
  drawRuler();
  if (App.analyser) { drawSpectrum(); drawScope(); }
});

function sizeCanvases() {
  const dpr = window.devicePixelRatio || 1;
  for (const cv of [specCv, wfCv, rulerCv, scopeCv]) {
    const r = cv.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width * dpr));
    const h = Math.max(1, Math.round(r.height * dpr));
    if (cv.width !== w || cv.height !== h) {
      // preserve waterfall history through resize
      if (cv === wfCv && cv.width > 0 && cv.height > 0) {
        const tmp = document.createElement('canvas');
        tmp.width = cv.width; tmp.height = cv.height;
        tmp.getContext('2d').drawImage(cv, 0, 0);
        cv.width = w; cv.height = h;
        wfCtx.drawImage(tmp, 0, 0, w, h);
      } else {
        cv.width = w; cv.height = h;
      }
    }
  }
}
new ResizeObserver(sizeCanvases).observe($('specWrap'));
new ResizeObserver(sizeCanvases).observe(scopeCv);

function freqToX(f, w) {
  const [lo, hi] = viewRange();
  return (f - lo) / (hi - lo) * w;
}
function xToFreq(x, w) {
  const [lo, hi] = viewRange();
  return lo + x / w * (hi - lo);
}

function drawSpectrum() {
  const w = specCv.width, h = specCv.height;
  specCtx.fillStyle = CV.bg;
  specCtx.fillRect(0, 0, w, h);
  if (!App.analyser) return;

  const sr = App.ac.sampleRate, n = App.fftBuf.length;
  const hzPerBin = sr / 2 / n;
  const [lo, hi] = viewRange();

  specCtx.beginPath();
  specCtx.strokeStyle = CV.accent;
  specCtx.lineWidth = Math.max(1, w / 1200);
  for (let x = 0; x < w; x++) {
    const f = lo + x / w * (hi - lo);
    const bin = clamp(Math.round(f / hzPerBin), 0, n - 1);
    const v = App.fftBuf[bin] / 255;
    const y = h - v * h * 0.95;
    x === 0 ? specCtx.moveTo(x, y) : specCtx.lineTo(x, y);
  }
  specCtx.stroke();

  // tuned frequency line
  const tx = freqToX(App.freq, w);
  specCtx.strokeStyle = 'rgba(255,80,80,.9)';
  specCtx.beginPath();
  specCtx.moveTo(tx, 0); specCtx.lineTo(tx, h);
  specCtx.stroke();
}

function drawWaterfall() {
  const w = wfCv.width, h = wfCv.height;
  if (!App.analyser || w < 2) return;
  // scroll down by 1px, new line on top
  wfCtx.drawImage(wfCv, 0, 0, w, h - 1, 0, 1, w, h - 1);
  const row = wfCtx.createImageData(w, 1);
  const sr = App.ac.sampleRate, n = App.fftBuf.length;
  const hzPerBin = sr / 2 / n;
  const [lo, hi] = viewRange();
  for (let x = 0; x < w; x++) {
    const f = lo + x / w * (hi - lo);
    const bin = clamp(Math.round(f / hzPerBin), 0, n - 1);
    const v = App.fftBuf[bin];
    row.data[x * 4]     = CMAP[v * 3];
    row.data[x * 4 + 1] = CMAP[v * 3 + 1];
    row.data[x * 4 + 2] = CMAP[v * 3 + 2];
    row.data[x * 4 + 3] = 255;
  }
  wfCtx.putImageData(row, 0, 0);
  // position DOM tune marker
  const rect = wfCv.getBoundingClientRect();
  const [l2, h2] = viewRange();
  $('tuneMarker').style.left = ((App.freq - l2) / (h2 - l2) * rect.width) + 'px';
}

function drawRuler() {
  const w = rulerCv.width, h = rulerCv.height;
  rulerCtx.fillStyle = CV.rulerBg;
  rulerCtx.fillRect(0, 0, w, h);
  const [lo, hi] = viewRange();
  const span = hi - lo;
  const step = span > 2000 ? 500 : span > 900 ? 250 : 100;
  const minor = step / 5;
  rulerCtx.fillStyle = CV.dim;
  rulerCtx.strokeStyle = CV.tick;
  rulerCtx.font = `${Math.round(10 * (window.devicePixelRatio || 1))}px sans-serif`;
  rulerCtx.textAlign = 'center';
  for (let f = Math.ceil(lo / minor) * minor; f <= hi; f += minor) {
    const x = freqToX(f, w);
    const major = Math.abs(f % step) < 1;
    rulerCtx.beginPath();
    rulerCtx.moveTo(x, 0);
    rulerCtx.lineTo(x, major ? h * 0.4 : h * 0.22);
    rulerCtx.stroke();
    if (major) rulerCtx.fillText(f.toFixed(0), x, h * 0.92);
  }
}

function drawScope() {
  const w = scopeCv.width, h = scopeCv.height;
  scopeCtx.fillStyle = CV.bg;
  scopeCtx.fillRect(0, 0, w, h);
  const det = App.detector;
  const ring = App.envRing, n = ring.length;
  const scale = Math.max(det.peak * 1.25, 1e-4);

  // envelope trace
  scopeCtx.beginPath();
  scopeCtx.strokeStyle = CV.scope;
  scopeCtx.lineWidth = Math.max(1, w / 1400);
  for (let x = 0; x < w; x++) {
    const idx = (App.envRingPos + Math.floor(x / w * n)) % n;
    const v = clamp(ring[idx] / scale, 0, 1);
    const y = h - v * (h - 6) - 3;
    x === 0 ? scopeCtx.moveTo(x, y) : scopeCtx.lineTo(x, y);
  }
  scopeCtx.stroke();

  // threshold line
  const ty = h - clamp(det.thr / scale, 0, 1) * (h - 6) - 3;
  scopeCtx.strokeStyle = det.auto ? CV.accent2 : CV.bad;
  scopeCtx.setLineDash([6, 4]);
  scopeCtx.beginPath();
  scopeCtx.moveTo(0, ty); scopeCtx.lineTo(w, ty);
  scopeCtx.stroke();
  scopeCtx.setLineDash([]);

  // noise floor line
  const ny = h - clamp(det.noise / scale, 0, 1) * (h - 6) - 3;
  scopeCtx.strokeStyle = CV.dim + '80';
  scopeCtx.beginPath();
  scopeCtx.moveTo(0, ny); scopeCtx.lineTo(w, ny);
  scopeCtx.stroke();
}

let frame = 0;
function renderLoop() {
  requestAnimationFrame(renderLoop);
  if (!App.running || !App.analyser) return;
  App.analyser.getByteFrequencyData(App.fftBuf);
  frame++;
  drawSpectrum();
  drawWaterfall();
  if (frame % 15 === 0) drawRuler();
  drawScope();
  runAfc();

  // input level meter — the quickest way to tell whether audio is arriving
  if (frame % 4 === 0 && App.timeBuf) {
    App.analyser.getByteTimeDomainData(App.timeBuf);
    let sum = 0;
    for (let i = 0; i < App.timeBuf.length; i++) {
      const v = (App.timeBuf[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / App.timeBuf.length);
    const db = 20 * Math.log10(Math.max(rms, 1e-6));
    // map -60..0 dBFS onto the bar
    $('levelBar').style.width = clamp((db + 60) / 60 * 100, 0, 100).toFixed(1) + '%';
    $('levelVal').textContent = db < -59 ? 'silent' : db.toFixed(0) + ' dB';
    $('levelVal').style.color = db < -59 ? 'var(--bad)' : 'var(--text-dim)';
  }

  // status updates ~5 Hz
  if (frame % 12 === 0) {
    const wpmTxt = App.detector.peak > App.detector.noise * 2 || App.decoder.silenceMs < 3000
      ? App.decoder.wpm : '–';
    $('hWpm').textContent = wpmTxt;
    $('cmpWpm').textContent = wpmTxt;
    $('stDot').textContent = App.decoder.dotMs.toFixed(0);
    $('stRatio').textContent = '1:' + (App.decoder.dashMs / App.decoder.dotMs).toFixed(1);
    const snr = App.detector.snrDb;
    $('hSnr').textContent = snr > 1 ? snr.toFixed(0) : '–';
    $('stThr').textContent = App.detector.auto ? 'auto' : 'manual';
    $('keyLamp').classList.toggle('on', App.detector.keyed);
  }
}
renderLoop();

// ---------------------------------------------------------------- UI wiring
$('btnStart').addEventListener('click', async () => {
  if (!App.running) {
    await ensureAudio();
    await App.ac.resume();
    App.running = true;
    $('btnStart').textContent = '■ Stop';
    $('btnStart').classList.remove('primary');
    $('btnStart').classList.add('danger');
    $('stateDot').classList.add('on');
    $('stState').textContent = 'running';
    sizeCanvases();
    await attachSource();
  } else {
    App.running = false;
    stopSend();
    if (App.micStream) { App.micStream.getTracks().forEach(t => t.stop()); App.micStream = null; }
    if (App.fileNode) { try { App.fileNode.stop(); } catch {} App.fileNode = null; }
    await App.ac.suspend();
    $('btnStart').textContent = '▶ Start';
    $('btnStart').classList.add('primary');
    $('btnStart').classList.remove('danger');
    $('stateDot').classList.remove('on');
    $('stState').textContent = 'stopped';
    setMsg('');
  }
});

$('srcMic').addEventListener('click', () => selectSource('mic'));
$('srcFile').addEventListener('click', () => selectSource('file'));
$('srcGen').addEventListener('click', () => selectSource('gen'));

$('chkMonitor').addEventListener('change', () => {
  if (App.monitorGain)
    App.monitorGain.gain.value = $('chkMonitor').checked ? 0.5 : 0;
});

// ------------------------------------------------- rig control (OmniRig bridge)
const Rig = { available: false, freq: 0 };

async function rigPoll() {
  try {
    const r = await fetch('/rig/status?rig=' + $('selRig').value);
    const j = await r.json();
    Rig.available = j.available;
    Rig.freq = j.freq || 0;
    $('rigStatus').textContent = j.available
      ? (j.rigType ? j.rigType + ' · ' : '') + (j.status || 'online')
      : (j.reason || 'not connected');
    $('rigFreq').textContent = j.freq ? (j.freq / 1e6).toFixed(5) + ' MHz' : '–';
  } catch {
    Rig.available = false;
    $('rigStatus').textContent = 'bridge offline';
    $('rigFreq').textContent = '–';
  }
}
setInterval(rigPoll, 1500);
rigPoll();

// Retune the transceiver so the clicked signal lands on the TX pitch
// (zero-beat), then park the decoder on that pitch — by VFO or RIT.
async function rigTuneTo(audioFreq) {
  if (!Rig.available || !$('chkRigTune').checked) return false;
  const txPitch = +$('numTxPitch').value;
  const delta = Math.round((audioFreq - txPitch) * +$('selSideband').value);
  const rig = +$('selRig').value;
  const useRit = $('selTuneBy').value === 'rit';

  // Read the dial fresh rather than trusting the once-a-second poll. Another
  // program sharing OmniRig — a cluster or logging application — may have just
  // moved the radio, and tuning from a stale frequency would land us in the
  // wrong place.
  try {
    const st = await (await fetch('/rig/status?rig=' + rig)).json();
    if (st.available && st.freq) Rig.freq = st.freq;
  } catch { /* fall back to the polled value */ }

  if (!useRit && !Rig.freq) return false;
  try {
    const r = await fetch(useRit ? '/rig/rit' : '/rig/freq', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(useRit ? { rig, delta } : { rig, freq: Rig.freq + delta }),
    });
    const j = await r.json();
    if (!j.ok) { setMsg('rig tune failed: ' + (j.reason || '?')); return false; }
    setFreq(txPitch);
    setMsg((useRit ? 'RIT ' : 'rig tuned ') + (delta > 0 ? '+' : '') + delta + ' Hz');
    rigPoll();
    return true;
  } catch { return false; }
}

$('btnRitZero').addEventListener('click', async () => {
  try {
    const j = await (await fetch('/rig/rit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rig: +$('selRig').value, offset: 0 }),
    })).json();
    setMsg(j.ok ? 'RIT cleared' : 'RIT: ' + (j.reason || 'failed'));
  } catch { setMsg('bridge offline'); }
});

// tuning
wfCv.addEventListener('click', async (e) => {
  const r = wfCv.getBoundingClientRect();
  const f = xToFreq((e.clientX - r.left) / r.width * wfCv.width, wfCv.width);
  if (!(await rigTuneTo(f))) setFreq(f);
});
specCv.addEventListener('click', (e) => {
  const r = specCv.getBoundingClientRect();
  setFreq(xToFreq((e.clientX - r.left) / r.width * specCv.width, specCv.width));
});

$('btnAfc').addEventListener('click', () => {
  App.afc = !App.afc;
  $('btnAfc').classList.toggle('toggled', App.afc);
  saveSoon();
});
$('btnGtm').addEventListener('click', goToMax);
$('btnAutoGtm').addEventListener('click', () => {
  App.autoGtm = !App.autoGtm;
  $('btnAutoGtm').classList.toggle('toggled', App.autoGtm);
  saveSoon();
});
$('selSpan').addEventListener('change', () => { App.span = $('selSpan').value; drawRuler(); });
$('selBw').addEventListener('change', () => {
  App.bw = +$('selBw').value;
  if (App.worklet) App.worklet.port.postMessage({ bw: App.bw });
});
$('selSmooth').addEventListener('change', () => {
  if (App.worklet) App.worklet.port.postMessage({ smoothMs: +$('selSmooth').value });
});
$('selAfcRange').addEventListener('change', () => { App.afcRange = +$('selAfcRange').value; });
$('chkFist').addEventListener('change', () => {
  const on = $('chkFist').checked;
  App.decoder.fistAdapt = on;
  App.multi.chans.forEach(c => { c.decoder.fistAdapt = on; });
});
$('chkRepair').addEventListener('change', () => {
  const on = $('chkRepair').checked;
  App.decoder.repair = on;
  App.multi.chans.forEach(c => { c.decoder.repair = on; });
  $('btnEc').classList.toggle('toggled', on);
});
$('btnEc').addEventListener('click', () => {
  $('chkRepair').checked = !$('chkRepair').checked;
  $('chkRepair').dispatchEvent(new Event('change'));
});
$('btnMulti').addEventListener('click', () => toggleMulti());

// threshold
$('btnAutoThr').addEventListener('click', () => {
  App.detector.auto = !App.detector.auto;
  $('btnAutoThr').classList.toggle('toggled', App.detector.auto);
});
scopeCv.addEventListener('click', (e) => {
  const r = scopeCv.getBoundingClientRect();
  const yFrac = 1 - (e.clientY - r.top) / r.height;
  const scale = Math.max(App.detector.peak * 1.25, 1e-4);
  App.detector.manualThr = yFrac * scale;
  App.detector.auto = false;
  $('btnAutoThr').classList.remove('toggled');
});

// speed
// compact view — shrink to just the decoded text, e.g. to tuck in a corner
// during a contest, and expand back to the full application
let compactPrevSize = null;
function setCompact(on) {
  document.body.classList.toggle('compact', on);
  $('btnCompact').textContent = on ? '⤢ Expand' : '▁ Compact';
  $('btnCompact').title = on ? 'Return to the full application'
                             : 'Compact view — show only the decoded text in a small window';
  try {
    if (on) {
      compactPrevSize = [window.outerWidth, window.outerHeight];
      window.resizeTo(460, 300);
    } else if (compactPrevSize) {
      window.resizeTo(compactPrevSize[0], compactPrevSize[1]);
      compactPrevSize = null;
    }
  } catch { /* window not script-resizable — CSS compaction still applies */ }
  requestAnimationFrame(sizeCanvases);
}
$('btnCompact').addEventListener('click', () => setCompact(!document.body.classList.contains('compact')));

$('btnLock').addEventListener('click', () => {
  App.decoder.locked = !App.decoder.locked;
  $('btnLock').classList.toggle('toggled', App.decoder.locked);
});
const updateLimits = () => {
  App.decoder.setLimits(+$('numWpmMin').value, +$('numWpmMax').value);
  App.multi.chans.forEach(c => c.decoder.setLimits(+$('numWpmMin').value, +$('numWpmMax').value));
};
$('numWpmMin').addEventListener('change', updateLimits);
$('numWpmMax').addEventListener('change', updateLimits);
updateLimits();

// text buffer
$('btnClear').addEventListener('click', () => {
  const rx = $('rxText');
  rx.innerHTML = '<span class="cursor"></span>';
  App.charCount = 0;
  App.decoder.reset();
});
$('btnCopy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(getBufferText());
  setMsg('copied to clipboard');
});
$('btnSave').addEventListener('click', () => {
  const blob = new Blob([getBufferText()], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const d = new Date();
  a.download = `cw-${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}-${String(d.getHours()).padStart(2,'0')}${String(d.getMinutes()).padStart(2,'0')}.txt`;
  a.click();
  URL.revokeObjectURL(a.href);
});

// generator controls
$('genWpm').addEventListener('input', () => $('genWpmVal').textContent = $('genWpm').value + ' wpm');
$('genFreq').addEventListener('input', () => {
  $('genFreqVal').textContent = $('genFreq').value + ' Hz';
  if (App.gen.osc) App.gen.osc.frequency.setTargetAtTime(+$('genFreq').value, App.ac.currentTime, 0.02);
});
$('genNoise').addEventListener('input', () => {
  $('genNoiseVal').textContent = $('genNoise').value + ' %';
  updateGenNoise();
});
$('genQsb').addEventListener('change', updateQsb);
$('selGenMode').addEventListener('change', () => {
  const contest = $('selGenMode').value === 'contest';
  $('rowStations').style.display = contest ? '' : 'none';
  $('rowVarSpeed').style.display = contest ? '' : 'none';
  $('genText').style.display = contest ? 'none' : '';
});
$('btnSend').addEventListener('click', () => {
  if ($('selGenMode').value === 'contest') {
    if (!App.gen.contest) startContest();
  } else {
    sendMorse();
  }
});
$('btnStopSend').addEventListener('click', stopSend);

function setMsg(m) { $('stMsg').textContent = m; }

setFreq(700);
sizeCanvases();
drawRuler();

// ---------------------------------------------------------------- persistence
// All settings survive a reload, automatically.
const PERSIST_IDS = ['selBw', 'selSpan', 'selSmooth', 'selAfcRange', 'chkFist',
  'chkRepair', 'numWpmMin', 'numWpmMax', 'selDevice', 'selChannel',
  'selGenMode', 'numStations', 'genVarSpeed',
  'genText', 'genWpm', 'genFreq', 'genNoise', 'genQsb', 'genLoop', 'chkMonitor',
  'numTxPitch', 'selSideband', 'selRig', 'chkRigTune', 'selTuneBy'];
let saveTimer = null;
function saveSettings() {
  const o = { freq: App.freq, afc: App.afc, autoGtm: App.autoGtm, multi: App.multi.enabled };
  for (const id of PERSIST_IDS) {
    const el = $(id);
    o[id] = el.type === 'checkbox' ? el.checked : el.value;
  }
  try { localStorage.setItem('cwstudio', JSON.stringify(o)); } catch {}
}
function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(saveSettings, 400); }
(function loadSettings() {
  let o = {};
  try { o = JSON.parse(localStorage.getItem('cwstudio') || '{}'); } catch {}
  for (const id of PERSIST_IDS) {
    if (o[id] === undefined) continue;
    const el = $(id);
    if (el.type === 'checkbox') el.checked = o[id];
    else el.value = o[id];
    el.dispatchEvent(new Event('change'));
    el.dispatchEvent(new Event('input'));
  }
  if (o.freq) setFreq(o.freq);
  if (o.afc) { App.afc = true; $('btnAfc').classList.add('toggled'); }
  if (o.autoGtm) { App.autoGtm = true; $('btnAutoGtm').classList.add('toggled'); }
  if (o.multi) toggleMulti(true);
  document.addEventListener('change', saveSoon, true);
  document.addEventListener('input', saveSoon, true);
})();

// ---------------------------------------------------------------- showcase
// "?demo" sets up a contest pileup on the practice generator and starts it at
// the first click (browsers require one gesture before audio may run). Handy
// for demonstrating the decoder without a radio connected.
if (new URLSearchParams(location.search).has('demo')) {
  const runDemo = () => {
    document.removeEventListener('click', runDemo);
    $('selGenMode').value = 'contest';
    $('selGenMode').dispatchEvent(new Event('change'));
    $('numStations').value = '3';
    $('genVarSpeed').checked = true;
    $('genNoise').value = '18';
    $('genNoise').dispatchEvent(new Event('input'));
    if (!App.multi.enabled) toggleMulti(true);
    if (!App.running) $('btnStart').click();
    setTimeout(() => $('btnSend').click(), 700);
    // park the main decoder on the strongest caller so it copies too
    setTimeout(() => { goToMax(); App.afc = true; $('btnAfc').classList.add('toggled'); }, 4000);
  };
  document.addEventListener('click', runDemo);
  setMsg('demo mode — click anywhere to start a simulated contest pileup');
}

// ---------------------------------------------------------------- heartbeat
// keeps the local service alive; when every page closes, the server exits
setInterval(() => fetch('/heartbeat').catch(() => {}), 5000);
fetch('/heartbeat').catch(() => {});
