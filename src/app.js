/* CW Studio — modern Morse decoder
 * Signal path: source → bandpass+envelope (AudioWorklet) → adaptive threshold
 * keying detector → timing classifier → Morse decoder → text.
 */
'use strict';

// ---------------------------------------------------------------- Morse table
const MORSE = {
  '.-':'A','-...':'B','-.-.':'C','-..':'D','.':'E','..-.':'F','--.':'G',
  '....':'H','..':'I','.---':'J','-.-':'K','.-..':'L','--':'M','-.':'N',
  '---':'O','.--.':'P','--.-':'Q','.-.':'R','...':'S','-':'T','..-':'U',
  '...-':'V','.--':'W','-..-':'X','-.--':'Y','--..':'Z',
  '-----':'0','.----':'1','..---':'2','...--':'3','....-':'4','.....':'5',
  '-....':'6','--...':'7','---..':'8','----.':'9',
  '.-.-.-':'.','--..--':',','..--..':'?','-....-':'-','-..-.':'/',
  '-.--.':'(','-.--.-':')','.-..-.':'"','---...':':','-.-.-.':';',
  '.----.':"'",'-...-':'=','.-.-.':'+','..--.-':'_','.--.-.':'@',
  '...-.-':'<SK>','.-...':'<AS>','-.-.-':'<KA>','...-.':'<SN>','.-.-':'<AA>',
  '........':'<ERR>'
};
const TEXT_TO_MORSE = (() => {
  const m = {};
  for (const [code, ch] of Object.entries(MORSE)) if (ch.length === 1) m[ch] = code;
  return m;
})();

// ------------------------------------------------- language prior
// English letter ranking + common English/ham-radio bigrams. Used to score
// candidates when repairing a symbol, and when re-reading a whole word.
const LETTER_RANK = 'ETAOINSRHLDCUMFWGPYBVKXJQZ';
const COMMON_BIGRAMS = new Set(('TH,HE,IN,ER,AN,RE,ON,AT,EN,ND,TI,ES,OR,TE,OF,ED,' +
  'IS,IT,AL,AR,ST,TO,NT,NG,SE,HA,AS,OU,IO,LE,VE,CO,ME,DE,HI,RI,RO,IC,NE,EA,RA,CE,' +
  'CQ,QR,QS,QT,QH,SK,TU,UR,RS,DX,73,88,59,99,55,GM,GA,GE,GN,OM,YL,WX,HW,FB,ES,PS').split(','));
function langScore(prev, ch) {
  const c = ch[0];
  if (COMMON_BIGRAMS.has(prev + c)) return 1;
  if (/[0-9]/.test(c) && /[0-9]/.test(prev)) return 0.85;  // numbers come in groups
  const r = LETTER_RANK.indexOf(c);
  if (r >= 0) return 0.65 * (1 - r / LETTER_RANK.length);
  return 0.15;
}

