/**
 * Cuts a live sound into utterances: speech between two pauses, never longer than the recogniser's window. Same rules
 * as the server's `sada/captions/segmenter.py`: both must cut alike, whichever of the two does the work.
 *
 * Fed with 30 ms frames of 16 kHz mono PCM. An utterance ends on a short pause; a speaker who does not pause is cut at
 * the quietest moment of the last seconds, so a word is rarely split.
 */
export const RATE = 16_000;
export const FRAME_MS = 30;
export const FRAME_SAMPLES = (RATE * FRAME_MS) / 1000;
/** Frames per second. */
const S = 1000 / FRAME_MS;

/** Shorter than this is a cough, an "amin", a chair. */
const MIN_S = 1.0;
/** Until an utterance is this long, only a real pause ends it: a caption needs a few words. */
const SHORT_S = 4.0;
const PAUSE_S = 0.45;
const LONG_PAUSE_S = 0.9;
export const MAX_S = 11.0;
/** Where the quietest moment is looked for in an utterance that reached `MAX_S`. */
const CUT_WINDOW_FRAMES = Math.round(3.0 * S);
const PREROLL_FRAMES = Math.round(0.3 * S);
/** 120 ms of voice within 300 ms: speech, not a click. */
const OPEN_WINDOW = 10;
const OPEN_VOICED = 4;

export interface Utterance {
  pcm: Int16Array;
  /** Seconds of sound since the segmenter started. */
  start: number;
  end: number;
}

export class Segmenter {
  /** Frames seen. */
  n = 0;
  private pre: Int16Array[] = [];
  private recent: boolean[] = [];
  private frames: Int16Array[] = [];
  private voiced = 0;
  /** Frames since the last voiced one. */
  private quiet = 0;

  constructor(private readonly isSpeech: (frame: Int16Array) => boolean) {}

  /** Forgets what was being said (muted microphone, sound lost); the clock goes on. */
  reset(): void {
    this.pre = [];
    this.recent = [];
    this.drop();
  }

  feed(frame: Int16Array): Utterance | null {
    this.n++;
    const voice = this.isSpeech(frame);
    this.recent.push(voice);
    if (this.recent.length > OPEN_WINDOW) this.recent.shift();
    if (this.frames.length === 0) {
      this.pre.push(frame);
      if (this.pre.length > PREROLL_FRAMES) this.pre.shift();
      const voiced = this.recent.filter(Boolean).length;
      if (voiced >= OPEN_VOICED) {
        this.frames = this.pre;
        this.voiced = voiced;
        this.quiet = 0;
        this.pre = [];
      }
      return null;
    }
    this.frames.push(frame);
    if (voice) {
      this.voiced++;
      this.quiet = 0;
    } else {
      this.quiet++;
    }
    const length = this.frames.length / S;
    if (this.quiet >= (length >= SHORT_S ? PAUSE_S : LONG_PAUSE_S) * S) return this.close(this.frames.length);
    return length >= MAX_S ? this.close(this.quietest()) : null;
  }

  private drop(): void {
    this.frames = [];
    this.voiced = 0;
    this.quiet = 0;
  }

  /** Index after the quietest 150 ms of the last seconds. */
  private quietest(): number {
    const first = this.frames.length - CUT_WINDOW_FRAMES;
    const levels = this.frames.slice(first).map((f) => f.reduce((sum, v) => sum + Math.abs(v), 0) / f.length);
    let best = 0;
    let least = Infinity;
    for (let i = 0; i + 5 <= levels.length; i++) {
      const level = levels[i]! + levels[i + 1]! + levels[i + 2]! + levels[i + 3]! + levels[i + 4]!;
      if (level < least) {
        least = level;
        best = i;
      }
    }
    return first + best + 3;
  }

  private close(cut: number): Utterance | null {
    const frames = this.frames.slice(0, cut);
    const rest = this.frames.slice(cut);
    const end = this.n - rest.length;
    const voiced = this.voiced;
    this.drop();
    if (rest.length > 0) {
      // cut in the middle of the speech: what follows opens the next utterance
      this.frames = rest;
      this.voiced = rest.length;
    }
    if (voiced / S < MIN_S * 0.6 || frames.length / S < MIN_S) return null;
    const pcm = new Int16Array(frames.length * FRAME_SAMPLES);
    frames.forEach((f, i) => pcm.set(f, i * FRAME_SAMPLES));
    return { pcm, start: (end - frames.length) / S, end: end / S };
  }
}

/** Float chunks of any size to 30 ms frames of 16-bit samples. */
export class Framer {
  private frame = new Int16Array(FRAME_SAMPLES);
  private at = 0;

  push(pcm: Float32Array, onFrame: (frame: Int16Array) => void): void {
    for (const v of pcm) {
      this.frame[this.at++] = Math.max(-32_768, Math.min(32_767, Math.round(v * 32_768)));
      if (this.at < FRAME_SAMPLES) continue;
      const full = this.frame;
      this.frame = new Int16Array(FRAME_SAMPLES);
      this.at = 0;
      onFrame(full);
    }
  }

  reset(): void {
    this.at = 0;
  }
}
