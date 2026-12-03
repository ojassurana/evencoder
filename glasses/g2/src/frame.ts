import type { Grid, RailItem } from "./protocol";

// Everything above the status strip is drawn, not typed: the glasses' own text font is one
// fixed large size, so a real terminal (small monospace, one terminal line per row) has to be
// an image. The frame is sent as a 2x2 grid of image tiles (image containers max out at 288x144).
//
// Speed comes from bytes over Bluetooth: tiles go out as raw packed 4-bit pixels (the display's
// own format, LZ4-compressed by the SDK, nothing to decode on the glasses). To make that compress,
// characters sit on a whole-pixel grid and are stamped from a glyph cache, so every "e" is the
// same bytes; and the tile edge falls between two text rows, so a changed line touches one tile row.
export const FRAME_W = 576;
export const FRAME_H = 252;
export const TILE_W = 288;
export const TILE_H = 126;
export const TILE_COLS = 2;
export const TILE_ROWS = 2;

const RAIL_W = 108;
const ROW_H = 31;
/** Left edge of the terminal: after the toolbar, or near the edge when it is collapsed (even, so cells start on a byte boundary). */
const TERM_X_RAIL = 118;
const TERM_X_FULL = 4;
let TERM_X = TERM_X_RAIL;
const HEADER_H = 21;
const TERM_Y = 28; // + 7 rows of 14px = 126 = the tile edge
const CELL_W = 7;
const CELL_H = 14;

const FG = "#ffffff";
const SOFT = "#cfcfcf";
const DIM = "#8a8a8a";
const FAINT = "#444444";
const SANS = '-apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif';
const MONO = 'Menlo, "SF Mono", Monaco, "DejaVu Sans Mono", Consolas, monospace';

export interface FrameInput {
  items: RailItem[];
  title: string;
  status: string;
  grid: Grid | null;
  /** Shown in the terminal area when there is no grid (not paired, offline...). */
  message: string;
  /** An answer from the voice model, shown as a card over the terminal. */
  card?: string;
  /** What the user asked, shown faintly above the answer on the card. */
  cardAsk?: string;
  /** Toolbar collapsed: the terminal takes the full width. */
  collapsed?: boolean;
  /** Collapsed: "2/5" style position shown in the header instead of the toolbar. */
  position?: string;
}

/** Claude: an uneven hand-drawn starburst. */
function drawClaude(c: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  const rays = [1, 0.78, 0.96, 0.7, 1, 0.82, 0.94, 0.72, 1, 0.8, 0.92, 0.74];
  c.lineWidth = 2.3;
  c.lineCap = "round";
  c.beginPath();
  rays.forEach((len, i) => {
    const a = (i / rays.length) * Math.PI * 2 - Math.PI / 2 + (i % 2 ? 0.07 : -0.05);
    c.moveTo(cx + Math.cos(a) * r * 0.16, cy + Math.sin(a) * r * 0.16);
    c.lineTo(cx + Math.cos(a) * r * len, cy + Math.sin(a) * r * len);
  });
  c.stroke();
}

/** Pi: the letter, drawn as strokes so it does not depend on a font having the glyph. */
function drawPi(c: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  c.lineWidth = 2.8;
  c.lineCap = "round";
  c.lineJoin = "round";
  c.beginPath();
  c.moveTo(cx - r, cy - r * 0.45);
  c.quadraticCurveTo(cx - r * 0.85, cy - r * 0.72, cx - r * 0.5, cy - r * 0.72);
  c.lineTo(cx + r, cy - r * 0.72);
  c.moveTo(cx - r * 0.3, cy - r * 0.72);
  c.quadraticCurveTo(cx - r * 0.3, cy + r * 0.5, cx - r * 0.68, cy + r * 0.85);
  c.moveTo(cx + r * 0.42, cy - r * 0.72);
  c.quadraticCurveTo(cx + r * 0.3, cy + r * 0.8, cx + r * 0.85, cy + r * 0.78);
  c.stroke();
}

/** Plain shell: a prompt chevron and cursor. */
function drawShell(c: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  c.lineWidth = 2.3;
  c.lineCap = "round";
  c.lineJoin = "round";
  c.beginPath();
  c.moveTo(cx - r * 0.85, cy - r * 0.55);
  c.lineTo(cx - r * 0.15, cy);
  c.lineTo(cx - r * 0.85, cy + r * 0.55);
  c.moveTo(cx + r * 0.1, cy + r * 0.7);
  c.lineTo(cx + r * 0.9, cy + r * 0.7);
  c.stroke();
}