// Words and abbreviations that turn up constantly on the air. An operator
// reading through sloppy spacing is really doing this: recognising the word
// despite the timing. Short greetings (GE, GA, GM) are in here because they
// are the most fragile of all — "GE" is `--. .`, which merges into `--..` = Z
// at the slightest squeeze, and often runs straight into the other station's
// callsign.
const HAM_WORDS = new Set(('CQ,DE,TU,TNX,TKS,QTH,QSL,QRZ,QRM,QRN,QSB,QSY,QRP,QRT,' +
  'QRS,QRQ,QSO,QRL,RST,UR,URS,RIG,ANT,PWR,WX,HR,HW,OM,YL,XYL,GM,GA,GE,GN,BTU,ES,' +
  'PSE,DX,FB,RPT,AGN,ABT,WL,WUD,CUD,SRI,HPE,CUL,GL,GB,BCNU,VY,NR,MNI,GUD,TEST,' +
  'MORNING,AFTERNOON,EVENING,NIGHT,GOOD,NAME,THE,AND,YOU,ARE,FOR,WITH,HERE,THIS,' +
  'THAT,HAVE,FROM,NICE,COPY,SIGNAL,SIGS,BAND,ANTENNA,POWER,WATTS,RADIO,STATION,' +
  'WEATHER,TEMP,RAIN,SUN,CLOUDY,WINDY,COLD,WARM,HOT,K,KN,AR,SK,BK,R,OK,IS,IN,IT,' +
  'TO,OF,MY,AT,ON,AS,BE,SO,WE,73,88,' +
  // ragchew vocabulary — "SURE" is another fragile one: its R and E merge
  // into `.-..` = L, so it arrives as "SUL"
  'SURE,ALSO,WELL,VERY,MUCH,BEEN,WILL,WORK,TIME,YEAR,YEARS,DAY,DAYS,BACK,WEEK,' +
  'FIRST,LAST,NEW,OLD,BIG,SMALL,LOW,HIGH,SOLID,LOUD,WEAK,STRONG,NOISE,LOCAL,' +
  'THANKS,PLEASE,AGAIN,ABOUT,LOOK,LIKE,WHEN,WHAT,YOUR,OUR,ALL,NOT,BUT,CAN,GET,' +
  'HAM,HOME,LAND,CITY,TOWN,NORTH,SOUTH,EAST,WEST,MILES,KM,SEND,SENT,HEAR,HEARD,' +
  'CALL,CALLING,AGE,JOB,SKED,LOOP,DIPOLE,VERT,BEAM,YAGI,WIRE,TUBE,VALVE,KEY,' +
  'PADDLE,BUG,STRAIGHT,RCVR,XCVR,XMTR,WATT,FT,MTR,MTRS,VOLTS,AMP,SOLAR,FLARE').split(','));

// Proper callsign shape: prefix, then a digit, then a short suffix. Kept
// strict so that a greeting run together with a call ("GEM0ABC") is not
// mistaken for a legitimate callsign and left alone.
const CALL_RE = /^([A-Z]{1,2}|[0-9][A-Z]|[A-Z][0-9])[0-9][A-Z]{1,4}$/;

// Find the natural dividing line between "gap inside a character" and "gap
// between characters" from one word's own gaps. An operator judges spacing
// relative to the surrounding sending rather than against a fixed rule, which
// is why compressed sending still reads correctly to the ear: the gaps stay
// in proportion even when they are all short.
function wordGapBoundary(gaps) {
  if (gaps.length < 3) return null;
  const s = [...gaps].sort((a, b) => a - b);
  let bi = -1, br = 1.55;                    // need a clear step, not a drift
  for (let i = 0; i < s.length - 1; i++) {
    const r = s[i + 1] / Math.max(s[i], 1);
    if (r > br) { br = r; bi = i; }
  }
  return bi < 0 ? null : Math.sqrt(s[bi] * s[bi + 1]);
}

// How plausible is this run of characters as a single on-air "word"?
function wordPlausibility(word) {
  if (!word) return 0;
  if (HAM_WORDS.has(word)) return 4;
  if (/^(5NN|599|5N9|589|579|559|55N)$/.test(word)) return 3.5;
  if (CALL_RE.test(word)) return 3;
  if (/^[0-9]{1,4}$/.test(word)) return 2;
  let s = 0;
  for (let i = 0; i < word.length; i++) s += langScore(i ? word[i - 1] : ' ', word[i]);
  s = (s / word.length) * 2;              // ~0 .. 2
  if (word.length > 8) s -= 0.5;          // long unpronounceable runs are unlikely
  return s;
}

// ---------------------------------------------------------------- utilities
const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

