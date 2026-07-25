/* CW Studio — Morse decoding core.
 *
 * Deliberately free of any DOM or audio dependency: the timing analysis,
 * language model and decoder live here so they can be exercised directly by
 * the accuracy benchmark (benchmark.html) as well as driving the receiver.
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
// The suffix is two characters or more on purpose: a looser pattern matches
// fragments like "L9D", which is enough to make the scorer tear a perfectly
// good word ("LONDON") into a plausible-looking callsign plus a short word.
const CALL_RE = /^([A-Z]{1,2}|[0-9][A-Z]|[A-Z][0-9])[0-9][A-Z]{2,4}$/;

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
    // Badly broken copy is not a spacing problem — it is missing signal. Let
    // the baseline score fall only so far, so that heavily garbled words need
    // a genuinely recognised reading rather than merely a less bad one.
    const baseScore = baseBad ? Math.max(-2.5 * baseBad, -4) : wordPlausibility(baseWord);
    const garbled = baseBad >= 2;
    const recognised = (w) => w.split(' ').every(
      p => HAM_WORDS.has(p) || CALL_RE.test(p) || /^[0-9]{1,4}$/.test(p));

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
          // Only break where the gap genuinely stands out from the word's
          // other character gaps. Without this, every character gap in an
          // evenly sent word is a candidate break, and a long word gets torn
          // into two shorter "recognised" ones.
          const charGaps = gaps.filter((g, i) => cuts[i]).sort((a, b) => a - b);
          const median = charGaps.length
            ? charGaps[charGaps.length >> 1] : Infinity;
          let at = 0;
          for (let i = 0; i < cuts.length; i++) {
            if (!cuts[i]) continue;
            at++;
            if (gaps[i] < start.ref * 1.3) continue;
            if (charGaps.length > 1 && gaps[i] < median * 1.5) continue;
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

    if (best && best.word !== baseWord && best.score > baseScore + 0.75
        && (!garbled || recognised(best.word))) {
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