function drawBadge(c: CanvasRenderingContext2D, status: string, x: number, cy: number): void {
  c.lineWidth = 2;
  c.lineCap = "round";
  c.lineJoin = "round";
  if (status === "needs") {
    c.beginPath();
    c.arc(x, cy, 7, 0, Math.PI * 2);
    c.fill();
    c.save();
    c.strokeStyle = "#000";
    c.fillStyle = "#000";
    c.lineWidth = 2.2;
    c.beginPath();
    c.moveTo(x, cy - 4);
    c.lineTo(x, cy + 0.5);
    c.stroke();
    c.beginPath();
    c.arc(x, cy + 4, 1.2, 0, Math.PI * 2);
    c.fill();
    c.restore();
  } else if (status === "done") {
    c.beginPath();
    c.moveTo(x - 6, cy);
    c.lineTo(x - 2, cy + 4);
    c.lineTo(x + 6, cy - 5);
    c.stroke();
  } else if (status === "working") {
    for (const dx of [-5, 0, 5]) {
      c.beginPath();
      c.arc(x + dx, cy, 1.5, 0, Math.PI * 2);
      c.fill();
    }
  }
}

function clip(c: CanvasRenderingContext2D, text: string, maxPx: number): string {
  if (c.measureText(text).width <= maxPx) return text;
  let s = text;
  while (s.length > 1 && c.measureText(s + ".").width > maxPx) s = s.slice(0, -1);
  return s + ".";
}

function drawRail(c: CanvasRenderingContext2D, items: RailItem[]): void {
  items.slice(0, Math.floor(FRAME_H / ROW_H)).forEach((it, i) => {
    const y = i * ROW_H;
    const cy = y + ROW_H / 2;
    c.strokeStyle = FG;
    c.fillStyle = FG;
    if (it.current) {
      c.lineWidth = 2;
      c.beginPath();
      c.roundRect(1.5, y + 1.5, RAIL_W - 3, ROW_H - 3, 6);
      c.stroke();
    }
    if (it.n === 0) {
      // "+2 hidden": minimised terminals, quiet unless one of them needs the user.
      c.fillStyle = DIM;
      c.font = `400 13px ${SANS}`;
      c.textBaseline = "middle";
      c.textAlign = "left";
      c.fillText(it.name, 8, cy + 1);
      c.fillStyle = FG;
      if (it.status) drawBadge(c, it.status, RAIL_W - 12, cy);
      return;
    }
    const logo = it.agent === "claude" ? drawClaude : it.agent === "pi" ? drawPi : drawShell;
    if (it.agent === "shell" && !it.current) c.strokeStyle = DIM;
    logo(c, 15, cy, 8.5);
    c.strokeStyle = FG;

    const badge = it.status === "needs" || it.status === "done" || it.status === "working";
    c.textBaseline = "middle";
    c.textAlign = "left";
    c.font = `700 16px ${SANS}`;
    const num = String(it.n);
    c.fillText(num, 29, cy + 1);
    const nx = 29 + c.measureText(num).width + 4;
    c.font = `${it.current ? 600 : 400} 15px ${SANS}`;
    if (!it.current) c.fillStyle = SOFT;
    c.fillText(clip(c, it.name, RAIL_W - nx - (badge ? 20 : 5)), nx, cy + 1);
    c.fillStyle = FG;
    drawBadge(c, it.status, RAIL_W - 12, cy);
  });
  if (!items.length) {
    c.fillStyle = DIM;
    c.font = `400 13px ${SANS}`;
    c.textBaseline = "middle";
    c.fillText("no terminals", 8, 16);
  }
}

function drawHeader(c: CanvasRenderingContext2D, title: string, status: string): void {
  c.textBaseline = "middle";
  c.font = `700 12px ${SANS}`;
  let right = FRAME_W - 2;
  if (status) {
    const label = status === "needs" ? "NEEDS YOU" : status;
    const w = c.measureText(label).width;
    if (status === "needs") {
      // inverted badge: the one thing that must not be missed
      c.fillStyle = FG;
      c.beginPath();
      c.roundRect(right - w - 10, 1, w + 10, HEADER_H - 3, 4);
      c.fill();
      c.fillStyle = "#000";
      c.fillText(label, right - w - 5, HEADER_H / 2);
      right -= w + 16;
    } else {
      c.fillStyle = status === "working" ? FG : DIM;
      c.fillText(label, right - w, HEADER_H / 2);
      right -= w + 8;
    }
  }
  c.fillStyle = FG;
  c.font = `600 13px ${SANS}`;
  c.fillText(clip(c, title, right - TERM_X), TERM_X, HEADER_H / 2);
  c.fillStyle = FAINT;
  c.fillRect(TERM_X, HEADER_H, FRAME_W - TERM_X, 1);
}