// ---------------------------------------------------------------- decoder
class MorseDecoder {
  constructor(onChar) {
    this.onChar = onChar;       // (char|null, code, repaired)
    this.dotMs = 60;            // dot cluster center (20 wpm initial)
    this.dashMs = 180;          // dash cluster center — tracked separately,
                                // NOT forced to 3×dot, so individual "fists"
                                // (heavy/light weighting) decode correctly
    this.gapDotMs = 60;         // intra-character gap center
    this.gapCharMs = 180;       // inter-character gap center
    this.minDot = 1200 / 55;
    this.maxDot = 1200 / 8;
    this.locked = false;
    this.fistAdapt = true;      // track the operator's actual timing ratios
    this.repair = true;         // probabilistic error correction
    this.symbolDurs = [];       // mark durations of the character in progress
    this.symbolGaps = [];       // gaps between those marks
    this.charDone = true;
    this.wordDone = true;
    this.silenceMs = 0;
    this.onLongSilence = null;  // callback for Auto-GTM
    this.longSilenceFired = false;
    this.marks = [];            // recent mark durations for cluster analysis
    this.gaps = [];             // recent raw key-up gaps (any length)
    this.prevChar = ' ';        // language-model context for repair scoring
    this.spaceCarry = 0;        // gap time swallowed by a rejected noise chip
    this.lastGapMs = 0;
    this.wordMarks = [];        // every mark of the word in progress …
    this.wordGaps = [];         // … and the gaps between them, for re-reading
    this.wordEmitted = [];      // what was actually shown for this word
    this.onReviseWord = null;   // (chars, word) => void
  }
  // optimal decision boundaries sit at the geometric mean of the two clusters;
  // dot-derived fallbacks keep acquisition fast before the gap clusters settle
  get markBoundary() { return Math.sqrt(this.dotMs * this.dashMs); }
  get charGapThr() {
    return Math.min(Math.sqrt(this.gapDotMs * this.gapCharMs), this.dotMs * 2.3);
  }
  get wordGapThr() {
    return Math.min(this.gapCharMs * 1.5, this.dotMs * 5.5);
  }
  get wpm() { return Math.round(1200 / this.dotMs); }

  setLimits(minWpm, maxWpm) {
    this.minDot = 1200 / clamp(maxWpm, 4, 99);
    this.maxDot = 1200 / clamp(minWpm, 4, 99);
    this.dotMs = clamp(this.dotMs, this.minDot, this.maxDot);
    this.dashMs = clamp(this.dashMs, this.dotMs * 1.9, this.dotMs * 5);
  }

  // completed mark (key-down) of durMs
  onMark(durMs) {
    if (durMs < Math.max(this.dotMs * 0.3, 8)) {
      // noise chip — treat it as part of the surrounding gap so that
      // character/word timing is not broken by an impulse spike
      this.spaceCarry = this.lastGapMs + durMs;
      return;
    }
    this.spaceCarry = 0;
    this.silenceMs = 0;
    this.longSilenceFired = false;
    if (!this.locked) {
      this.marks.push(durMs);
      if (this.marks.length > 24) this.marks.shift();
      this.updateSpeed();
    }
    this.symbolDurs.push(durMs);
    this.wordMarks.push(durMs);
    this.charDone = false;
    this.wordDone = false;
  }

  // completed key-up gap
  onGap(rawMs) {
    const durMs = rawMs + this.spaceCarry;   // include time around noise chips
    this.lastGapMs = durMs;
    // gaps *within* the current word, paired with wordMarks for re-reading
    if (this.wordMarks.length) this.wordGaps.push(durMs);
    if (durMs > 8 && durMs < 2000) {
      this.gaps.push(durMs);
      if (this.gaps.length > 12) this.gaps.shift();
    }
    if (!this.charDone && durMs < this.charGapThr) this.symbolGaps.push(durMs);
    if (this.locked) return;
    // adapt gap cluster centers to the operator's actual spacing — many fists
    // compress character gaps well below the textbook 3 dots. Classification
    // for adaptation is dot-relative (marks drive dotMs robustly), which
    // avoids a self-referential deadlock at extreme speeds.
    const k = this.fistAdapt ? 0.2 : 0.08;
    if (durMs > this.dotMs * 0.4 && durMs < this.dotMs * 1.8) {
      this.gapDotMs += (durMs - this.gapDotMs) * k;
    } else if (durMs >= this.dotMs * 1.8 && durMs < this.dotMs * 5) {
      this.gapCharMs += (durMs - this.gapCharMs) * k;
    }
    this.gapDotMs = clamp(this.gapDotMs, this.dotMs * 0.5, this.dotMs * 2);
    this.gapCharMs = clamp(this.gapCharMs, this.gapDotMs * 1.8, this.gapDotMs * 5);
  }

