/**
 * Streaming mono downsampler to 16 kHz, emitting fixed ~100 ms (1600-sample) Float32Array chunks.
 * Pure TypeScript (no Web Audio or Electron imports) so it can be unit-tested in Node; the AudioWorklet
 * processor in `src/renderer/public/recitation-worklet.js` uses the same algorithm.
 */

export const RECITATION_SAMPLE_RATE = 16_000;
export const RECITATION_CHUNK_SAMPLES = 1_600; // 100 ms at 16 kHz

export class Pcm16kResampler {
  private readonly ratio: number;
  private readonly chunkSize: number;
  private out: Float32Array;
  private outPos = 0;
  /** Fractional sample accumulator for box-filter averaging decimation. */
  private accSum = 0;
  private accWeight = 0;

  constructor(inputSampleRate: number, chunkSize = RECITATION_CHUNK_SAMPLES) {
    if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
      throw new RangeError(`Invalid input sample rate: ${inputSampleRate}`);
    }
    this.ratio = inputSampleRate / RECITATION_SAMPLE_RATE;
    this.chunkSize = chunkSize;
    this.out = new Float32Array(chunkSize);
  }

  /** Mixes multi-channel input frames to mono, resamples to 16 kHz, and emits full chunks via `onChunk`. */
  push(channels: readonly Float32Array[], onChunk: (chunk: Float32Array) => void): void {
    const numCh = channels.length;
    if (numCh === 0) return;
    const len = channels[0]!.length;
    if (len === 0) return;

    if (this.ratio === 1) {
      for (let i = 0; i < len; i++) {
        let s = 0;
        for (let c = 0; c < numCh; c++) s += channels[c]![i] ?? 0;
        this.emitSample(s / numCh, onChunk);
      }
      return;
    }

    // Box-filter averaging over each output bin of width `ratio` input samples (acts as a low-pass anti-aliasing filter).
    for (let i = 0; i < len; i++) {
      let sample = 0;
      for (let c = 0; c < numCh; c++) sample += channels[c]![i] ?? 0;
      sample /= numCh;

      let remaining = 1;
      while (remaining > 1e-9) {
        const need = this.ratio - this.accWeight;
        const take = remaining < need ? remaining : need;
        this.accSum += sample * take;
        this.accWeight += take;
        remaining -= take;
        if (this.accWeight >= this.ratio - 1e-9) {
          this.emitSample(this.accSum / this.ratio, onChunk);
          this.accSum = 0;
          this.accWeight = 0;
        }
      }
    }
  }

  reset(): void {
    this.outPos = 0;
    this.accSum = 0;
    this.accWeight = 0;
  }

  private emitSample(v: number, onChunk: (chunk: Float32Array) => void): void {
    this.out[this.outPos++] = v;
    if (this.outPos >= this.chunkSize) {
      onChunk(this.out);
      this.out = new Float32Array(this.chunkSize);
      this.outPos = 0;
    }
  }
}
