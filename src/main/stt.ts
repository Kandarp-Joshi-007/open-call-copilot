import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Speaker, SttStatus } from "../shared/types";

// Native addon (Node-API), loaded with require so esbuild leaves it alone.
const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");

export const PARAKEET_DIR = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8";
const SAMPLE_RATE = 16000;

interface Channel {
  vad: any;
  pending: Float32Array;
  /** The speech heard so far in the segment that is still open (for live partials). */
  speech: Float32Array[];
  speechLength: number;
  /** The last few windows before speech was detected, so the first word is not clipped. */
  preroll: Float32Array[];
  /** speechLength when the last partial decode started. */
  partialAt: number;
  /** Bumped when a segment closes, so a late partial never overwrites its final text. */
  generation: number;
}

// While the caller is still talking, the speech so far is decoded this often
// and shown as a live caption. The final decode replaces it when they pause.
const PARTIAL_EVERY_SAMPLES = Math.round(0.6 * SAMPLE_RATE);
const PREROLL_WINDOWS = 12; // 12 x 512 samples = 0.38 s
// Partials are only worth it for the caller: their words drive the answer.
const PARTIAL_SPEAKERS: Speaker[] = ["them"];

/** One finished stretch of speech waiting to be decoded. */
interface Job {
  speaker: Speaker;
  samples: Float32Array;
  /** When the speech ended (the VAD closed the segment). */
  at: number;
}

/**
 * Local speech-to-text: Silero VAD cuts each audio source at pauses and
 * Parakeet TDT (non-streaming) decodes every finished segment.
 * While the caller is still speaking, the speech so far is decoded about every
 * 0.6 s and emitted as ("partial", speaker, text), replaced by the final segment.
 * Emits ("segment", speaker, text, endedAt, durationMs) and ("status", SttStatus).
 */
export class Transcriber extends EventEmitter {
  status: SttStatus = { state: "loading" };
  private recognizer: any = null;
  private channels = new Map<Speaker, Channel>();
  private vadModel = "";
  // One recognizer decodes one segment at a time. The caller's speech goes
  // first: their question must not wait behind the user's own long answer.
  // Listeners put segments back in spoken order using the end time.
  private jobs: Job[] = [];
  private working: Promise<void> | null = null;
  /** The live partial decode in progress, if any. Finished segments wait for it. */
  private partial: Promise<void> | null = null;

  get ready(): boolean {
    return this.status.state === "ready";
  }

