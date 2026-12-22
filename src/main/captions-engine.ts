/**
 * The work of the captions process (no Electron import): sound in, sentences out. Speech that waited too long is
 * dropped, never shown late. Nothing of what was said goes to a log, and no sound is kept.
 */
import { levels, type Heard } from "../core/captions/heard";
import { FRAME_MS, Framer, Segmenter, type Utterance } from "../core/captions/segmenter";

export type CaptionsWorkerIn =
  | { type: "load"; folder: string; threads: number }
  | { type: "run" }
  | { type: "pause" }
  | { type: "audio"; pcm: Float32Array };

export type CaptionsWorkerOut =
  | { type: "ready" }
  /** `ageMs`: since the end of the sentence. */
  | { type: "heard"; heard: Heard; ageMs: number; durationMs: number; levels: number[] }
  /** Sent every second: how long the oldest unfinished sentence has been waiting (0: none). */
  | { type: "lag"; ms: number }
  | { type: "error"; message: string };

export const MAX_LAG_MS = 12_000;
export const LAG_EVERY_MS = 1_000;

export interface CaptionsEngineDeps {
  load: (folder: string, threads: number) => Promise<{ recognise(u: Utterance): Promise<Heard | null> }>;
  /** Voice in a 30 ms frame? */
  voice: () => Promise<(frame: Int16Array) => boolean>;
  emit: (message: CaptionsWorkerOut) => void;
  now?: () => number;
}

interface Waiting {
  utterance: Utterance;
  /** On this process's clock. */
  endedAt: number;
  since: number;
}

export class CaptionsEngine {
  private recogniser: Awaited<ReturnType<CaptionsEngineDeps["load"]>> | null = null;
  private segmenter: Segmenter | null = null;
  private readonly framer = new Framer();
  private waiting: Waiting[] = [];
  private current: Waiting | null = null;
  private running = false;
  /** Changes at every pause: what was being listened to then is dropped. */
  private epoch = 0;
  private readonly now: () => number;

  constructor(private readonly deps: CaptionsEngineDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  async handle(m: CaptionsWorkerIn): Promise<void> {
    if (m.type === "load") await this.load(m.folder, m.threads);
    else if (m.type === "run") this.running = true;
    else if (m.type === "pause") this.pause();
    else this.push(m.pcm);
  }

  get lagMs(): number {
    const oldest = this.current ?? this.waiting[0];
    return oldest ? this.now() - oldest.since : 0;
  }

  private async load(folder: string, threads: number): Promise<void> {
    try {
      this.segmenter = new Segmenter(await this.deps.voice());
      this.recogniser = await this.deps.load(folder, threads);
      this.deps.emit({ type: "ready" });
    } catch (e) {
      this.fail(e);
    }
  }

  private pause(): void {
    this.running = false;
    this.epoch++;
    this.waiting = [];
    this.framer.reset();
    this.segmenter?.reset();
  }

  private push(pcm: Float32Array): void {
    const segmenter = this.segmenter;
    if (!this.running || !segmenter) return;
    this.framer.push(pcm, (frame) => {
      const utterance = segmenter.feed(frame);
      if (!utterance) return;
      const since = this.now();
      this.waiting.push({ utterance, since, endedAt: since - (segmenter.n * FRAME_MS - utterance.end * 1000) });
    });
    void this.work();
  }

  private async work(): Promise<void> {
    if (this.current || !this.recogniser) return;
    for (let next = this.waiting.shift(); next; next = this.waiting.shift()) {
      if (this.now() - next.since > MAX_LAG_MS) continue;
      this.current = next;
      const epoch = this.epoch;
      try {
        const heard = await this.recogniser.recognise(next.utterance);
        if (heard && epoch === this.epoch) {
          const { pcm, start, end } = next.utterance;
          this.deps.emit({ type: "heard", heard, ageMs: this.now() - next.endedAt, durationMs: (end - start) * 1000, levels: levels(pcm) });
        }
      } catch (e) {
        this.fail(e);
        return;
      } finally {
        this.current = null;
      }
    }
  }

  private fail(e: unknown): void {
    this.deps.emit({ type: "error", message: e instanceof Error ? e.message : String(e) });
  }
}
