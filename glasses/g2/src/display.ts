import {
  CreateStartUpPageContainer,
  ImageContainerProperty,
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
} from "@evenrealities/even_hub_sdk";
import { diag } from "./diag";
import { TILE_COLS, TILE_H, TILE_ROWS, TILE_W, drawFrame, gray4Tile, pngBytes, tileOf, type FrameInput } from "./frame";

/** What the glasses show. */
export interface Screen {
  /** Drawn area: toolbar with logos, header, terminal grid. */
  frame: FrameInput;
  /** One line of text under it: mic state and the last thing heard or done. */
  strip: string;
  /** Brightness of the strip, 0-4: quiet when idle, full when something is happening. */
  stripLevel?: number;
  /** Text versions, used only if the glasses refuse images. */
  rail: string;
  title: string;
  body: string;
}

export interface GlassesDisplay {
  /** Creates the page. Must resolve before the glasses mic is opened. */
  init(screen: Screen): Promise<boolean>;
  /** Latest desired content; writes are queued and coalesced. */
  set(screen: Screen): void;
  readonly ok: boolean;
  readonly problem: string;
  /** Shows the system exit dialog (root-page double-tap). */
  exit(): Promise<void>;
}

export class NullDisplay implements GlassesDisplay {
  readonly ok = true;
  readonly problem = "";
  async init(): Promise<boolean> {
    return true;
  }
  set(): void {}
  async exit(): Promise<void> {}
}

// Canvas is 576x288. Text containers have one fixed, large proportional font.
type Key = "rail" | "title" | "body" | "strip";
interface Slot { key: Key; id: number; x: number; y: number; w: number; h: number; pad: number; border: number }
const STRIP: Slot = { key: "strip", id: 4, x: 0, y: 252, w: 576, h: 36, pad: 4, border: 0 };
/** Text-only layout (fallback). Inner widths match RAIL_PX / TITLE_PX / BODY_PX in hub.mjs. */
const TEXT_SLOTS: Slot[] = [
  { key: "rail", id: 1, x: 0, y: 0, w: 110, h: 250, pad: 5, border: 1 },
  { key: "title", id: 2, x: 116, y: 0, w: 460, h: 32, pad: 4, border: 0 },
  { key: "body", id: 3, x: 116, y: 32, w: 460, h: 218, pad: 4, border: 0 },
  STRIP,
];
const TILES = TILE_COLS * TILE_ROWS;
const TILE_ID0 = 5;
const tileName = (i: number) => `tile${i}`;

const MIN_GAP_MS = 160;
/** Plain updates repaint a tile at most this often; a switch is never held back. */
const REPAINT_MS = 900;
// Never send empty or whitespace-only text: the firmware rejects it.
const safe = (s: string) => (s && s.trim() ? s : "-");

export class BridgeDisplay implements GlassesDisplay {
  private pending = new Map<Slot, string>();
  private shown = new Map<Slot, string>();
  private stripLevel = 4;
  private shownLevel = 4;
  private running = false;
  private ready = false;
  private lastWrite = 0;
  private lastBuild = 0;
  private building = false;
  private latest: Screen | null = null;
  private firstWrite = true;
  /** Drawn frame; switches to the text layout if the glasses refuse the images. */
  private images = typeof CanvasRenderingContext2D !== "undefined" && "roundRect" in CanvasRenderingContext2D.prototype;
  private tileShown: string[] = [];
  private tileFails = 0;
  private tileBusy = false;
  private tileSent = 0;
  private batches = 0;
  /** When each tile was last painted. */
  private tileAt: number[] = [];
  /** Send a frame's changed tiles together; turned off if the phone app refuses that. */
  private parallel = new URLSearchParams(location.search).get("serial") !== "1";
  /** Title of the view the tiles currently show (to tell a switch from an update). */
  private tileView = "";
  private encoding: "gray4" | "png" = new URLSearchParams(location.search).get("img") === "png" ? "png" : "gray4";
  private get gray4Worked(): boolean {
    return this.encoding === "gray4" && this.tileSent > 0;
  }
  problem = "";
  get ok(): boolean {
    return this.ready;
  }

  constructor(private bridge: EvenAppBridge) {}

  private slots(): Slot[] {
    return this.images ? [STRIP] : TEXT_SLOTS;
  }