  // Robust two-cluster estimate of the dot length from recent mark durations.
  // Immune to a few outliers, unlike a running average.
  updateSpeed() {
    const raw = [...this.marks].sort((x, y) => x - y);
    // median pre-filter: discard dropout chips and stuck-key outliers so they
    // cannot drag the cluster centers
    const med = raw[raw.length >> 1];
    const a = raw.filter(v => v > med * 0.3 && v < med * 4.5);
    if (a.length < 3) return;
    // find the largest relative jump — candidate dot/dash boundary
    let bi = -1, br = 1.8;
    for (let i = 0; i < a.length - 1; i++) {
      const r = a[i + 1] / Math.max(a[i], 1);
      if (r > br) { br = r; bi = i; }
    }
    let dotEst = null, dashEst = null;
    if (bi >= 0) {
      const dots = a.slice(0, bi + 1), dashes = a.slice(bi + 1);
      const dm = dots.reduce((s, v) => s + v, 0) / dots.length;
      const Dm = dashes.reduce((s, v) => s + v, 0) / dashes.length;
      const ratio = Dm / dm;
      if (ratio > 1.9 && ratio < 5.5) { dotEst = dm; dashEst = Dm; }
      else if (dashes.length >= dots.length) dotEst = Dm / 3; // lower group is glitches
      else dotEst = dm;
    } else {
      // single cluster: all marks alike — are they dots or dashes?
      const m = a.reduce((s, v) => s + v, 0) / a.length;
      if (this.gaps.length >= 2) {
        // shortest recent gap ≈ one dot (intra-character spacing)
        const g = Math.min(...this.gaps);
        if (m / g >= 2) { dashEst = m; dotEst = m / 3; } else dotEst = m;
      } else {
        dotEst = Math.abs(m - this.dotMs) < Math.abs(m / 3 - this.dotMs) ? m : m / 3;
      }
      // plausibility: if "dots" of this size violate the speed limits, they
      // were dashes after all
      if (dotEst > this.maxDot && dotEst / 3 >= this.minDot) { dashEst = dotEst; dotEst = dotEst / 3; }
    }
    if (dotEst) this.dotMs = clamp(this.dotMs + (dotEst - this.dotMs) * 0.35, this.minDot, this.maxDot);
    // dash center: follow the operator's measured ratio (or 3×dot when fist
    // adaptation is off); drift gently back to 3×dot when dashes are absent
    if (dashEst) this.dashMs += ((this.fistAdapt ? dashEst : this.dotMs * 3) - this.dashMs) * 0.35;
    else this.dashMs += (this.dotMs * 3 - this.dashMs) * 0.06;
    this.dashMs = clamp(this.dashMs, this.dotMs * 1.9, this.dotMs * 5);
    // weak regularization of gap centers toward mark-derived defaults, plus
    // hard clamps so gap thresholds track large speed changes immediately
    this.gapDotMs = clamp(this.gapDotMs + (this.dotMs - this.gapDotMs) * 0.02,
                          this.dotMs * 0.5, this.dotMs * 2);
    this.gapCharMs = clamp(this.gapCharMs + (this.dotMs * 3 - this.gapCharMs) * 0.02,
                           this.gapDotMs * 1.8, this.gapDotMs * 5);
  }

  // called continuously while key is up, with the running gap duration
  onSpaceProgress(rawMs) {
    const durMs = rawMs + this.spaceCarry;   // include time around noise chips
    this.silenceMs = durMs;
    if (!this.charDone && durMs > this.charGapThr) {
      this.charDone = true;
      this.emitChar();
    }
    if (!this.wordDone && durMs > this.wordGapThr) {
      this.wordDone = true;
      this.finishWord();
      // suppress word spaces until the speed estimate has data behind it
      if (this.marks.length >= 3 || this.locked) {
        this.onChar(' ', null, false);
        this.prevChar = ' ';
      }
    }
    if (!this.longSilenceFired && durMs > this.dotMs * 30) { // ~long pause
      this.longSilenceFired = true;
      if (this.onLongSilence) this.onLongSilence();
    }
  }

