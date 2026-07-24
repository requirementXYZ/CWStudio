// CW Studio - DSP AudioWorklet
// Bandpass filter (2x cascaded RBJ biquad) centered on the tuned frequency,
// followed by envelope detection and decimation. Posts envelope batches to
// the main thread where keying detection / Morse decoding happens.

class CWProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.f0 = 700;        // tuned frequency, Hz
    this.bw = 200;        // nominal bandwidth, Hz
    this.smoothMs = 5;    // envelope smoothing time constant

    // biquad states (2 sections)
    this.x1a = 0; this.x2a = 0; this.y1a = 0; this.y2a = 0;
    this.x1b = 0; this.x2b = 0; this.y1b = 0; this.y2b = 0;

    this.env = 0;
    this.decim = 0;
    this.DECIM = 32;
    this.buf = [];

    this.updateCoeffs();

    this.port.onmessage = (e) => {
      const d = e.data;
      if (d.f0 !== undefined) this.f0 = d.f0;
      if (d.bw !== undefined) this.bw = d.bw;
      if (d.smoothMs !== undefined) this.smoothMs = d.smoothMs;
      this.updateCoeffs();
    };
  }

  updateCoeffs() {
    const sr = sampleRate;
    const f0 = Math.min(Math.max(this.f0, 50), sr / 2 - 100);
    const Q = f0 / Math.max(this.bw, 20);
    const w0 = 2 * Math.PI * f0 / sr;
    const alpha = Math.sin(w0) / (2 * Q);
    const a0 = 1 + alpha;
    // RBJ bandpass, constant 0 dB peak gain
    this.b0 = alpha / a0;
    this.b1 = 0;
    this.b2 = -alpha / a0;
    this.a1 = (-2 * Math.cos(w0)) / a0;
    this.a2 = (1 - alpha) / a0;

    // one-pole envelope smoothing
    const tau = this.smoothMs / 1000;
    this.envAlpha = 1 - Math.exp(-1 / (sr * tau));
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    const { b0, b2, a1, a2, envAlpha } = this;

    for (let i = 0; i < ch.length; i++) {
      const x = ch[i];
      // section 1
      let y = b0 * x + b2 * this.x2a - a1 * this.y1a - a2 * this.y2a;
      this.x2a = this.x1a; this.x1a = x;
      this.y2a = this.y1a; this.y1a = y;
      // section 2
      const x2 = y;
      y = b0 * x2 + b2 * this.x2b - a1 * this.y1b - a2 * this.y2b;
      this.x2b = this.x1b; this.x1b = x2;
      this.y2b = this.y1b; this.y1b = y;

      const r = Math.abs(y);
      this.env += (r - this.env) * envAlpha;

      if (++this.decim >= this.DECIM) {
        this.decim = 0;
        this.buf.push(this.env);
      }
    }

    if (this.buf.length >= 16) {
      this.port.postMessage({ env: new Float32Array(this.buf) });
      this.buf.length = 0;
    }
    return true;
  }
}

registerProcessor('cw-processor', CWProcessor);