  private containers(screen: Screen) {
    const slots = this.slots();
    // Exactly one container takes input: the strip when drawing, the body in text mode.
    const capture = this.images ? "strip" : "body";
    return {
      containerTotalNum: slots.length + (this.images ? TILES : 0),
      imageObject: this.images
        ? Array.from({ length: TILES }, (_, i) =>
            new ImageContainerProperty({
              xPosition: (i % TILE_COLS) * TILE_W,
              yPosition: Math.floor(i / TILE_COLS) * TILE_H,
              width: TILE_W,
              height: TILE_H,
              containerID: TILE_ID0 + i,
              containerName: tileName(i),
            }))
        : [],
      textObject: slots.map(
        (s) =>
          new TextContainerProperty({
            xPosition: s.x,
            yPosition: s.y,
            width: s.w,
            height: s.h,
            borderWidth: s.border,
            borderColor: 5,
            borderRadius: s.border ? 6 : 0,
            paddingLength: s.pad,
            containerID: s.id,
            containerName: s.key,
            isEventCapture: s.key === capture ? 1 : 0,
            content: safe(screen[s.key]),
          }),
      ),
    };
  }

  async init(screen: Screen): Promise<boolean> {
    this.latest = screen;
    const names = ["ok", "rejected as invalid", "too large", "glasses out of memory"];
    let why = "";
    try {
      // One-shot per app session: a second call (page reloaded, QR rescanned) is always rejected.
      const res = await this.bridge.createStartUpPageContainer(new CreateStartUpPageContainer(this.containers(screen)));
      diag("create", { result: res, images: this.images });
      this.ready = res === StartUpPageCreateResult.success;
      if (!this.ready) why = `create: ${names[Number(res)] ?? res}`;
    } catch (e) {
      why = `create: ${e instanceof Error ? e.message : String(e)}`;
      diag("create-threw", why);
    }
    this.lastBuild = Date.now();
    // A page from an earlier load of this app may already exist: take it over instead.
    if (!this.ready) await this.rebuild(why);
    else this.adopt(screen);
    return this.ready;
  }

  private adopt(screen: Screen): void {
    this.ready = true;
    this.problem = "";
    this.shown.clear();
    this.pending.clear();
    for (const s of this.slots()) this.shown.set(s, safe(screen[s.key]));
    this.tileShown = []; // image containers start empty after every (re)build
    this.tileAt = [];
    this.lastWrite = Date.now();
    if (this.latest) this.set(this.latest);
  }

  private async rebuild(why = ""): Promise<void> {
    if (this.building || !this.latest) return;
    this.building = true;
    this.lastBuild = Date.now();
    const screen = this.latest;
    try {
      const ok = await this.bridge.rebuildPageContainer(new RebuildPageContainer(this.containers(screen)));
      diag("rebuild", { ok, why, images: this.images });
      if (ok) this.adopt(screen);
      else this.problem = [why, "rebuild: refused"].filter(Boolean).join("; ");
    } catch (e) {
      this.problem = [why, `rebuild: ${e instanceof Error ? e.message : String(e)}`].filter(Boolean).join("; ");
    } finally {
      this.building = false;
    }
  }

  set(screen: Screen): void {
    this.latest = screen;
    // No page yet (glasses were not connected, or the first attempt was refused): keep trying.
    if (!this.ready) {
      if (this.lastBuild && Date.now() - this.lastBuild > 4000) void this.rebuild();
      return;
    }
    this.stripLevel = screen.stripLevel ?? 4;
    if (this.stripLevel !== this.shownLevel && !this.pending.has(STRIP)) this.pending.set(STRIP, safe(screen.strip));
    for (const s of this.slots()) {
      const text = safe(screen[s.key]);
      if (this.shown.get(s) === text && (s !== STRIP || this.stripLevel === this.shownLevel)) this.pending.delete(s);
      else this.pending.set(s, text); // overwrites an older pending value
    }
    if (!this.running && this.pending.size) void this.pump();
    if (this.images) void this.pumpTiles();
  }

  // Single writer: one BLE text update at a time, never more than ~6/s, and only
  // ever the newest text per container.
  private async pump(): Promise<void> {
    this.running = true;
    try {
      while (this.pending.size) {
        const wait = this.lastWrite + MIN_GAP_MS - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        const next = this.pending.entries().next();
        if (next.done) break;
        const [slot, text] = next.value;
        this.pending.delete(slot); // a newer set() re-adds it at the back
        const level = slot === STRIP ? this.stripLevel : undefined;
        if (this.shown.get(slot) === text && (level === undefined || level === this.shownLevel)) continue;
        let ok = false;
        try {
          ok = await this.bridge.textContainerUpgrade(
            new TextContainerUpgrade({ containerID: slot.id, containerName: slot.key, content: text, ...(level !== undefined ? { textColor: level } : {}) }),
          );
          if (ok && level !== undefined) this.shownLevel = level;
        } catch (e) {
          console.warn("[display] textContainerUpgrade failed", e);
        }
        this.lastWrite = Date.now();
        if (this.firstWrite || !ok) {
          diag("text-update", { ok, slot: slot.key });
          this.firstWrite = false;
        }
        // On failure forget what is shown so the next set() retries.
        if (ok) this.shown.set(slot, text);
        else this.shown.delete(slot);
      }
    } finally {
      this.running = false;
    }
  }