// Glyphs are drawn once into a cache and stamped, so the same character is always the same pixels.
const glyphs = new Map<string, HTMLCanvasElement>();
let glyphFont = "";
function glyph(ch: string, size: number): HTMLCanvasElement {
  const font = `${size}px ${MONO}`;
  if (font !== glyphFont) { glyphs.clear(); glyphFont = font; }
  let g = glyphs.get(ch);
  if (!g) {
    g = document.createElement("canvas");
    g.width = CELL_W * 2; // room for wide glyphs to overhang
    g.height = CELL_H;
    const c = g.getContext("2d")!;
    c.font = font;
    c.textBaseline = "middle";
    c.textAlign = "center";
    c.fillStyle = FG;
    c.fillText(ch, CELL_W / 2, CELL_H / 2 + 0.5, CELL_W * 1.6);
    if (glyphs.size > 600) glyphs.clear();
    glyphs.set(ch, g);
  }
  return g;
}

/** Terminal cells on a fixed whole-pixel grid: one terminal line is one row, nothing wraps. */
function drawGrid(c: CanvasRenderingContext2D, grid: Grid): void {
  const cw = Math.max(5, Math.min(CELL_W, Math.floor((FRAME_W - TERM_X) / grid.cols)));
  const ch = Math.max(9, Math.min(CELL_H, Math.floor((FRAME_H - TERM_Y) / grid.rows)));
  const size = Math.max(8, Math.min(Math.floor(ch * 0.86), Math.floor(cw / 0.602)));
  for (let r = 0; r < grid.rows && r < grid.lines.length; r++) {
    const y = TERM_Y + r * ch;
    let col = 0;
    for (const g of grid.lines[r]) {
      if (col >= grid.cols) break;
      const code = g.codePointAt(0) ?? 32;
      const x = TERM_X + col * cw;
      if (code === 32) { /* nothing */ }
      else if (code === 0x2500 || code === 0x2501 || code === 0x2550) {
        // Horizontal rules: drawn as rules so they join up and stay quiet.
        c.fillStyle = DIM;
        c.fillRect(x, y + (ch >> 1), cw, 1);
      } else if (code === 0x2502 || code === 0x2503 || code === 0x2551) {
        c.fillStyle = DIM;
        c.fillRect(x + (cw >> 1), y, 1, ch);
      } else {
        c.drawImage(glyph(g, size), x - (CELL_W - cw) / 2, y);
      }
      col += 1;
    }
  }
  c.fillStyle = FG;
  if (grid.cx >= 0 && grid.cy >= 0 && grid.cy < grid.rows && grid.cx < grid.cols) {
    // Cursor: an underline bar (a full block would hide the character under it).
    c.fillRect(TERM_X + grid.cx * cw, TERM_Y + grid.cy * ch + ch - 2, Math.max(4, cw - 1), 2);
  }
  if (grid.scrolled > 0) {
    const label = `scrolled up ${grid.scrolled}`;
    c.font = `700 11px ${SANS}`;
    c.textAlign = "right";
    c.textBaseline = "middle";
    const w = c.measureText(label).width;
    c.fillStyle = "#000";
    c.fillRect(FRAME_W - w - 8, FRAME_H - 15, w + 8, 15);
    c.fillStyle = FG;
    c.fillText(label, FRAME_W - 3, FRAME_H - 7);
  }
  c.textAlign = "left";
}

/** A spoken answer has nowhere to be heard, so it is shown: a card at the top of the terminal,
 *  clear of the bottom where agents and shells take input. */
function drawCard(c: CanvasRenderingContext2D, text: string, ask = ""): void {
  const x = TERM_X + 4;
  const w = FRAME_W - x - 3;
  const pad = 9;
  const lineH = 19;
  const askH = ask ? 20 : 0;
  c.textAlign = "left";
  c.textBaseline = "middle";
  c.font = `400 13px ${SANS}`;
  const askLine = ask ? clip(c, `You: ${ask}`, w - 2 * pad) : "";
  c.font = `600 15px ${SANS}`;
  const lines: string[] = [];
  let cur = "";
  for (const word of text.split(/\s+/)) {
    const next = cur ? `${cur} ${word}` : word;
    if (c.measureText(next).width <= w - 2 * pad) cur = next;
    else {
      if (cur) lines.push(cur);
      cur = word;
    }
  }
  if (cur) lines.push(cur);
  const max = ask ? 7 : 8;
  if (lines.length > max) {
    lines.length = max;
    lines[max - 1] = clip(c, lines[max - 1] + " ...", w - 2 * pad);
  }
  const h = askH + lines.length * lineH + 2 * pad;
  const y = TERM_Y + 2;
  c.fillStyle = "#000";
  c.fillRect(x - 4, y - 5, w + 8, h + 8); // quiet zone so the terminal behind does not touch it
  c.strokeStyle = FG;
  c.lineWidth = 2;
  c.beginPath();
  c.roundRect(x, y, w, h, 8);
  c.stroke();
  if (ask) {
    // The question it answers, quiet, with a rule under it.
    c.fillStyle = DIM;
    c.font = `400 13px ${SANS}`;
    c.fillText(askLine, x + pad, y + pad + 8);
    c.fillStyle = FAINT;
    c.fillRect(x + pad, y + pad + askH - 3, w - 2 * pad, 1);
  }
  c.fillStyle = FG;
  c.font = `600 15px ${SANS}`;
  lines.forEach((line, i) => c.fillText(line, x + pad, y + pad + askH + i * lineH + lineH / 2));
}

