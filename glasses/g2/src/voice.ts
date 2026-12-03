import { diag } from "./diag";
import { SAMPLE_RATE, type ToolResult } from "./protocol";
import { toBase64 } from "./util";

export type VoiceState = "off" | "connecting" | "listening";

export interface VoiceConfig {
  model: string;
  instructions: string;
  tools: unknown[];
  keyterms?: string[];
  reasoning?: string;
}

export interface VoiceHost {
  /** Short-lived xAI client secret, minted by the hub. */
  getToken(): Promise<{ token: string; url: string; model: string }>;
  /** `turn` counts what the user has said: a yes must come in a later turn than the question. */
  runTool(name: string, args: unknown, turn: number): Promise<ToolResult>;
  onState(state: VoiceState, detail?: string): void;
  /** What the user is saying (cumulative for the current turn). */
  onHeard(text: string, final: boolean): void;
  onSpeech(started: boolean): void;
  /** The model's short text reply for the current response. */
  onReply(text: string, final: boolean): void;
  /** A tool ran: `label` is what to show. */
  onAction(label: string): void;
  /** The model is working on a response (between the user stopping and the answer). */
  onBusy(busy: boolean): void;
}

/** Tools an automatic update may still use: showing and reading, never acting. */
const UPDATE_OK = new Set(["show_on_phone", "check_status", "find_in_terminals", "list_artifacts", "read_comments", "web_search"]);

const CHUNK_BYTES = (SAMPLE_RATE * 2) / 10; // 100 ms

/**
 * Each mute, idle sleep or dropped connection starts a fresh xAI session that remembers nothing.
 * We keep a short log of the conversation and hand the next session a recap of it.
 */
const HISTORY_KEY = "evencoder.voice.history";
/** Older entries are dropped: a stale request should not steer a new session. */
const HISTORY_MAX_AGE_MS = 30 * 60 * 1000;
const HISTORY_MAX_ENTRIES = 16;
const RECAP_MAX_CHARS = 1800;
const ENTRY_MAX_CHARS = 220;

type HistoryEntry = { at: number; who: "user" | "assistant" | "tool" | "update"; text: string };

const clip = (text: string, max: number) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
};

/**
 * Grok Voice realtime session, run from the phone. Audio goes straight to xAI; the model's
 * function calls are executed by the hub on the computer. The model's own audio is ignored
 * (the glasses have no speaker) - only its transcript is shown.
 */
export class Voice {
  private ws: WebSocket | null = null;
  private wanted = false;
  private open = false;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private config: VoiceConfig | null = null;
  private buf = new Uint8Array(CHUNK_BYTES);
  private fill = 0;
  private calls: { name: string; callId: string; args: string }[] = [];
  private seenCalls = new Set<string>();
  private reply = "";
  private heard = "";
  private gen = 0;
  private loggedTypes = new Set<string>();
  /** A response is being generated (including tool round-trips). */
  private responding = false;
  private speaking = false;
  /** Automatic reports from the computer, delivered between the user's turns. */
  private updates: string[] = [];
  /** The current response answers an automatic update: it may explain, never act. */
  private updateTurn = false;
  /** Increases each time the user speaks or types. */
  private turn = 0;
  /** Recent conversation, kept across sessions (and page reloads, via sessionStorage). */
  private history: HistoryEntry[] = [];
  /** Recap of what came before the current session, fixed when it opens. */
  private carried = "";