  emitChar() {
    const durs = this.symbolDurs, gaps = this.symbolGaps;
    this.symbolDurs = []; this.symbolGaps = [];
    if (!durs.length) return;
    // classify all marks of the character with the *latest* cluster estimates,
    // so estimates converging mid-character still yield the right symbol
    const B = this.markBoundary;
    const code = durs.map(d => d < B ? '.' : '-').join('');
    const ch = MORSE[code];
    if (ch) {
      this.prevChar = ch;
      this.wordEmitted.push(ch);
      this.onChar(ch, code, false);
      return;
    }
    if (this.repair) {
      const fixed = this.tryRepair(durs, gaps, B);
      if (fixed) {
        for (const [c, cd] of fixed) {
          this.prevChar = c;
          this.wordEmitted.push(c);
          this.onChar(c, cd, true);
        }
        return;
      }
    }
    this.wordEmitted.push(null);
    this.onChar(null, code, false);   // unknown → shown as {code}
    this.prevChar = ' ';
  }

  // Probabilistic repair of an undecodable symbol: try flipping the most
  // timing-ambiguous marks, re-merging marks split by a signal dropout, and
  // splitting at a missed character boundary. Candidates are scored by how
  // marginal the altered timing was plus a small language prior.
  tryRepair(durs, gaps, B) {
    if (durs.length > 8) return null;               // garbage burst — don't guess
    const gapsAligned = gaps.length === durs.length - 1;
    const cands = [];
    // 1. flip one dot↔dash, most ambiguous (closest to the boundary) first
    durs.map((d, i) => ({ i, badness: Math.abs(Math.log(d / B)) }))
        .sort((x, y) => x.badness - y.badness)
        .slice(0, 4)
        .forEach(({ i, badness }) => {
          const arr = durs.map(d => d < B ? '.' : '-');
          arr[i] = arr[i] === '.' ? '-' : '.';
          cands.push({ chars: [arr.join('')], penalty: 0.6 + badness });
        });
    if (gapsAligned) {
      // 2. merge two marks split by an implausibly short gap (dropout in a dash)
      gaps.forEach((g, i) => {
        if (g < this.gapDotMs * 0.55 && i + 1 < durs.length) {
          const merged = [...durs.slice(0, i), durs[i] + g + durs[i + 1], ...durs.slice(i + 2)];
          cands.push({ chars: [merged.map(d => d < B ? '.' : '-').join('')], penalty: 0.5 });
        }
      });
      // 3. split an overlong symbol at its longest gap (missed char boundary)
      if (durs.length > 5 && gaps.length) {
        let gi = 0;
        gaps.forEach((g, i) => { if (g > gaps[gi]) gi = i; });
        cands.push({
          chars: [durs.slice(0, gi + 1).map(d => d < B ? '.' : '-').join(''),
                  durs.slice(gi + 1).map(d => d < B ? '.' : '-').join('')],
          penalty: 0.9,
        });
      }
    }
    let best = null;
    for (const cand of cands) {
      const decoded = cand.chars.map(x => MORSE[x]);
      if (decoded.some(d => !d)) continue;          // every piece must decode
      const score = cand.penalty - langScore(this.prevChar, decoded[0]) * 0.5;
      if (!best || score < best.score)
        best = { score, out: decoded.map((d, i) => [d, cand.chars[i]]) };
    }
    return best ? best.out : null;
  }

  // Cut a word's marks into characters. `cuts[i] === true` means a character
  // boundary follows mark i.
  segmentWord(marks, cuts) {
    const B = this.markBoundary;
    const chars = [], codes = [];
    let cur = '';
    for (let i = 0; i < marks.length; i++) {
      cur += marks[i] < B ? '.' : '-';
      if (i === marks.length - 1 || cuts[i]) {
        codes.push(cur);
        chars.push(MORSE[cur] === undefined ? null : MORSE[cur]);
        cur = '';
      }
    }
    return { chars, codes };
  }

