import { describe, expect, it } from "vitest";
import { Pcm16kResampler, RECITATION_CHUNK_SAMPLES, RECITATION_SAMPLE_RATE } from "../src/core/recitation/resampler";

describe("Pcm16kResampler", () => {
  it("downsamples 48 kHz stereo to 16 kHz mono in exact 100 ms chunks", () => {
    const r = new Pcm16kResampler(48_000);
    const chunks: Float32Array[] = [];
    // 1 second of 48 kHz audio fed in 128-sample Web Audio render quanta.
    const total = 48_000;
    const left = new Float32Array(128);
    const right = new Float32Array(128);
    for (let offset = 0; offset < total; offset += 128) {
      const n = Math.min(128, total - offset);
      for (let i = 0; i < n; i++) {
        // Stereo constant: left=0.8, right=0.2 -> mono=0.5
        left[i] = 0.8;
        right[i] = 0.2;
      }
      r.push([left.subarray(0, n), right.subarray(0, n)], (c) => chunks.push(c));
    }
    expect(chunks).toHaveLength(10); // 1.0 s / 100 ms
    for (const c of chunks) {
      expect(c.length).toBe(RECITATION_CHUNK_SAMPLES);
      for (let i = 0; i < c.length; i++) expect(c[i]).toBeCloseTo(0.5, 5);
    }
  });

  it("downsamples 44.1 kHz sine wave cleanly without sample-rate drift", () => {
    const inputRate = 44_100;
    const r = new Pcm16kResampler(inputRate);
    const chunks: Float32Array[] = [];
    const freq = 440;
    const total = inputRate; // 1 second
    const mono = new Float32Array(total);
    for (let i = 0; i < total; i++) mono[i] = Math.sin((2 * Math.PI * freq * i) / inputRate);
    for (let offset = 0; offset < total; offset += 128) {
      r.push([mono.subarray(offset, Math.min(total, offset + 128))], (c) => chunks.push(c));
    }
    // 1 second at 16 kHz = 10 chunks of 1600 samples.
    expect(chunks).toHaveLength(10);
    // Count positive-going zero crossings across the 16 kHz output (~440 Hz).
    const all = new Float32Array(chunks.length * RECITATION_CHUNK_SAMPLES);
    chunks.forEach((c, idx) => all.set(c, idx * RECITATION_CHUNK_SAMPLES));
    let crossings = 0;
    for (let i = 1; i < all.length; i++) {
      if (all[i - 1]! <= 0 && all[i]! > 0) crossings++;
    }
    expect(Math.abs(crossings - freq)).toBeLessThanOrEqual(2);
  });

  it("passes 16 kHz mono straight through", () => {
    const r = new Pcm16kResampler(RECITATION_SAMPLE_RATE, 4);
    const chunks: Float32Array[] = [];
    r.push([new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8])], (c) => chunks.push(c));
    expect(chunks).toHaveLength(2);
    expect([...chunks[0]!].map((v) => Number(v.toFixed(1)))).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect([...chunks[1]!].map((v) => Number(v.toFixed(1)))).toEqual([0.5, 0.6, 0.7, 0.8]);
  });

  it("rejects invalid sample rates", () => {
    expect(() => new Pcm16kResampler(0)).toThrow(RangeError);
    expect(() => new Pcm16kResampler(-48_000)).toThrow(RangeError);
  });
});
