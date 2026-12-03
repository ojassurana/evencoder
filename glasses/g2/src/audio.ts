import { diag } from "./diag";
import { AudioInputSource, type EvenAppBridge } from "@evenrealities/even_hub_sdk";
import { SAMPLE_RATE } from "./protocol";

/** Produces raw PCM s16le 16 kHz mono in arbitrary-sized chunks. */
export interface Mic {
  /** If true a failed start() aborts the recording; otherwise the watchdog keeps retrying. */
  readonly mustStart: boolean;
  onPcm: (bytes: Uint8Array) => void;
  start(): Promise<boolean>;
  /** Re-arm capture after a stall (watchdog / return to foreground). */
  kick(): Promise<void>;
  /** Stop delivering audio but stay ready to resume quickly. */
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Light, transcription-safe clean-up of the glasses' raw microphone signal. There is deliberately
 * NO noise suppression: denoisers smear consonants and modern speech recognition handles noise
 * better on its own. Nothing here removes any part of the voice:
 * - a gentle high-pass at 70 Hz, below the lowest speaking voice, takes out DC offset and rumble
 *   (wind, handling noise, the hinge);
 * - a slow automatic gain lifts quiet speech (the mic sits far from the mouth), at most 3x, and
 *   only when the sound is clearly above the background noise, so steady noise is never pumped
 *   up and the voice detector is never kept busy by it;
 * - a soft limiter only touches peaks that would otherwise clip.
 * Glasses audio only; ?rawmic=1 switches it all off.
 */
export class Conditioner {
  private x1 = 0;
  private y1 = 0;
  private gain = 1;
  private carry: number | null = null;
  private reports = 0;
  private stat = { n: 0, sumSq: 0, peak: 0, clipped: 0, floor: 1, loud: 0, at: Date.now() };
  /** Recent loudness, ~3 s of it: its quietest moment is the background noise level. */
  private recent: { rms: number; secs: number }[] = [];
  /** One-pole high-pass at ~70 Hz for 16 kHz. */
  private static readonly R = 1 - (2 * Math.PI * 70) / 16000;
  private static readonly TARGET_RMS = 0.08;
  private static readonly SPEECH_RMS = 0.012;
  /** Speech must be this many times above the background (about 10 dB) to move the gain. */
  private static readonly OVER_FLOOR = 3.2;
  private static readonly GAIN_MAX = 3;

  process(bytes: Uint8Array): Uint8Array {
    // Samples are 2 bytes: an odd byte waits for the next chunk.
    let src = bytes;
    if (this.carry !== null) {
      src = new Uint8Array(bytes.length + 1);
      src[0] = this.carry;
      src.set(bytes, 1);
      this.carry = null;
    }
    const n = src.length >> 1;
    if (src.length & 1) this.carry = src[src.length - 1];
    if (!n) return new Uint8Array(0);
    const inV = new DataView(src.buffer, src.byteOffset, n * 2);
    const f = new Float32Array(n);
    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const x = inV.getInt16(i * 2, true) / 32768;
      const y = x - this.x1 + Conditioner.R * this.y1;
      this.x1 = x;
      this.y1 = y;
      f[i] = y;
      sumSq += y * y;
    }
    const rms = Math.sqrt(sumSq / n);
    // Background noise = the quietest moment of the last ~3 s (people pause between words;
    // steady noise never goes away). Until a second has been heard, the gain does not move.
    this.recent.push({ rms, secs: n / 16000 });
    let heard = this.recent.reduce((t, r) => t + r.secs, 0);
    while (heard - this.recent[0].secs > 3) heard -= this.recent.shift()!.secs;
    const floor = heard >= 1 ? Math.min(...this.recent.map((r) => r.rms)) : Infinity;
    if (rms > Conditioner.SPEECH_RMS && rms > floor * Conditioner.OVER_FLOOR) {
      const want = Math.min(Conditioner.GAIN_MAX, Math.max(1, Conditioner.TARGET_RMS / rms));
      // Down fast (a loud word), up slowly (so a pause does not make the next word boom).
      this.gain += (want - this.gain) * (want < this.gain ? 0.5 : 0.08);
    }
    const out = new Uint8Array(n * 2);
    const outV = new DataView(out.buffer);
    let peak = 0;
    let clipped = 0;
    for (let i = 0; i < n; i++) {
      let v = f[i] * this.gain;
      const a = Math.abs(v);
      if (a > 0.9) { v = Math.sign(v) * (0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1)); clipped++; }
      if (a > peak) peak = a;
      outV.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(v * 32767))), true);
    }
    this.report(sumSq, n, peak, clipped, rms);
    return out;
  }

  /** A few level readings to the diagnostics log, to tune this on real glasses. */
  private report(sumSq: number, n: number, peak: number, clipped: number, blockRms: number): void {
    const s = this.stat;
    s.n += n;
    s.sumSq += sumSq;
    s.peak = Math.max(s.peak, peak);
    s.clipped += clipped;
    // Quietest and loudest stretch: the background noise floor vs speech, before any gain.
    if (n >= 160) { s.floor = Math.min(s.floor, blockRms); s.loud = Math.max(s.loud, blockRms); }
    if (Date.now() - s.at < 15000 || this.reports >= 12) return;
    this.reports++;
    const db = (x: number) => Math.round(20 * Math.log10(x + 1e-6));
    diag("mic-level", {
      rmsDb: Math.round(10 * Math.log10(s.sumSq / Math.max(1, s.n) + 1e-12)), noiseDb: db(s.floor), speechDb: db(s.loud),
      snrDb: db(s.loud) - db(s.floor), peak: Math.round(s.peak * 100) / 100, gain: Math.round(this.gain * 10) / 10, clipped: s.clipped,
    });
    this.stat = { n: 0, sumSq: 0, peak: 0, clipped: 0, floor: 1, loud: 0, at: Date.now() };
  }

  reset(): void {
    this.x1 = this.y1 = 0;
    this.carry = null;
    this.recent = [];
  }
}