  // Re-read the word that just finished.
  //
  // Sending is rarely metronomic: a gap that should say "new character" comes
  // out slightly short and two letters merge (`--.` + `.` = GE becomes `--..`
  // = Z), or an in-character gap stretches and one letter splits into two.
  // Both readings are made of perfectly valid characters, so nothing looks
  // wrong at the character level — an operator only catches it because the
  // word doesn't make sense. That is exactly what this does: reconsider the
  // gaps that were closest to the decision boundary and see whether a
  // different cut reads better as a word.
  finishWord() {
    const marks = this.wordMarks, gaps = this.wordGaps, shown = this.wordEmitted;
    this.wordMarks = []; this.wordGaps = []; this.wordEmitted = [];
    if (!this.repair || !this.onReviseWord) return;
    if (marks.length < 2 || gaps.length !== marks.length - 1) return;
    if (marks.length > 28) return;            // long run — don't second-guess

    // what the operator is actually looking at right now
    const baseBad = shown.filter(c => c === null).length;
    const baseWord = shown.map(c => c === null ? '' : c).join('');
    // a word that already reads as known text is strong evidence — leave it
    if (!baseBad && (HAM_WORDS.has(baseWord) || CALL_RE.test(baseWord))) return;
    const baseScore = baseBad ? -2.5 * baseBad : wordPlausibility(baseWord);

    // Two ways of drawing the character boundaries: the running threshold, and
    // the proportions of this word alone. The second is what rescues sending
    // whose spacing is uniformly tight or loose, because the threshold will
    // have quietly adapted to the wrong side of it.
    const thr = this.charGapThr;
    const starts = [{ cuts: gaps.map(g => g >= thr), cost: 0, ref: thr }];
    const wb = wordGapBoundary(gaps);
    if (wb && Math.abs(Math.log(wb / thr)) > 0.08) {
      starts.push({ cuts: gaps.map(g => g >= wb), cost: 0.3, ref: wb });
    }

    let best = null;
    const consider = (score, chars, word) => {
      if (!best || score > best.score) best = { score, chars, word };
    };

    for (const start of starts) {
      // the reading itself, plus small adjustments to its least certain gaps
      const shaky = gaps
        .map((g, i) => ({ i, amb: Math.abs(Math.log(g / start.ref)) }))
        .filter(o => o.amb < 0.85)
        .sort((a, b) => a.amb - b.amb)
        .slice(0, 4);
      const combos = [[]];
      for (let a = 0; a < shaky.length; a++) {
        combos.push([shaky[a]]);
        for (let b = a + 1; b < shaky.length; b++) combos.push([shaky[a], shaky[b]]);
      }
      for (const combo of combos) {
        const cuts = start.cuts.slice();
        let cost = start.cost;
        for (const c of combo) { cuts[c.i] = !cuts[c.i]; cost += 0.6 + c.amb; }
        const seg = this.segmentWord(marks, cuts);
        if (seg.chars.some(c => c === null)) continue;  // never revise into gibberish
        const word = seg.chars.join('');
        consider(wordPlausibility(word) - cost, seg.chars, word);

        // Two words run together — a greeting backed straight onto a callsign,
        // say. Try breaking at each roomy gap and score the halves.
        if (word.length > 2) {
          let at = 0;
          for (let i = 0; i < cuts.length; i++) {
            if (!cuts[i]) continue;
            at++;
            if (gaps[i] < start.ref * 1.3) continue;
            const L = seg.chars.slice(0, at).join('');
            const R = seg.chars.slice(at).join('');
            const known = (w) => HAM_WORDS.has(w) || CALL_RE.test(w);
            if (!L || !R || !known(L) || !known(R)) continue;
            const s = (wordPlausibility(L) + wordPlausibility(R)) / 2 + 1
                      - cost - 0.6;
            consider(s, [...L.split(''), ' ', ...R.split('')], L + ' ' + R);
          }
        }
      }
    }

    if (best && best.word !== baseWord && best.score > baseScore + 0.75) {
      this.onReviseWord(best.chars, best.word);
      this.prevChar = best.word[best.word.length - 1] || ' ';
    }
  }

  reset() {
    this.symbolDurs = []; this.symbolGaps = [];
    this.charDone = true; this.wordDone = true;
    this.marks.length = 0; this.gaps.length = 0;
    this.prevChar = ' ';
    this.spaceCarry = 0; this.lastGapMs = 0;
    this.wordMarks = []; this.wordGaps = []; this.wordEmitted = [];
  }
}

