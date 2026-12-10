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

/** Glasses microphones via the Even app bridge. PCM arrives on the hub event stream. */
export class BridgeMic implements Mic {
  readonly mustStart = false;
  onPcm: (bytes: Uint8Array) => void = () => {};
  /** A sample is two bytes: an odd byte waits here for the next chunk. */
  private carry: number | null = null;

  constructor(private bridge: EvenAppBridge) {}

  /**
   * Called by the app's hub-event handler for every audioEvent. The microphone signal is
   * passed on exactly as the glasses captured it: no filter, no gain, no noise processing.
   * Chunks are only kept to whole samples, because the voice link drops whole chunks while
   * it is connecting.
   */
  feed(bytes: Uint8Array): void {
    let src = bytes;
    if (this.carry !== null) {
      src = new Uint8Array(bytes.length + 1);
      src[0] = this.carry;
      src.set(bytes, 1);
      this.carry = null;
    }
    if (src.length & 1) {
      this.carry = src[src.length - 1];
      src = src.subarray(0, src.length - 1);
    }
    if (src.length) this.onPcm(src);
  }

  async start(): Promise<boolean> {
    this.carry = null;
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
        // Untouched here too: browser clean-up is built for calls, and smears speech.
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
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
