// Turns raw terminal output into something the G2 display can draw: printable ASCII,
// one proportional font, no alignment. Widths are a pessimistic estimate of the firmware font.

const REPLACE = {
  '\u2026': '...', '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"',
  '\u2013': '-', '\u2014': '-', '\u2192': '->', '\u2190': '<-', '\u21d2': '=>', '\u2191': '^', '\u2193': 'v',
  '\u276f': '>', '\u203a': '>', '\u25b6': '>', '\u25b8': '>', '\u23f5': '>', '\u00bb': '>',
  '\u25cf': '*', '\u23fa': '*', '\u2022': '*', '\u25cb': 'o', '\u25e6': 'o', '\u2219': '*', '\u00b7': '*',
  '\u273b': '*', '\u2733': '*', '\u2736': '*', '\u273d': '*', '\u2722': '*',
  '\u2713': '+', '\u2714': '+', '\u2705': '+', '\u2717': 'x', '\u2718': 'x', '\u274c': 'x', '\u00d7': 'x',
  '\u2610': '[ ]', '\u2611': '[x]', '\u2612': '[x]', '\u25fb': '[ ]', '\u25fc': '[x]',
  '\u23bf': '  ', '\u2514': ' ', '\u251c': ' ', '\u2502': ' ', '\u2503': ' ', '\u2551': ' ',
  '\u26a0': '!', '\u2139': 'i', '\u00a0': ' ',
};

/** Raw capture -> clean ASCII lines (decoration-only and blank lines dropped). */
export function cleanLines(raw) {
  const out = [];
  for (const line of String(raw ?? '').split('\n')) {
    let s = '';
    for (const ch of line) {
      const r = REPLACE[ch];
      if (r !== undefined) { s += r; continue; }
      const c = ch.codePointAt(0);
      if (c === 9) s += '  ';
      else if (c >= 0x20 && c <= 0x7e) s += ch;
      else if (c >= 0x2500 && c <= 0x257f) s += c === 0x2500 || c === 0x2501 || c === 0x2550 ? '-' : ' '; // box drawing
      // everything else (emoji, block elements, braille spinners) is dropped
    }
    s = s.replace(/\s+$/, '');
    // "user@host folder %" says nothing on a tiny screen: keep just the prompt sign.
    s = s.replace(/^[\w.-]+@[\w.-]+[ :][^\s]* ?([%$#])( |$)/, '$1 ');
    const indent = Math.min(2, s.length - s.trimStart().length);
    s = ' '.repeat(indent) + s.trim().replace(/ {2,}/g, ' ');
    s = s.replace(/-{6,}/g, '-----').replace(/={6,}/g, '=====').replace(/_{6,}/g, '_____');
    if (!s.trim()) continue;
    if (/^[\s\-=_|+*.>]*$/.test(s) && !/^\s*>\s*$/.test(s)) continue; // rules, borders, empty bullets
    out.push(s);
  }
  return out;
}

export function charWidth(ch) {
  // Calibrated against the simulator's font with a little headroom.
  if (" .,:;'!|il".includes(ch)) return 5.5;
  if ('mwMW@%'.includes(ch)) return 15;
  if ('fjrt()[]/-"*'.includes(ch)) return 7;
  if (ch >= 'A' && ch <= 'Z') return 12.5;
  return 10.5;
}
export function textWidth(s) {
  let px = 0;
  for (const ch of s) px += charWidth(ch);
  return px;
}

/** Cuts one line to fit `maxPx`, ending with `tail` when cut. */
export function fitLine(s, maxPx, tail = '..') {
  if (textWidth(s) <= maxPx) return s;
  const budget = maxPx - textWidth(tail);
  let px = 0;
  let i = 0;
  for (const ch of s) {
    const w = charWidth(ch);
    if (px + w > budget) break;
    px += w;
    i += ch.length;
  }
  return s.slice(0, i).trimEnd() + tail;
}

/** Word-wraps lines to `maxPx`; long tokens (paths, hashes) are split. */
export function wrapLines(lines, maxPx) {
  const out = [];
  for (const line of lines) {
    if (textWidth(line) <= maxPx) { out.push(line); continue; }
    let cur = '';
    let px = 0;
    const flush = () => { if (cur.trim()) out.push(cur.trimEnd()); cur = ''; px = 0; };
    for (const word of line.split(/( +)/)) {
      const w = textWidth(word);
      if (px + w <= maxPx) { cur += word; px += w; continue; }
      if (/^ +$/.test(word)) { flush(); continue; }
      if (w <= maxPx) { flush(); cur = word; px = w; continue; }
      for (const ch of word) {
        const cw = charWidth(ch);
        if (px + cw > maxPx) flush();
        cur += ch;
        px += cw;
      }
    }
    flush();
  }
  return out;
}
