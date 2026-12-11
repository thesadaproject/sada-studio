import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { Pcm16kResampler, RECITATION_CHUNK_SAMPLES } from "../src/core/recitation/resampler";

interface Processor {
  port: { onmessage: ((e: { data: unknown }) => void) | null };
  process(inputs: Float32Array[][]): boolean;
}

/** Runs the file that ships (`public/recitation-worklet.js`) with a stand-in for the AudioWorklet global scope. */
function load(sampleRate: number) {
  const chunks: Float32Array[] = [];
  let Registered: (new () => Processor) | null = null;
  class AudioWorkletProcessor {
    port = { onmessage: null, postMessage: (chunk: Float32Array) => void chunks.push(chunk.slice()) };
  }
  runInNewContext(readFileSync(new URL("../src/renderer/public/recitation-worklet.js", import.meta.url), "utf8"), {
    sampleRate,
    AudioWorkletProcessor,
    Float32Array,
    registerProcessor: (name: string, ctor: new () => Processor) => {
      expect(name).toBe("sada-recitation-processor");
      Registered = ctor;
    },
  });
  return { processor: new Registered!(), chunks };
}

const tone = (length: number, rate: number, freq: number, gain: number) => Float32Array.from({ length }, (_, i) => gain * Math.sin((2 * Math.PI * freq * i) / rate));

describe("recitation-worklet.js", () => {
  it.each([48_000, 44_100, 16_000])("emits the same 16 kHz chunks as the reference resampler from %i Hz stereo", (rate) => {
    const { processor, chunks } = load(rate);
    const reference = new Pcm16kResampler(rate);
    const expected: Float32Array[] = [];
    const left = tone(rate, rate, 440, 0.8);
    const right = tone(rate, rate, 880, 0.4);
    for (let at = 0; at < rate; at += 128) {
      const quantum = [left.subarray(at, at + 128), right.subarray(at, at + 128)];
      expect(processor.process([quantum])).toBe(true);
      reference.push(quantum, (c) => expected.push(c.slice()));
    }
    expect(chunks).toHaveLength(10);
    expect(chunks.every((c) => c.length === RECITATION_CHUNK_SAMPLES)).toBe(true);
    expect(chunks).toHaveLength(expected.length);
    chunks.forEach((c, i) => expect(Array.from(c)).toEqual(Array.from(expected[i]!)));
  });

  it("emits nothing while muted and starts a clean chunk afterwards", () => {
    const { processor, chunks } = load(16_000);
    processor.process([[new Float32Array(1000).fill(0.5)]]);
    processor.port.onmessage!({ data: { muted: true } });
    processor.process([[new Float32Array(5000).fill(0.5)]]);
    expect(chunks).toHaveLength(0);
    processor.port.onmessage!({ data: { muted: false } });
    processor.process([[new Float32Array(RECITATION_CHUNK_SAMPLES).fill(0.25)]]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.every((v) => v === 0.25)).toBe(true);
  });
});