  // Images are the slow path over BLE (~0.15-0.5 s per tile on real glasses). So:
  // - draw from the newest screen every round, send only tiles whose pixels changed;
  // - send all changed tiles of a frame together, so the link pipelines them and a switch
  //   lands as one change instead of a slow wipe (one at a time if the phone app refuses);
  // - a switch goes at once; plain updates repaint a tile at most about once a second, so
  //   background churn never queues in front of what the user asked to see.
  private async pumpTiles(): Promise<void> {
    if (this.tileBusy || !this.ready) return;
    this.tileBusy = true;
    try {
      for (let round = 0; round < 200 && this.images && this.ready && this.latest; round++) {
        const input = this.latest.frame;
        const frame = drawFrame(input);
        const view = input.title;
        const switching = view !== this.tileView;
        const tiles = [0, 1, 2, 3].map((i) => ({ i, ...gray4Tile(frame, i) }));
        const changed = tiles.filter((t) => this.tileShown[t.i] !== t.hash);
        if (!changed.length) {
          this.tileView = view;
          break;
        }
        const now = Date.now();
        const due = switching ? changed : changed.filter((t) => now - (this.tileAt[t.i] ?? 0) >= REPAINT_MS);
        if (!due.length) {
          // Only recently painted tiles changed: wait for their turn, then look again.
          const next = Math.min(...changed.map((t) => (this.tileAt[t.i] ?? 0) + REPAINT_MS)) - now;
          await new Promise((r) => setTimeout(r, Math.max(30, Math.min(REPAINT_MS, next))));
          continue;
        }
        // Header row first on a switch (it says what happened), bottom row first otherwise.
        due.sort((x, y) => (switching ? x.i - y.i : (y.i >> 1) - (x.i >> 1) || x.i - y.i));
        while (this.running) await new Promise((r) => setTimeout(r, 25));
        const t0 = Date.now();
        const results = this.parallel
          ? await Promise.all(due.map((t) => this.sendTile(t.i, frame, t.bytes)))
          : [await this.sendTile(due[0].i, frame, due[0].bytes)];
        const sent = this.parallel ? due : [due[0]];
        this.lastWrite = Date.now();
        let failed = 0;
        sent.forEach((t, k) => {
          if (results[k].ok) {
            this.tileShown[t.i] = t.hash;
            this.tileAt[t.i] = Date.now();
          } else {
            failed++;
            diag("tile-failed", { tile: t.i, detail: results[k].detail, enc: this.encoding, parallel: this.parallel });
          }
        });
        if (this.batches++ < 30) diag("tiles", { n: sent.length, ms: Date.now() - t0, switching, parallel: this.parallel, enc: this.encoding });
        if (failed && this.parallel) {
          this.parallel = false; // this phone app wants one image at a time
          continue;
        }
        if (failed) {
          this.tileFails += failed;
          if (this.tileFails >= 3) {
            // The glasses will not take the images: fall back to the typed layout.
            this.images = false;
            this.ready = false;
            await this.rebuild("images refused");
            return;
          }
          await new Promise((r) => setTimeout(r, 300));
        } else {
          this.tileFails = 0;
          this.tileSent += sent.length;
        }
        if (sent.length === changed.length && changed.length === due.length) this.tileView = view;
      }
    } finally {
      this.tileBusy = false;
    }
  }

  /** Raw packed Gray4 first; if this phone app refuses it, PNG from then on. */
  private async sendTile(i: number, frame: HTMLCanvasElement, raw: Uint8Array): Promise<{ ok: boolean; detail: string; bytes: number }> {
    const attempt = async (data: number[]) => {
      try {
        const res = await this.bridge.updateImageRawData(new ImageRawDataUpdate({ containerID: TILE_ID0 + i, containerName: tileName(i), imageData: data }));
        return { ok: ImageRawDataUpdateResult.isSuccess(res), detail: String(res) };
      } catch (e) {
        return { ok: false, detail: e instanceof Error ? e.message : String(e) };
      }
    };
    if (this.encoding === "gray4") {
      const r = await attempt(Array.from(raw));
      if (r.ok || this.gray4Worked) return { ...r, bytes: raw.length };
      diag("gray4-refused", r.detail);
      this.encoding = "png";
    }
    const png = await pngBytes(tileOf(frame, i).canvas);
    const r = await attempt(png);
    return { ...r, bytes: png.length };
  }

  async exit(): Promise<void> {
    try {
      await this.bridge.shutDownPageContainer(1);
    } catch (e) {
      console.warn("[display] shutDownPageContainer failed", e);
    }
  }
}