  async load(modelDir: string): Promise<void> {
    const dir = path.join(modelDir, PARAKEET_DIR);
    const files = ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"].map((f) => path.join(dir, f));
    this.vadModel = path.join(modelDir, "silero_vad.onnx");
    const missing = [...files, this.vadModel].filter((f) => !existsSync(f));
    if (missing.length) {
      this.setStatus({ state: "missing-models", message: `Run "npm run models". Missing: ${missing.map((f) => path.basename(f)).join(", ")}` });
      return;
    }

    this.setStatus({ state: "loading", message: "Loading Parakeet model..." });
    try {
      // createAsync keeps the 600 MB model load off the main thread.
      this.recognizer = await sherpa.OfflineRecognizer.createAsync({
        featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: files[0], decoder: files[1], joiner: files[2] },
          tokens: files[3],
          modelType: "nemo_transducer",
          numThreads: 4,
          provider: "cpu",
          debug: 0,
        },
      });
      this.channels.clear();
      this.setStatus({ state: "ready" });
    } catch (err) {
      this.setStatus({ state: "error", message: (err as Error).message });
    }
  }

  /** True while this speaker is still talking or their last sentence is waiting to be decoded. */
  isSpeaking(speaker: Speaker): boolean {
    const ch = this.channels.get(speaker);
    return Boolean(ch && (ch.speechLength > 0 || ch.vad.isDetected())) || this.jobs.some((j) => j.speaker === speaker);
  }

  /** samples: 16 kHz mono floats in [-1, 1], any chunk length. */
  feed(speaker: Speaker, samples: Float32Array): void {
    if (!this.ready) return;
    const ch = this.channel(speaker);
    const windowSize: number = ch.vad.config.sileroVad.windowSize;
    const merged = new Float32Array(ch.pending.length + samples.length);
    merged.set(ch.pending);
    merged.set(samples, ch.pending.length);

    let offset = 0;
    while (merged.length - offset >= windowSize) {
      const window = merged.slice(offset, offset + windowSize);
      ch.vad.acceptWaveform(window);
      offset += windowSize;
      this.track(ch, window);
      this.drain(speaker, ch);
    }
    ch.pending = merged.slice(offset);
    if (PARTIAL_SPEAKERS.includes(speaker)) this.maybePartial(speaker, ch);
  }

  /** Keeps the open segment's audio, so it can be decoded before the speaker pauses. */
  private track(ch: Channel, window: Float32Array): void {
    if (ch.vad.isDetected()) {
      if (!ch.speechLength) {
        ch.speech = [...ch.preroll];
        ch.speechLength = ch.preroll.reduce((n, w) => n + w.length, 0);
      }
      ch.speech.push(window);
      ch.speechLength += window.length;
    } else {
      ch.preroll.push(window);
      if (ch.preroll.length > PREROLL_WINDOWS) ch.preroll.shift();
    }
  }

  private maybePartial(speaker: Speaker, ch: Channel): void {
    if (!ch.speechLength || ch.speechLength - ch.partialAt < PARTIAL_EVERY_SAMPLES) return;
    // Finished segments come first; a partial never delays a final result.
    if (this.partial || this.working || this.jobs.length) return;
    ch.partialAt = ch.speechLength;
    const samples = new Float32Array(ch.speechLength);
    let o = 0;
    for (const w of ch.speech) {
      samples.set(w, o);
      o += w.length;
    }
    const generation = ch.generation;
    this.partial = (async () => {
      try {
        const text = await this.recognize(samples);
        if (text && generation === ch.generation) this.emit("partial", speaker, text);
      } catch {
        // A failed partial is not worth reporting: the final decode follows.
      }
    })().finally(() => (this.partial = null));
  }

  /** Decodes whatever speech is still buffered and resolves once all segments are emitted. */
  async flush(): Promise<void> {
    for (const [speaker, ch] of this.channels) {
      ch.vad.flush();
      this.drain(speaker, ch);
      ch.pending = new Float32Array(0);
    }
    await this.working;
  }

  private channel(speaker: Speaker): Channel {
    let ch = this.channels.get(speaker);
    if (!ch) {
      const vad = new sherpa.Vad(
        {
          sileroVad: {
            model: this.vadModel,
            threshold: 0.5,
            minSpeechDuration: 0.25,
            // Short enough to answer quickly, long enough not to split a question mid-thought.
            minSilenceDuration: 0.6,
            maxSpeechDuration: 20,
            windowSize: 512,
          },
          sampleRate: SAMPLE_RATE,
          debug: false,
          numThreads: 1,
        },
        60,
      );
      ch = { vad, pending: new Float32Array(0), speech: [], speechLength: 0, preroll: [], partialAt: 0, generation: 0 };
      this.channels.set(speaker, ch);
    }
    return ch;
  }

  private drain(speaker: Speaker, ch: Channel): void {
    while (!ch.vad.isEmpty()) {
      // false = copy the samples; Electron forbids N-API external buffers.
      const segment = ch.vad.front(false);
      ch.vad.pop();
      this.jobs.push({ speaker, samples: segment.samples, at: Date.now() });
      ch.generation++;
      ch.speech = [];
      ch.speechLength = 0;
      ch.partialAt = 0;
    }
    if (this.jobs.length) this.working ??= this.work().finally(() => (this.working = null));
  }

  private async work(): Promise<void> {
    await this.partial; // one decode at a time on the shared recognizer
    while (this.jobs.length) await this.decode(nextJob(this.jobs));
  }

  private async recognize(samples: Float32Array): Promise<string> {
    const stream = this.recognizer.createStream();
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
    await this.recognizer.decodeAsync(stream);
    return this.recognizer.getResult(stream).text.trim();
  }

  private async decode({ speaker, samples, at }: Job): Promise<void> {
    try {
      const text = await this.recognize(samples);
      if (text) this.emit("segment", speaker, text, at, Math.round((samples.length / SAMPLE_RATE) * 1000));
    } catch (err) {
      this.emit("error", err);
    }
  }

  private setStatus(status: SttStatus): void {
    this.status = status;
    this.emit("status", status);
  }
}

/** Removes and returns the next segment to decode: the caller's oldest, else the oldest. */
export function nextJob<T extends { speaker: Speaker }>(jobs: T[]): T {
  const i = jobs.findIndex((j) => j.speaker === "them");
  return jobs.splice(Math.max(i, 0), 1)[0];
}
