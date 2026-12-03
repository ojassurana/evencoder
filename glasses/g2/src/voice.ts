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

/**
 * Automatic updates (work the voice started finished, asked something, or a command ended) let
 * the model keep managing that work. A few things stay the user's alone: answering or approving
 * what an agent asks, keys that could do that, deleting, and pairing or switching computers.
 */
const NEVER_ON_ITS_OWN = new Set(["answer_prompt", "press_key", "remove_terminal", "add_device", "rename_device", "remove_device", "switch_device", "mic_off", "remove_artifact"]);
/** Reading and looking: free in any turn, and not counted as steps. */
const READING = new Set(["check_status", "find_in_terminals", "list_artifacts", "read_comments", "web_search", "list_devices", "show_on_phone", "background_job"]);
/** Steps the model may take on its own before it has to check in with the user. */
const MAX_OWN_STEPS = 12;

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

/**
 * xAI keeps a conversation for 30 minutes after it goes quiet and replays it to a new session
 * that asks for it by id (session resumption). The recap above is the fallback for when it cannot.
 */
const CONV_KEY = "evencoder.voice.conversation";
const RESUME_MS = 25 * 60 * 1000;
/** Speech while the session is still connecting is kept (up to this much) and sent once it opens. */
const PREROLL_BYTES = SAMPLE_RATE * 2 * 6;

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
  /** Actions taken in automatic updates since the user last spoke. */
  private ownSteps = 0;
  /** When the model last finished everything it had to do. */
  private quietSince = Date.now();

  /** The user finished a sentence and the answer has not started yet. */
  private awaitingSince = 0;

  /** Working on something: thinking, running tools, or with an answer or update still to come. */
  busy(): boolean {
    return this.wanted && (this.responding || this.calls.length > 0 || this.updates.length > 0 || (this.awaitingSince > 0 && Date.now() - this.awaitingSince < 8000));
  }

  /** How long the session has had nothing to do (0 while it is working or has updates waiting). */
  quietFor(): number {
    return this.busy() || !this.open ? 0 : Date.now() - this.quietSince;
  }
  /** Recent conversation, kept across sessions (and page reloads, via sessionStorage). */
  private history: HistoryEntry[] = [];
  /** Recap of what came before the current session, fixed when it opens. */
  private carried = "";
  /** Conversation id this connection asked to resume, if any. */
  private resumeId = "";
  /** Audio captured before the session opened (the first words after a tap). */
  private preroll: Uint8Array[] = [];
  private prerollBytes = 0;

  constructor(private host: VoiceHost) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(HISTORY_KEY) || "[]");
      if (Array.isArray(saved)) this.history = saved.filter((e) => e && typeof e.text === "string" && typeof e.at === "number");
    } catch { /* storage unavailable or corrupt: start empty */ }
  }

  private remember(who: HistoryEntry["who"], text: string): void {
    this.touchConversation();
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
    this.dropPreroll();
    this.host.onState("off");
  }

  private dropPreroll(): void {
    this.preroll = [];
    this.prerollBytes = 0;
  }

  private savedConversation(): { id: string; at: number } | null {
    try {
      const c = JSON.parse(sessionStorage.getItem(CONV_KEY) || "null");
      return c && typeof c.id === "string" && typeof c.at === "number" ? c : null;
    } catch { return null; }
  }

  /** Marks the conversation as still in use (its 30-minute expiry restarts on activity). */
  private touchConversation(id?: string): void {
    const cur = id ?? this.savedConversation()?.id;
    if (!cur) return;
    try { sessionStorage.setItem(CONV_KEY, JSON.stringify({ id: cur, at: Date.now() })); } catch { /* best effort */ }
  }

  private forgetConversation(): void {
    try { sessionStorage.removeItem(CONV_KEY); } catch { /* best effort */ }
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
      const saved = this.savedConversation();
      this.resumeId = saved && Date.now() - saved.at < RESUME_MS ? saved.id : "";
      const resume = this.resumeId ? `&conversation_id=${encodeURIComponent(this.resumeId)}` : "";
      const ws = new WebSocket(`${url}?model=${encodeURIComponent(this.config?.model || model)}${resume}`, [`xai-client-secret.${token}`]);
      this.ws = ws;
      ws.onopen = () => {
        if (gen !== this.gen) return;
        this.open = true;
        this.attempt = 0;
        // Resuming: xAI replays the earlier turns itself. Otherwise hand over a recap.
        this.carried = this.resumeId ? "" : this.recap();
        this.sendSession(true);
        this.flushPreroll();
        setTimeout(() => this.flushUpdates(), 400); // updates that came in while connecting
        diag("voice-open", { resume: !!this.resumeId });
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
        // A conversation that cannot be resumed must not make every reconnect fail.
        if (this.resumeId && !this.open) this.forgetConversation();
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
    // English, plus the names it would otherwise mishear (projects, terminals, tools).
    const transcription: Record<string, unknown> = { model: "grok-transcribe", language_hint: "en" };
    if (c?.keyterms?.length) transcription.keyterms = c.keyterms;
    if (c?.reasoning) session.reasoning = { effort: c.reasoning };
    if (full) {
      session.voice = "eve";
      session.turn_detection = { type: "server_vad" };
      session.resumption = { enabled: true };
      session.audio = {
        input: { format: { type: "audio/pcm", rate: SAMPLE_RATE }, transcription },
        // Nobody hears this: ask for the cheapest stream to carry and drop it on arrival.
        output: { format: { type: "audio/pcm", rate: 8000 } },
      };
    } else {
      session.audio = { input: { transcription } };
    }
    this.send({ type: "session.update", session });
  }

  /** PCM s16le 16 kHz mono, any chunk size. */
  sendAudio(bytes: Uint8Array): void {
    if (!this.open) {
      // Still connecting: keep the latest few seconds, so the first words are not lost.
      if (!this.wanted) return;
      this.preroll.push(bytes.slice());
      this.prerollBytes += bytes.length;
      while (this.prerollBytes > PREROLL_BYTES && this.preroll.length > 1) this.prerollBytes -= this.preroll.shift()!.length;
      return;
    }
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

  private flushPreroll(): void {
    const chunks = this.preroll;
    this.dropPreroll();
    if (chunks.length) diag("voice-preroll", { ms: Math.round(chunks.reduce((n, c) => n + c.length, 0) / (SAMPLE_RATE * 2) * 1000) });
    for (const c of chunks) this.sendAudio(c);
  }

  /** A typed instruction (phone screen / testing), handled exactly like speech. */
  sendText(text: string): boolean {
    if (!this.open) return false;
    this.turn++;
    this.ownSteps = 0;
    this.remember("user", text);
    this.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    this.send({ type: "response.create" });
    return true;
  }

  /** Queue an automatic report for the model to read and explain (no user speech involved). */
  inject(text: string): void {
    // Also while still connecting: it goes out as soon as the session opens.
    if (!this.wanted) return;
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

    if (type === "conversation.created") {
      const id = String((ev.conversation as { id?: string } | undefined)?.id ?? "");
      if (!id) return;
      if (this.resumeId && id !== this.resumeId) {
        // The old conversation had expired: this is a fresh one, so give it the recap after all.
        diag("voice-resume-missed", { wanted: this.resumeId, got: id });
        this.resumeId = "";
        this.carried = this.recap();
        if (this.carried) this.sendSession(false);
      }
      this.touchConversation(id);
      return;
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
      this.ownSteps = 0;
      return this.host.onSpeech(true);
    }
    if (type === "input_audio_buffer.speech_stopped") {
      this.speaking = false;
      this.awaitingSince = Date.now();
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
      this.awaitingSince = 0;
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
        this.quietSince = Date.now();
        setTimeout(() => this.flushUpdates(), 300);
      }
      return;
    }
  }

  /** In an automatic update: null if the model may go ahead, else why it must ask the user. */
  private onItsOwn(name: string, args: unknown): ToolResult | null {
    if (READING.has(name) && !(name === "background_job" && (args as { action?: string })?.action === "stop")) return null;
    if (NEVER_ON_ITS_OWN.has(name) || (args as { confirmed?: boolean })?.confirmed === true) {
      return {
        output: "Not done: only the user can answer or approve what an agent asks, confirm a deleting command, close terminals or change computers. Tell the user briefly what is being asked and wait for their answer.",
        label: "waiting for you",
      };
    }
    if (this.ownSteps >= MAX_OWN_STEPS) {
      return {
        output: `Not done: you have taken ${MAX_OWN_STEPS} steps on your own since the user last spoke. Tell the user where things stand in a sentence and ask whether to keep going.`,
        label: "check with you first",
      };
    }
    this.ownSteps++;
    return null;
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
        const held = this.updateTurn ? this.onItsOwn(call.name, args) : null;
        result = held ?? (await this.host.runTool(call.name, args, this.turn));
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