// ---------------------------------------------------------------- keying detector
class KeyingDetector {
  constructor(decoder) {
    this.decoder = decoder;
    this.auto = true;
    this.thr = 0.05;
    this.manualThr = 0.05;
    this.peak = 0;
    this.noise = 0;
    this.warmupMs = 0;    // fast noise-floor convergence right after start
    this.squelchOpen = false;
    this.keyed = false;
    this.curDur = 0;      // ms in current state
    this.candDur = 0;     // ms of pending opposite state
    this.pendingMark = null;  // finished mark held back for dropout merging
    this.hystHi = 1.12;
    this.hystLo = 0.88;
  }
  // gaps shorter than this right after a mark are treated as dropouts inside
  // the mark (interference, QSB flutter) and spliced out. A dropout is an
  // *anomaly* — so require a baseline of observed gaps first, and only merge
  // gaps clearly shorter than the shortest legitimate spacing seen.
  get mergeThr() {
    const g = this.decoder.gaps;
    if (g.length < 4) return 0;                 // no baseline yet — never merge
    const s = [...g].sort((a, b) => a - b);
    const p25 = s[Math.floor(s.length / 4)];
    return clamp(Math.min(this.decoder.gapDotMs * 0.55, p25 * 0.6), 0, 50);
  }
  get snrDb() {
    if (this.peak <= 0 || this.noise <= 0) return 0;
    return 20 * Math.log10(this.peak / Math.max(this.noise, 1e-6));
  }
  feed(env, dtMs) {
    // peak: fast attack, slow decay — fast enough to follow QSB fading,
    // slow enough to survive inter-word gaps
    if (env > this.peak) this.peak += (env - this.peak) * 0.25;
    else this.peak *= Math.exp(-dtMs / 2000);
    // noise floor: tracks the low side of the envelope
    this.warmupMs += dtMs;
    const upTau = this.warmupMs < 500 ? 120 : 2500;   // converge fast at start
    if (env < this.noise) this.noise += (env - this.noise) * Math.min(dtMs / 200, 1);
    else this.noise += (env - this.noise) * Math.min(dtMs / upTau, 1);

    // squelch: only decode when a real carrier stands above the noise
    const ratio = this.peak / Math.max(this.noise, 1e-6);
    if (this.squelchOpen) { if (ratio < 2.4) this.squelchOpen = false; }
    else if (ratio > 3.2 && this.warmupMs > 300) this.squelchOpen = true;

    if (this.auto) {
      this.thr = this.squelchOpen
        // floor at 2.2× the noise so decaying-peak periods don't let
        // noise spikes through after a transmission ends
        ? Math.max(this.noise + (this.peak - this.noise) * 0.38, this.noise * 2.2)
        : this.peak * 2 + 1e-4;   // squelched → keep detector closed
    } else {
      this.thr = this.manualThr;
    }

    // asymmetric glitch filter: a mark may end on a modest dip, but a gap is
    // only interrupted by a sustained rise (impulse rejection)
    const glitch = this.keyed
      ? clamp(this.decoder.dotMs * 0.25, 8, 25)
      : clamp(this.decoder.dotMs * 0.15, 4, 15);
    const on = this.keyed ? env > this.thr * this.hystLo
                          : env > this.thr * this.hystHi;
    if (on === this.keyed) {
      this.curDur += dtMs + this.candDur;
      this.candDur = 0;
    } else {
      this.candDur += dtMs;
      if (this.candDur >= glitch) {
        if (this.keyed) {
          // key-up: park the finished mark — if the gap turns out to be a
          // brief dropout, the mark continues instead of being reported
          this.pendingMark = this.curDur;
        } else if (this.pendingMark !== null) {
          // key-down while a mark is parked: the gap stayed below mergeThr
          // (otherwise it would have been flushed) — splice it into the mark
          this.curDur = this.pendingMark + this.curDur + this.candDur;
          this.pendingMark = null;
          this.keyed = true;
          this.candDur = 0;
          return;
        } else {
          this.decoder.onGap(this.curDur);
        }
        this.keyed = !this.keyed;
        this.curDur = this.candDur;
        this.candDur = 0;
      }
    }
    if (!this.keyed && this.pendingMark !== null && this.curDur >= this.mergeThr) {
      // gap has outgrown any plausible dropout — the mark really ended
      this.decoder.onMark(this.pendingMark);
      this.pendingMark = null;
    }
    if (!this.keyed && this.pendingMark === null) this.decoder.onSpaceProgress(this.curDur);
  }
}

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
