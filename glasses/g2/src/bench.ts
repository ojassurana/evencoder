// Measures what a tile costs on the wire for each encoding. Open /g2/bench.html in a browser.
import { compress } from "lz4js";
import { drawFrame, gray4Tile, pngBytes, tileOf } from "./frame";
import type { Grid } from "./protocol";

const SAMPLE = [
  "> fix the flaky retry test in the payments client",
  "* Reading src/payments/client.ts (212 lines)",
  "* Reading test/payments/client.test.ts (98 lines)",
  "  The retry test depends on real timers, so it races the",
  "  backoff delay. I'll switch it to fake timers.",
  "* Update(test/payments/client.test.ts)",
  "  + jest.useFakeTimers();",
  "  + await jest.advanceTimersByTimeAsync(1500);",
  "  - await sleep(1500);",
  "* Bash(npm test -- payments)",
  "  PASS test/payments/client.test.ts (1.92 s)",
  "  Tests: 14 passed, 14 total",
  "\u2500".repeat(63),
  "> ",
  "\u2500".repeat(63),
  "  >> auto mode on (shift+tab to cycle)",
];
const grid: Grid = { lines: SAMPLE, cols: 63, rows: 16, cx: 2, cy: 13, scrolled: 0 };
const items = [
  { n: 1, name: "glasses", agent: "shell" as const, status: "idle", current: false },
  { n: 2, name: "payments", agent: "claude" as const, status: "working", current: true },
  { n: 3, name: "api", agent: "pi" as const, status: "needs", current: false },
];

async function main() {
  const frame = drawFrame({ items, title: "2  claude  ~/code/payments (main)", status: "working", grid, message: "" });
  document.body.appendChild(frame);
  const rows: string[] = [];
  let tot = { png: 0, g16: 0, g4: 0, g2: 0 };
  for (let i = 0; i < 4; i++) {
    const png = (await pngBytes(tileOf(frame, i).canvas)).length;
    const r = (lv: number) => compress(gray4Tile(frame, i, lv).bytes).length;
    const g16 = r(16), g4 = r(4), g2 = r(2);
    tot = { png: tot.png + png, g16: tot.g16 + g16, g4: tot.g4 + g4, g2: tot.g2 + g2 };
    rows.push(`tile ${i}: png ${png}  gray4+lz4: 16lv ${g16}  4lv ${g4}  2lv ${g2}  (raw ${gray4Tile(frame, i).bytes.length})`);
  }
  rows.push(`TOTAL png ${tot.png} | 16lv ${tot.g16} | 4lv ${tot.g4} | 2lv ${tot.g2}`);
  const t0 = performance.now();
  for (let k = 0; k < 20; k++) { const f = drawFrame({ items, title: "x", status: "idle", grid, message: "" }); for (let i = 0; i < 4; i++) compress(gray4Tile(f, i).bytes); }
  rows.push(`draw+pack+lz4 full frame: ${((performance.now() - t0) / 20).toFixed(1)} ms`);
  const pre = document.createElement("pre");
  pre.id = "out";
  pre.textContent = rows.join("\n");
  document.body.appendChild(pre);
}
void main();