export function drawFrame(input: FrameInput, canvas?: HTMLCanvasElement): HTMLCanvasElement {
  const cv = canvas ?? document.createElement("canvas");
  if (cv.width !== FRAME_W) cv.width = FRAME_W;
  if (cv.height !== FRAME_H) cv.height = FRAME_H;
  const c = cv.getContext("2d", { willReadFrequently: true })!;
  c.fillStyle = "#000";
  c.fillRect(0, 0, FRAME_W, FRAME_H);
  TERM_X = input.collapsed ? TERM_X_FULL : TERM_X_RAIL;
  if (!input.collapsed) {
    drawRail(c, input.items);
    c.fillStyle = FAINT;
    c.fillRect(RAIL_W + 3, 0, 1, FRAME_H);
  }
  drawHeader(c, input.collapsed && input.position ? `${input.position}  ${input.title}` : input.title, input.status);
  if (input.grid) drawGrid(c, input.grid);
  else {
    c.fillStyle = SOFT;
    c.font = `400 15px ${SANS}`;
    c.textBaseline = "top";
    input.message.split("\n").forEach((line, i) => c.fillText(line, TERM_X + 4, TERM_Y + 10 + i * 21));
  }
  if (input.card) drawCard(c, input.card, input.cardAsk);
  return cv;
}

/** Order of nibbles in a packed Gray4 byte: true = first pixel in the high nibble. */
export let HIGH_NIBBLE_FIRST = true;
export function setNibbleOrder(highFirst: boolean): void {
  HIGH_NIBBLE_FIRST = highFirst;
}

/**
 * Tile `i` (row-major) as packed Gray4: 2 pixels per byte, row by row. Levels are rounded to
 * `levels` steps (fewer steps = longer runs = smaller after LZ4). Also returns a hash.
 */
export function gray4Tile(frame: HTMLCanvasElement, i: number, levels = 16): { bytes: Uint8Array; hash: string } {
  const x0 = (i % TILE_COLS) * TILE_W;
  const y0 = Math.floor(i / TILE_COLS) * TILE_H;
  const c = frame.getContext("2d", { willReadFrequently: true })!;
  const px = c.getImageData(x0, y0, TILE_W, TILE_H).data;
  const out = new Uint8Array((TILE_W * TILE_H) >> 1);
  const step = 15 / (levels - 1);
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.round(Math.round((v / 255) * (levels - 1)) * step);
  let h = 2166136261;
  for (let p = 0, o = 0; p < px.length; p += 8, o++) {
    // Green channel: the frame is white/grey on black, any channel works.
    const a = lut[px[p + 1]];
    const b = lut[px[p + 5]];
    const byte = HIGH_NIBBLE_FIRST ? (a << 4) | b : (b << 4) | a;
    out[o] = byte;
    h ^= byte;
    h = Math.imul(h, 16777619);
  }
  return { bytes: out, hash: (h >>> 0).toString(36) };
}

/** Cuts tile `i` (row-major) out of the frame, with a cheap hash of its pixels. */
/** Cuts tile `i` (row-major) out of the frame, with a cheap hash of its pixels. */
export function tileOf(frame: HTMLCanvasElement, i: number): { canvas: HTMLCanvasElement; hash: string } {
  const x = (i % TILE_COLS) * TILE_W;
  const y = Math.floor(i / TILE_COLS) * TILE_H;
  const cv = document.createElement("canvas");
  cv.width = TILE_W;
  cv.height = TILE_H;
  const c = cv.getContext("2d", { willReadFrequently: true })!;
  c.drawImage(frame, x, y, TILE_W, TILE_H, 0, 0, TILE_W, TILE_H);
  const data = c.getImageData(0, 0, TILE_W, TILE_H).data;
  let h = 2166136261;
  for (let p = 0; p < data.length; p += 4) {
    h ^= data[p] >> 4; // the glasses only show 16 levels
    h = Math.imul(h, 16777619);
  }
  return { canvas: cv, hash: (h >>> 0).toString(36) };
}

export async function pngBytes(canvas: HTMLCanvasElement): Promise<number[]> {
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
  if (!blob) throw new Error("canvas.toBlob failed");
  return Array.from(new Uint8Array(await blob.arrayBuffer()));
}