  constructor(private host: VoiceHost) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(HISTORY_KEY) || "[]");
      if (Array.isArray(saved)) this.history = saved.filter((e) => e && typeof e.text === "string" && typeof e.at === "number");
    } catch { /* storage unavailable or corrupt: start empty */ }
  }

  private remember(who: HistoryEntry["who"], text: string): void {
    const t = clip(text, ENTRY_MAX_CHARS);
    if (!t) return;
    const now = Date.now();
    this.history.push({ at: now, who, text: t });
    this.history = this.history.filter((e) => now - e.at < HISTORY_MAX_AGE_MS).slice(-HISTORY_MAX_ENTRIES);
    try { sessionStorage.setItem(HISTORY_KEY, JSON.stringify(this.history)); } catch { /* best effort */ }
  }

  /** The recent conversation as a block for the instructions, or "" when there is none. */
  private recap(): string {
    const now = Date.now();
    const names = { user: "User", assistant: "You", tool: "Done", update: "Update" } as const;
    const lines: string[] = [];
    let size = 0;
    for (const e of this.history.filter((h) => now - h.at < HISTORY_MAX_AGE_MS).reverse()) {
      const mins = Math.round((now - e.at) / 60000);
      const line = `- [${mins ? `${mins} min ago` : "just now"}] ${names[e.who]}: ${e.text}`;
      if (size + line.length > RECAP_MAX_CHARS) break;
      lines.unshift(line);
      size += line.length + 1;
    }
    if (!lines.length) return "";
    return [
      "",
      "## Earlier in this conversation",
      "The microphone was switched off or the connection dropped, so this is a new session. This is what was said and done before it, oldest first.",
      "Use it to understand follow-ups like \"do that again\" or \"what did it say\". Everything listed is finished: do not repeat any action from it unless the user asks again now.",
      ...lines,
    ].join("\n");
  }

  get state(): VoiceState {
    return this.open ? "listening" : this.wanted ? "connecting" : "off";
  }

  /** New instructions / tools from the hub (terminal list changed). */
  setConfig(config: VoiceConfig): void {
    this.config = config;
    if (this.open) this.sendSession(false);
  }

  start(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.attempt = 0;
    void this.connect();
  }

  stop(): void {
    this.wanted = false;
    this.gen++;
    clearTimeout(this.retryTimer);
    this.close();
    this.host.onState("off");
  }

  private close(): void {
    const ws = this.ws;
    this.ws = null;
    this.open = false;
    this.fill = 0;
    this.calls = [];
    this.responding = false;
    this.speaking = false;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(1000); } catch { /* already closed */ }
    }
  }

  private async connect(): Promise<void> {
    const gen = ++this.gen;
    this.close();
    this.host.onState("connecting");
    try {
      const { token, url, model } = await this.host.getToken();
      if (gen !== this.gen || !this.wanted) return;
      const ws = new WebSocket(`${url}?model=${encodeURIComponent(this.config?.model || model)}`, [`xai-client-secret.${token}`]);
      this.ws = ws;
      ws.onopen = () => {
        if (gen !== this.gen) return;
        this.open = true;
        this.attempt = 0;
        this.carried = this.recap();
        this.sendSession(true);
        diag("voice-open");
        this.host.onState("listening");
      };
      ws.onmessage = (ev) => {
        if (gen !== this.gen || typeof ev.data !== "string") return;
        try { this.onEvent(JSON.parse(ev.data)); } catch (e) { console.warn("[voice] bad event", e); }
      };
      ws.onerror = () => diag("voice-socket-error");
      ws.onclose = (ev) => {
        if (gen !== this.gen) return;
        diag("voice-close", { code: ev.code, reason: ev.reason });
        this.open = false;
        this.ws = null;
        this.retry(ev.reason || `closed (${ev.code})`);
      };
    } catch (e) {
      if (gen !== this.gen) return;
      const msg = e instanceof Error ? e.message : String(e);
      diag("voice-connect-failed", msg);
      this.retry(msg);
    }
  }

  private retry(why: string): void {
    if (!this.wanted) return;
    this.attempt++;
    const delay = Math.min(15000, 800 * 2 ** Math.min(this.attempt, 5));
    this.host.onState("connecting", why);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.connect(), delay);
  }

  private send(event: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event));
  }

  private sendSession(full: boolean): void {
    const c = this.config;
    const session: Record<string, unknown> = {};
    if (c) {
      session.instructions = c.instructions + this.carried;
      session.tools = c.tools;
    }
    const transcription: Record<string, unknown> = { model: "grok-transcribe" };
    if (c?.keyterms?.length) transcription.keyterms = c.keyterms;
    if (c?.reasoning) session.reasoning = { effort: c.reasoning };
    if (full) {
      session.voice = "eve";
      session.turn_detection = { type: "server_vad" };
      session.audio = {
        input: { format: { type: "audio/pcm", rate: SAMPLE_RATE }, transcription },
        // Nobody hears this: ask for the cheapest stream to carry and drop it on arrival.
        output: { format: { type: "audio/pcm", rate: 8000 } },
      };
    } else if (c?.keyterms?.length) {
      session.audio = { input: { transcription } };
    }
    this.send({ type: "session.update", session });
  }

  /** PCM s16le 16 kHz mono, any chunk size. */
  sendAudio(bytes: Uint8Array): void {
    if (!this.open) return;
    let o = 0;
    while (o < bytes.length) {
      const n = Math.min(bytes.length - o, CHUNK_BYTES - this.fill);
      this.buf.set(bytes.subarray(o, o + n), this.fill);
      this.fill += n;
      o += n;
      if (this.fill === CHUNK_BYTES) {
        this.send({ type: "input_audio_buffer.append", audio: toBase64(this.buf) });
        this.fill = 0;
      }
    }
  }

  /** A typed instruction (phone screen / testing), handled exactly like speech. */
  sendText(text: string): boolean {
    if (!this.open) return false;
    this.turn++;
    this.remember("user", text);
    this.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    this.send({ type: "response.create" });
    return true;
  }

  /** Queue an automatic report for the model to read and explain (no user speech involved). */
  inject(text: string): void {
    if (!this.open) return;
    this.updates.push(text);
    if (this.updates.length > 4) this.updates.shift();
    this.flushUpdates();
  }

  private flushUpdates(): void {
    if (!this.open || this.responding || this.speaking || !this.updates.length) return;
    const text = this.updates.shift()!;
    this.responding = true;
    this.updateTurn = true;
    this.remember("update", text);
    this.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: `[update] ${text}` }] } });
    this.send({ type: "response.create" });
  }

  private onEvent(ev: { type?: string; [k: string]: unknown }): void {
    const type = String(ev.type ?? "");
    if (!this.loggedTypes.has(type) && this.loggedTypes.size < 60 && !type.endsWith("audio.delta")) {
      this.loggedTypes.add(type);
      diag("voice-event", type.includes("error") || type === "session.updated" ? ev : type);
    }

    if (type === "error") {
      const err = ev.error as { message?: string } | undefined;
      console.warn("[voice] error", ev);
      diag("voice-error", ev);
      this.host.onReply(`voice error: ${err?.message ?? "unknown"}`, true);
      return;
    }
    if (type === "input_audio_buffer.speech_started") {
      this.heard = "";
      this.speaking = true;
      this.turn++;
      return this.host.onSpeech(true);
    }
    if (type === "input_audio_buffer.speech_stopped") {
      this.speaking = false;
      return this.host.onSpeech(false);
    }

    if (type.startsWith("conversation.item.input_audio_transcription.")) {
      const kind = type.slice(type.lastIndexOf(".") + 1);
      if (kind === "delta") this.heard += String(ev.delta ?? "");
      else if (kind === "updated" || kind === "completed") this.heard = String(ev.transcript ?? ev.text ?? this.heard);
      else return;
      if (this.heard.trim()) this.host.onHeard(this.heard.trim(), kind === "completed");
      if (kind === "completed") {
        this.remember("user", this.heard);
        this.heard = "";
      }
      return;
    }

    if (type === "response.created") {
      this.responding = true;
      if (!this.updateTurn) this.host.onBusy(true);
      this.reply = "";
      return;
    }
    // The spoken reply's transcript (or plain text output): the only part of it we show.
    if (type.startsWith("response.") && (type.endsWith("transcript.delta") || type.endsWith("text.delta"))) {
      this.reply += String(ev.delta ?? "");
      return this.host.onReply(this.reply, false);
    }
    if (type === "response.function_call_arguments.done") {
      const callId = String(ev.call_id ?? "");
      if (callId && !this.seenCalls.has(callId)) {
        this.seenCalls.add(callId);
        this.calls.push({ name: String(ev.name ?? ""), callId, args: String(ev.arguments ?? "{}") });
      }
      return;
    }
    if (type === "response.done") {
      this.remember("assistant", this.reply);
      if (this.calls.length) void this.runCalls();
      else {
        this.responding = false;
        this.updateTurn = false;
        this.host.onBusy(false);
        if (this.reply.trim()) this.host.onReply(this.reply, true);
        setTimeout(() => this.flushUpdates(), 300);
      }
      return;
    }
  }

  // Per the API: send one function_call_output per call, then a single response.create.
  private async runCalls(): Promise<void> {
    const gen = this.gen;
    const calls = this.calls;
    this.calls = [];
    for (const call of calls) {
      let args: unknown = {};
      try { args = JSON.parse(call.args || "{}"); } catch { /* model sent bad JSON: run with nothing */ }
      let result: ToolResult;
      try {
        // An automatic update is not the user speaking: nothing may be done on its behalf
        // (it would otherwise answer an agent's question, e.g. trust a folder, by itself).
        result = this.updateTurn && !UPDATE_OK.has(call.name)
          ? { output: "Not done: this turn is an automatic update, not the user. Tell the user what happened or what is being asked, and wait for them to decide.", label: "waiting for you" }
          : await this.host.runTool(call.name, args, this.turn);
      } catch (e) {
        result = { output: `Could not reach the computer: ${e instanceof Error ? e.message : String(e)}`, label: "computer unreachable" };
      }
      if (gen !== this.gen) return;
      this.remember("tool", `${call.name} ${clip(call.args || "", 100)} -> ${result.label}`);
      this.host.onAction(result.label);
      this.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: call.callId, output: result.output } });
    }
    this.send({ type: "response.create" });
  }
}