/** Glasses microphones via the Even app bridge. PCM arrives on the hub event stream. */
export class BridgeMic implements Mic {
  readonly mustStart = false;
  onPcm: (bytes: Uint8Array) => void = () => {};
  private clean = new Conditioner();
  /** ?rawmic=1 turns the clean-up off (to compare). */
  private raw = new URLSearchParams(location.search).get("rawmic") === "1";

  constructor(private bridge: EvenAppBridge) {}

  /** Called by the app's hub-event handler for every audioEvent. */
  feed(bytes: Uint8Array): void {
    if (this.raw) return this.onPcm(bytes);
    const out = this.clean.process(bytes);
    if (out.length) this.onPcm(out);
  }

  async start(): Promise<boolean> {
    this.clean.reset();
    try {
      const ok = await this.bridge.audioControl(true, AudioInputSource.Glasses);
      diag("mic-open", { ok });
      return ok;
    } catch (e) {
      console.warn("[mic] audioControl(true) failed", e);
      return false;
    }
  }

  async kick(): Promise<void> {
    await this.start();
  }

  // Paused means the glasses mic is really closed, not just ignored.
  pause(): Promise<void> {
    return this.stop();
  }

  async resume(): Promise<void> {
    await this.start();
  }

  async stop(): Promise<void> {
    try {
      await this.bridge.audioControl(false);
    } catch (e) {
      console.warn("[mic] audioControl(false) failed", e);
    }
  }
}

const WORKLET = `
class EcCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor("ec-capture", EcCapture);
`;

/** Box-filter decimator from the context rate to 16 kHz (streaming, keeps phase across chunks). */
class Downsampler {
  private acc = 0;
  private n = 0;
  private pos = 0;
  private ratio: number;

  constructor(inRate: number) {
    this.ratio = Math.max(1, inRate / SAMPLE_RATE);
  }

  process(input: Float32Array): Uint8Array {
    const out = new Int16Array(Math.ceil(input.length / this.ratio) + 2);
    let o = 0;
    for (let i = 0; i < input.length; i++) {
      this.acc += input[i];
      this.n++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const s = Math.max(-1, Math.min(1, this.acc / this.n));
        out[o++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        this.acc = 0;
        this.n = 0;
      }
    }
    // Int16Array is little-endian on every platform this runs on.
    return new Uint8Array(out.buffer, 0, o * 2);
  }
}

/** Browser-mode microphone: getUserMedia -> AudioWorklet -> 16 kHz s16le. */
export class BrowserMic implements Mic {
  readonly mustStart = true;
  onPcm: (bytes: Uint8Array) => void = () => {};

  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private nodes: AudioNode[] = [];
  private gen = 0;

  async start(): Promise<boolean> {
    await this.stop();
    const gen = this.gen;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("getUserMedia unavailable");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (gen !== this.gen) {
        // stop() ran while the permission prompt was open.
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }
      this.stream = stream;

      const Ctor: typeof AudioContext =
        window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      let ctx: AudioContext;
      try {
        ctx = new Ctor({ sampleRate: SAMPLE_RATE }); // let the browser resample when it can
      } catch {
        ctx = new Ctor();
      }
      this.ctx = ctx;

      const down = new Downsampler(ctx.sampleRate);
      const emit = (f: Float32Array) => {
        const bytes = down.process(f);
        if (bytes.length) this.onPcm(bytes);
      };

      const source = ctx.createMediaStreamSource(stream);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      let tap: AudioNode;
      if (ctx.audioWorklet) {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
        try {
          await ctx.audioWorklet.addModule(url);
        } finally {
          URL.revokeObjectURL(url);
        }
        if (gen !== this.gen) return false;
        const node = new AudioWorkletNode(ctx, "ec-capture", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: "explicit",
        });
        node.port.onmessage = (ev: MessageEvent<Float32Array>) => emit(ev.data);
        tap = node;
      } else {
        const node = ctx.createScriptProcessor(2048, 1, 1);
        node.onaudioprocess = (ev) => emit(new Float32Array(ev.inputBuffer.getChannelData(0)));
        tap = node;
      }
      // Keep the graph pulled without playing the mic back.
      source.connect(tap);
      tap.connect(mute);
      mute.connect(ctx.destination);
      this.nodes = [source, tap, mute];
      if (ctx.state === "suspended") await ctx.resume().catch(() => {});
      return true;
    } catch (e) {
      console.warn("[mic] browser capture failed", e);
      await this.stop();
      return false;
    }
  }

  async kick(): Promise<void> {
    const live = this.stream?.getAudioTracks().some((t) => t.readyState === "live");
    if (!this.ctx || !live) {
      await this.start();
      return;
    }
    if (this.ctx.state !== "running") await this.ctx.resume().catch(() => {});
  }

  async pause(): Promise<void> {
    if (this.ctx && this.ctx.state === "running") await this.ctx.suspend().catch(() => {});
  }

  resume(): Promise<void> {
    return this.kick();
  }

  async stop(): Promise<void> {
    this.gen++;
    for (const n of this.nodes) {
      try {
        n.disconnect();
      } catch {
        /* already gone */
      }
    }
    this.nodes = [];
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== "closed") await ctx.close().catch(() => {});
  }
}
