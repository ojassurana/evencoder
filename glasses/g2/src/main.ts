import { OsEventTypeList, waitForEvenAppBridge, type EvenAppBridge, type EvenHubEvent } from "@evenrealities/even_hub_sdk";
import { BridgeMic, BrowserMic, type Mic } from "./audio";
import { diag, diagConfig } from "./diag";
import { BridgeDisplay, NullDisplay, type GlassesDisplay, type Screen } from "./display";
import { drawFrame } from "./frame";
import { Phone } from "./phone";
import type { Grid, HubMessage, RailItem, ToolResult } from "./protocol";
import { ascii, fitHead, fitTail, width, withTimeout } from "./util";
import { Voice, type VoiceState } from "./voice";

declare const __PACKAGED__: boolean;
declare const __BAKED_TOKEN__: string;
declare const __API_BASE__: string;

const KEY_TOKEN = "evencoder.token";
const TAP_DEFER_MS = 350;
const TAP_DEDUPE_MS = 300;
const BRIDGE_WAIT_MS = 2500;
const STRIP_PX = 540;
/** How long a result stays on the bottom line before it goes back to "Listening". */
const RESULT_MS = 7000;
/** Mic and voice session switch off after this long without speech (the session is billed by the minute). */
const IDLE_OFF_MS = 10 * 60 * 1000;

const $ = (id: string) => document.getElementById(id) as HTMLElement;

class App {
  private display: GlassesDisplay;
  private mic: Mic;
  private voice: Voice;
  private base = __PACKAGED__ ? __API_BASE__ : location.origin;
  private token = "";

  private hub: WebSocket | null = null;
  private hubOpen = false;
  private hubAttempt = 0;
  private hubVoice = true;
  private host = "";
  private pendingTools = new Map<string, (r: ToolResult) => void>();
  private toolSeq = 0;

  private screen: { rail: string; items: RailItem[]; title: string; body: string; head: string; status: string; grid: Grid | null; collapsed?: boolean; position?: string } =
    { rail: "-", items: [], title: "EvenCoder", body: "Connecting to your computer...", head: "EvenCoder", status: "", grid: null };
  private micOn = false;
  private voiceState: VoiceState = "off";
  private voiceDetail = "";
  private speaking = false;
  private line = ""; // last thing heard / done
  private lineIsSpeech = false;
  /** When the last result line appeared; it fades back to "Listening" after a while. */
  private lineAt = 0;
  private thinking = false;
  private lineTimer: ReturnType<typeof setTimeout> | undefined;
  private card = ""; // an answer shown over the terminal
  private cardTimer: ReturnType<typeof setTimeout> | undefined;
  private alert = "";
  private alertTimer: ReturnType<typeof setTimeout> | undefined;
  private lastSpeechAt = Date.now();

  private tapTimer: ReturnType<typeof setTimeout> | undefined;
  private lastEvent = new Map<number, number>();
  private hubEventsLogged = 0;
  private phone: Phone;

  constructor(private bridge: EvenAppBridge | null) {
    this.display = bridge ? new BridgeDisplay(bridge) : new NullDisplay();
    this.mic = bridge ? new BridgeMic(bridge) : new BrowserMic();
    this.voice = new Voice({
      getToken: () => this.fetchVoiceToken(),
      runTool: (name, args, turn) => this.runTool(name, args, turn),
      onState: (state, detail) => {
        this.voiceState = state;
        this.voiceDetail = detail ?? "";
        if (state === "listening") this.hubVoice = true; // the key was added after we connected
        this.draw();
      },
      onHeard: (text) => {
        this.lastSpeechAt = Date.now();
        this.line = ascii(text) ? `"${ascii(text)}"` : "(heard you)";
        this.lineIsSpeech = true;
        this.draw();
      },
      onSpeech: (started) => {
        this.speaking = started;
        if (started) {
          this.lastSpeechAt = Date.now();
          this.setCard(""); // talking again: the last answer has been read
        }
        this.draw();
      },
      onReply: (text, final) => {
        const clean = ascii(text);
        // "..." is the model saying "that was not for me": leave what is on screen.
        if (!clean || /^\.+$/.test(clean)) return;
        if (!final && this.lineIsSpeech && this.speaking) return;
        this.line = clean;
        this.lineIsSpeech = false;
        this.lineAt = Date.now();
        // Answers and questions do not fit the one-line strip: put them on a card.
        if (final && (clean.endsWith("?") || width(clean) > STRIP_PX - 130)) this.setCard(clean);
        this.draw();
      },
      onBusy: (busy) => {
        this.thinking = busy;
        this.draw();
      },
      onAction: (label) => {
        this.line = ascii(label);
        this.lineIsSpeech = false;
        this.lineAt = Date.now();
        this.draw();
      },
    });
    this.mic.onPcm = (bytes) => this.voice.sendAudio(bytes);
    this.phone = new Phone({
      base: this.base,
      send: (m) => { if (this.hub && this.hubOpen) this.hub.send(JSON.stringify(m)); },
      wantMic: () => void this.setMic(true),
    });
  }

