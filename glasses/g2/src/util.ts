export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}

/** Reduce text to what the glasses font can draw (printable ASCII), on one line. */
export function ascii(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x2026) out += "...";
    else if (c === 0x2018 || c === 0x2019) out += "'";
    else if (c === 0x201c || c === 0x201d) out += '"';
    else if (c === 0x2013 || c === 0x2014) out += "-";
    else if (c === 9 || c === 10 || c === 13) out += " ";
    else if (c >= 0x20 && c <= 0x7e) out += ch;
  }
  return out.replace(/ {2,}/g, " ").trim();
}

// Pessimistic estimate of the firmware's proportional font (same numbers as server/text.mjs).
function estWidth(ch: string): number {
  if (" .,:;'!|il".includes(ch)) return 5.5;
  if ("mwMW@%".includes(ch)) return 15;
  if ('fjrt()[]/-"*'.includes(ch)) return 7;
  if (ch >= "A" && ch <= "Z") return 12.5;
  return 10.5;
}
export function width(s: string): number {
  let px = 0;
  for (const ch of s) px += estWidth(ch);
  return px;
}

/** Start of `s` that fits in `maxPx`; ".." marks the cut. */
export function fitHead(s: string, maxPx: number): string {
  if (width(s) <= maxPx) return s;
  let px = width("..");
  let i = 0;
  while (i < s.length && px + estWidth(s[i]) <= maxPx) px += estWidth(s[i++]);
  return s.slice(0, i).trimEnd() + "..";
}

/** End of `s` that fits in `maxPx` (for live speech: the newest words matter). */
export function fitTail(s: string, maxPx: number): string {
  if (width(s) <= maxPx) return s;
  let px = width("..");
  let i = s.length;
  while (i > 0 && px + estWidth(s[i - 1]) <= maxPx) px += estWidth(s[--i]);
  return ".." + s.slice(i).trimStart();
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