  async init(): Promise<void> {
    $("mode").textContent = this.bridge ? "On glasses" : "Browser preview";
    this.token = await this.loadToken();
    diagConfig(this.base, this.token);
    diag("boot", { glasses: !!this.bridge, packaged: __PACKAGED__, ua: navigator.userAgent });

    this.bridge?.onEvenHubEvent((ev) => this.onHubEvent(ev));
    $("mic").addEventListener("click", () => void this.toggleMic());
    $("send").addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("text") as HTMLInputElement;
      const text = input.value.trim();
      if (!text) return;
      if (this.voice.sendText(text)) {
        this.line = `"${ascii(text)}"`;
        input.value = "";
      } else {
        this.line = "turn the mic on first";
      }
      this.draw();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && !this.hubOpen) this.connectHub();
    });

    if (!this.token) {
      this.screen.body = "Not paired.\nOpen EvenCoder from Even Hub\nor use its pairing link.";
      await this.display.init(this.compose());
      this.draw();
      return;
    }

    // The page must exist before the glasses mic can be opened.
    await this.display.init(this.compose());
    if (!this.display.ok) diag("display-problem", this.display.problem);
    this.connectHub();
    // On glasses, start listening straight away. A browser needs a click for mic permission.
    if (this.bridge) await this.setMic(true);
    setInterval(() => this.tick(), 5000);
    this.draw();
  }

  // ---- pairing

  private async loadToken(): Promise<string> {
    const params = new URLSearchParams(location.hash.replace(/^#/, ""));
    let token = params.get("k") ?? "";
    if (token) {
      // Keep the key out of the address bar and history once it is stored.
      try { history.replaceState(null, "", location.pathname + location.search); } catch { location.hash = ""; }
    }
    if (!token && __PACKAGED__) token = __BAKED_TOKEN__;
    if (!token) {
      try { token = localStorage.getItem(KEY_TOKEN) ?? ""; } catch { /* storage blocked */ }
    }
    if (!token && this.bridge) {
      token = await withTimeout(this.bridge.getLocalStorage(KEY_TOKEN).then((v) => String(v ?? "")), 2000, "");
    }
    if (token) {
      try { localStorage.setItem(KEY_TOKEN, token); } catch { /* storage blocked */ }
      void this.bridge?.setLocalStorage(KEY_TOKEN, token).catch(() => {});
    }
    return token;
  }

  // ---- link to the computer

  private connectHub(): void {
    if (this.hub) return;
    const url = this.base.replace(/^http/, "ws") + "/api/ws";
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, ["evencoder", this.token]);
    } catch (e) {
      diag("hub-socket-threw", String(e));
      return this.retryHub();
    }
    this.hub = ws;
    ws.onopen = () => {
      this.hubOpen = true;
      this.hubAttempt = 0;
      diag("hub-open");
      this.draw();
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      let msg: HubMessage;
      try { msg = JSON.parse(ev.data) as HubMessage; } catch { return; }
      this.onHubMessage(msg);
    };
    ws.onclose = (ev) => {
      if (this.hub !== ws) return;
      diag("hub-close", { code: ev.code });
      this.hub = null;
      this.hubOpen = false;
      for (const resolve of this.pendingTools.values()) resolve({ output: "The computer went offline before answering.", label: "computer offline" });
      this.pendingTools.clear();
      this.draw();
      this.retryHub();
    };
    ws.onerror = () => {};
  }

  private retryHub(): void {
    this.hubAttempt++;
    setTimeout(() => this.connectHub(), Math.min(10000, 500 * 2 ** Math.min(this.hubAttempt, 5)));
  }

  private onHubMessage(msg: HubMessage): void {
    switch (msg.type) {
      case "hello":
        this.host = msg.host;
        this.hubVoice = msg.voice;
        break;
      case "screen":
        this.screen = { rail: msg.rail, items: msg.items ?? [], title: msg.title, body: msg.body, head: msg.head ?? msg.title, status: msg.status ?? "", grid: msg.grid ?? null, collapsed: !!msg.collapsed, position: msg.position ?? "" };
        break;
      case "voice_config":
        this.voice.setConfig(msg);
        return;
      case "tool_result": {
        const resolve = this.pendingTools.get(msg.id);
        this.pendingTools.delete(msg.id);
        resolve?.({ output: msg.output, label: msg.label });
        return;
      }
      case "artifacts":
        this.phone.update(msg.items);
        return;
      case "devices":
        this.phone.setDevices(msg.items);
        return;
      case "note_added":
        this.phone.noteAdded(msg.n, msg.error);
        return;
      case "note_text":
        this.phone.noteText(msg.n, msg.text);
        return;
      case "pair_result":
        this.phone.pairResult(msg.ok, msg.error, msg.name);
        if (msg.ok) this.phone.tab("devices");
        return;
      case "artifact_new":
        // Something to look at: say so on the glasses, and have it open on the phone.
        this.phone.arrived(msg.n);
        this.setCard(`Look at your phone: ${ascii(msg.title)}`);
        this.alert = ascii(`on phone: ${msg.title}`);
        clearTimeout(this.alertTimer);
        this.alertTimer = setTimeout(() => { this.alert = ""; this.draw(); }, 9000);
        break;
      case "agent_event":
        // An agent finished or asked something, or a long command ended: have the model read it
        // and say what happened. With the mic off, a plain alert has to do.
        if (this.micOn && this.voiceState === "listening") this.voice.inject(msg.text);
        else {
          this.alert = ascii(`terminal ${msg.terminal} has news - tap to ask`);
          clearTimeout(this.alertTimer);
          this.alertTimer = setTimeout(() => { this.alert = ""; this.draw(); }, 10000);
        }
        break;
      case "alert":
        this.alert = ascii(msg.text);
        clearTimeout(this.alertTimer);
        this.alertTimer = setTimeout(() => { this.alert = ""; this.draw(); }, 8000);
        break;
      default:
        return;
    }
    this.draw();
  }

  private runTool(name: string, args: unknown, turn = 0): Promise<ToolResult> {
    if (name === "mic_off") {
      // Let the model's result go out first; the session closes with the mic.
      setTimeout(() => { this.line = "mic off by voice"; void this.setMic(false); }, 400);
      return Promise.resolve({ output: "Microphone is off until the user taps the glasses.", label: "mic off - tap to talk" });
    }
    return new Promise((resolve) => {
      if (!this.hub || !this.hubOpen) return resolve({ output: "The computer is offline right now.", label: "computer offline" });
      const id = `t${++this.toolSeq}`;
      const timer = setTimeout(() => {
        this.pendingTools.delete(id);
        resolve({ output: "The computer did not answer in time.", label: "computer timed out" });
      }, 20000);
      this.pendingTools.set(id, (r) => { clearTimeout(timer); resolve(r); });
      this.hub.send(JSON.stringify({ type: "tool", id, name, args, turn }));
    });
  }

  private async fetchVoiceToken(): Promise<{ token: string; url: string; model: string }> {
    const r = await fetch(`${this.base}/api/voice-token`, { method: "POST", headers: { authorization: `Bearer ${this.token}` } });
    const j = (await r.json().catch(() => ({}))) as { token?: string; url?: string; model?: string; error?: string };
    if (!r.ok || !j.token) throw new Error(j.error || `token request failed (${r.status})`);
    return { token: j.token, url: j.url || "wss://api.x.ai/v1/realtime", model: j.model || "grok-voice-3.0" };
  }

  // ---- mic

  private async setMic(on: boolean): Promise<void> {
    if (on === this.micOn) return;
    this.micOn = on;
    diag("mic", { on });
    if (on) {
      this.lastSpeechAt = Date.now();
      this.voice.start();
      const ok = await this.mic.start();
      // In a browser without a microphone the session stays open for typed instructions.
      if (!ok && this.mic.mustStart) this.line = "no microphone here - type instead";
    } else {
      this.speaking = false;
      this.voice.stop();
      await this.mic.stop();
    }
    this.draw();
  }

  private setCard(text: string): void {
    clearTimeout(this.cardTimer);
    this.card = text;
    // Long enough to read: about a quarter of a second per word on top of a base.
    if (text) this.cardTimer = setTimeout(() => { this.card = ""; this.draw(); }, 7000 + text.split(" ").length * 280);
  }

  private toggleMic(): Promise<void> {
    return this.setMic(!this.micOn);
  }

  private tick(): void {
    if (this.hub && this.hubOpen) this.hub.send(JSON.stringify({ type: "ping", t: Date.now() }));
    if (this.micOn && Date.now() - this.lastSpeechAt > IDLE_OFF_MS) {
      this.line = "mic went to sleep";
      void this.setMic(false);
    }
  }

  // ---- input

  private onHubEvent(ev: EvenHubEvent): void {
    const audio = ev.audioEvent;
    if (audio) {
      const pcm: unknown = audio.audioPcm;
      if (pcm instanceof Uint8Array) (this.mic as BridgeMic).feed(pcm);
      else if (Array.isArray(pcm)) (this.mic as BridgeMic).feed(Uint8Array.from(pcm as number[]));
      return; // audio frames never count as input
    }
    // Hardware reports taps as textEvent, the simulator as sysEvent.
    const env = ev.textEvent ?? ev.sysEvent ?? ev.listEvent;
    if (this.hubEventsLogged < 30) { this.hubEventsLogged += 1; diag("hub-event", ev); }
    if (!env) return;
    let type = env.eventType as number | undefined | null;
    if (type === undefined || type === null) {
      // CLICK_EVENT is 0 and gets normalised away. Only an envelope with nothing else in it is a click.
      const sys = ev.sysEvent;
      if (sys && env === sys && (sys.imuData != null || sys.systemExitReasonCode != null)) return;
      type = OsEventTypeList.CLICK_EVENT;
    }
    switch (type) {
      case OsEventTypeList.CLICK_EVENT:
        if (this.fresh(type)) {
          // Hold it briefly: hardware may send CLICK before DOUBLE_CLICK.
          clearTimeout(this.tapTimer);
          this.tapTimer = setTimeout(() => void this.toggleMic(), TAP_DEFER_MS);
        }
        break;
      case OsEventTypeList.DOUBLE_CLICK_EVENT:
        clearTimeout(this.tapTimer);
        if (this.fresh(type)) void this.display.exit();
        break;
      case OsEventTypeList.SYSTEM_EXIT_EVENT:
      case OsEventTypeList.ABNORMAL_EXIT_EVENT:
        void this.setMic(false);
        break;
      default:
        // FOREGROUND_ENTER/EXIT are the OS menu overlay, not backgrounding. Long press belongs to the OS.
        break;
    }
  }

  /** Events arrive duplicated 50-100 ms apart. */
  private fresh(type: number): boolean {
    const now = Date.now();
    const last = this.lastEvent.get(type) ?? 0;
    this.lastEvent.set(type, now);
    return now - last >= TAP_DEDUPE_MS;
  }

  // ---- drawing

  /** The bottom line: what the glasses are doing right now, bright only when it matters. */
  private strip(): { text: string; level: number } {
    if (!this.token) return { text: "Not paired - scan the QR from the computer", level: 4 };
    if (!this.hubOpen) return { text: "Reconnecting to EvenCoder...", level: 4 };
    if (!this.hubVoice) return { text: "Voice is not set up on the server", level: 4 };
    const alert = this.alert ? `! ${this.alert}` : "";
    if (!this.micOn) return { text: fitHead(alert ? `Mic off  |  ${alert}` : "Mic off - tap to talk", STRIP_PX), level: alert ? 3 : 1 };
    if (this.voiceState !== "listening") return { text: fitHead(`Connecting voice...${this.voiceDetail ? ` (${ascii(this.voiceDetail)})` : ""}`, STRIP_PX), level: 2 };
    const room = STRIP_PX - 40;
    if (this.speaking) {
      // The newest words matter while talking.
      return { text: `> ${fitTail(this.lineIsSpeech ? this.line.replace(/^"|"$/g, "") : "...", room)}`, level: 4 };
    }
    if (this.thinking && this.lineIsSpeech) return { text: `> ${fitHead(this.line.replace(/^"|"$/g, ""), room - 50)}  ...`, level: 4 };
    if (alert) return { text: fitHead(alert, STRIP_PX), level: 4 };
    if (this.line && !this.lineIsSpeech && Date.now() - this.lineAt < RESULT_MS) return { text: `+ ${fitHead(this.line, room)}`, level: 3 };
    return { text: "Listening", level: 1 };
  }

  private compose(): Screen {
    const s = this.screen;
    const strip = this.strip();
    // The result line fades back to "Listening" on its own.
    clearTimeout(this.lineTimer);
    if (this.line && !this.lineIsSpeech && Date.now() - this.lineAt < RESULT_MS) {
      this.lineTimer = setTimeout(() => this.draw(), RESULT_MS - (Date.now() - this.lineAt) + 20);
    }
    // With the computer offline the last terminal picture would be stale: say so instead.
    const live = this.hubOpen && !!this.token;
    return {
      frame: {
        items: live ? s.items : [],
        title: live ? s.head : "EvenCoder",
        status: live ? s.status : "",
        grid: live ? s.grid : null,
        collapsed: live && s.collapsed,
        position: s.position,
        message: !this.token ? s.body : live ? s.body : "Connecting to EvenCoder...\nCheck the phone has internet.",
        card: live ? this.card : "",
      },
      strip: strip.text,
      stripLevel: strip.level,
      rail: s.rail,
      title: s.title,
      body: s.body,
    };
  }

  private draw(): void {
    const s = this.compose();
    this.display.set(s);
    drawFrame(s.frame, $("g-frame") as HTMLCanvasElement);
    $("g-strip").textContent = s.strip;
    const mic = $("mic") as HTMLButtonElement;
    mic.textContent = this.micOn ? "Mic on" : "Mic off";
    mic.setAttribute("aria-label", this.micOn ? "Turn the microphone off" : "Turn the microphone on");
    mic.dataset.on = String(this.micOn);
    mic.disabled = !this.token;
    $("headline").textContent = !this.token
      ? "Not paired"
      : !this.hubOpen
        ? "Computer offline"
        : this.host || "Connected";
    $("sub").textContent = !this.token
      ? "Open EvenCoder from Even Hub, or use its pairing link."
      : this.hubOpen
        ? `Connected to ${this.host || "your computer"}. Tap the glasses to switch the mic on or off.`
        : "Reconnecting to EvenCoder...";
    document.body.dataset.state = !this.hubOpen ? "offline" : this.micOn ? "on" : "off";
    if (!this.display.ok && this.display.problem) $("note").textContent = `Glasses display: ${this.display.problem}`;
    else $("note").textContent = "";
  }
}

/** The SDK talks to the Even app through this handler; without it there is no host. */
function hostPresent(): boolean {
  const f = (window as unknown as { flutter_inappwebview?: { callHandler?: unknown } }).flutter_inappwebview;
  return !!f && typeof f.callHandler === "function";
}

/**
 * Resolves the bridge inside the Even app, or null in a plain browser.
 * waitForEvenAppBridge() alone is not enough: it also resolves with no host
 * attached, and every call on that bridge then fails.
 */
async function detectBridge(): Promise<EvenAppBridge | null> {
  const deadline = Date.now() + BRIDGE_WAIT_MS;
  while (!hostPresent() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  if (!hostPresent()) {
    // A slow host may attach its handler late: if it shows up, start over in glasses mode.
    const late = setInterval(() => {
      if (hostPresent()) { clearInterval(late); location.reload(); }
    }, 500);
    setTimeout(() => clearInterval(late), 60000);
    return null;
  }
  try {
    return await withTimeout<EvenAppBridge | null>(waitForEvenAppBridge(), 8000, null);
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  if (document.readyState === "loading") {
    await new Promise<void>((r) => document.addEventListener("DOMContentLoaded", () => r(), { once: true }));
  }
  // Capture the key before anything else can navigate.
  const bridge = await detectBridge();
  const app = new App(bridge);
  await app.init();
}

main().catch((e) => {
  console.error("[evencoder] failed to start", e);
  $("headline").textContent = "Failed to start";
  $("sub").textContent = String((e as Error)?.message ?? e);
});
