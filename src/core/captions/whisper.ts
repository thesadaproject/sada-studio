/**
 * The parts of Whisper around its network: sound to log-mel spectrogram, language shares, choice of the next token.
 * Same numbers as faster-whisper, which the thresholds of `language.ts` were measured with.
 */
import { RATE } from "./segmenter";
import type { LanguageShares } from "./language";

const FFT = 400;
const HOP = 160;
const BINS = FFT / 2 + 1;
export const MELS = 80;
/**
 * Whisper listens through a 30 s window whatever the length of the speech, and that costs nearly all the time of a
 * short utterance. Half of it: same text, half the work.
 */
export const WINDOW_FRAMES = (15 * RATE) / HOP;

export const SOT = 50_258;
export const EOT = 50_257;
export const TRANSCRIBE = 50_359;
export const NO_TIMESTAMPS = 50_363;
const FIRST_LANGUAGE = 50_259;
const LANGUAGES = 99;
export const LANGUAGE_TOKENS = { fr: FIRST_LANGUAGE + 6, ar: FIRST_LANGUAGE + 13 } as const;
/** First token that is a timestamp: none is wanted. */
const FIRST_TIMESTAMP = 50_364;

/** Symbols that are not speech (brackets, music notes…): the list published with the model. */
const SUPPRESSED = [
  1, 2, 7, 8, 9, 10, 14, 25, 26, 27, 28, 29, 31, 58, 59, 60, 61, 62,
  63, 90, 91, 92, 93, 359, 503, 522, 542, 873, 893, 902, 918, 922, 931, 1350, 1853, 1982,
  2460, 2627, 3246, 3253, 3268, 3536, 3846, 3961, 4183, 4667, 6585, 6647, 7273, 9061, 9383, 10428, 10929, 11938,
  12033, 12331, 12562, 13793, 14157, 14635, 15265, 15618, 16553, 16604, 18362, 18956, 20075, 21675, 22520, 26130, 26161, 26435,
  28279, 29464, 31650, 32302, 32470, 36865, 42863, 47425, 49870, 50254, 50258, 50358, 50359, 50360, 50361, 50362,
];
/** Never first: a blank, or nothing at all. */
const SUPPRESSED_FIRST = [220, EOT];

function melFilters(): Float32Array[] {
  // Slaney's scale: linear below 1 kHz, logarithmic above; each triangle of equal area.
  const step = 200 / 3;
  const logStep = Math.log(6.4) / 27;
  const top = 1000 / step + Math.log(RATE / 2 / 1000) / logStep;
  const hz = Array.from({ length: MELS + 2 }, (_, i) => {
    const mel = (top * i) / (MELS + 1);
    return mel < 1000 / step ? mel * step : 1000 * Math.exp(logStep * (mel - 1000 / step));
  });
  return Array.from({ length: MELS }, (_, m) => {
    const [low, mid, high] = [hz[m]!, hz[m + 1]!, hz[m + 2]!];
    return Float32Array.from({ length: BINS }, (_v, bin) => {
      const f = (bin * RATE) / FFT;
      return Math.max(0, Math.min((f - low) / (mid - low), (high - f) / (high - mid))) * (2 / (high - low));
    });
  });
}

const FILTERS = melFilters();
/** Only the bins a triangle covers. */
const SPANS = FILTERS.map((f) => [f.findIndex((v) => v > 0), f.findLastIndex((v) => v > 0) + 1] as const);
const HANN = Float64Array.from({ length: FFT }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT));
const COS = Float64Array.from({ length: FFT }, (_, i) => Math.cos((2 * Math.PI * i) / FFT));
const SIN = Float64Array.from({ length: FFT }, (_, i) => Math.sin((2 * Math.PI * i) / FFT));
const P = 16;
const Q = FFT / P;

/** Power spectrum of 400 real samples: 16 transforms of 25 points, then 25 of 16. */
function power(x: Float64Array, out: Float64Array, re: Float64Array, im: Float64Array): void {
  for (let p = 0; p < P; p++) {
    for (let k = 0; k < Q; k++) {
      let a = 0;
      let b = 0;
      for (let q = 0; q < Q; q++) {
        const t = (q * k * P) % FFT;
        const v = x[q * P + p]!;
        a += v * COS[t]!;
        b -= v * SIN[t]!;
      }
      re[p * Q + k] = a;
      im[p * Q + k] = b;
    }
  }
  for (let bin = 0; bin < BINS; bin++) {
    const k = bin % Q;
    let a = 0;
    let b = 0;
    for (let p = 0; p < P; p++) {
      const t = (p * bin) % FFT;
      const c = COS[t]!;
      const s = SIN[t]!;
      const r = re[p * Q + k]!;
      const i = im[p * Q + k]!;
      a += r * c + i * s;
      b += i * c - r * s;
    }
    out[bin] = a * a + b * b;
  }
}

/** `[80, WINDOW_FRAMES]`, silence after the end of the sound. */
export function logMel(pcm: Int16Array): Float32Array {
  const frames = Math.min(WINDOW_FRAMES, Math.floor((pcm.length + HOP) / HOP));
  const total = Math.floor((pcm.length + HOP) / HOP);
  const n = pcm.length + HOP;
  const sample = (i: number): number => {
    const j = i < 0 ? -i : i >= n ? 2 * n - 2 - i : i; // mirrored at both ends
    return j < pcm.length ? pcm[j]! / 32_768 : 0;
  };
  const out = new Float32Array(MELS * WINDOW_FRAMES);
  const x = new Float64Array(FFT);
  const spectrum = new Float64Array(BINS);
  const re = new Float64Array(FFT);
  const im = new Float64Array(FFT);
  let max = -Infinity;
  for (let t = 0; t < total; t++) {
    for (let i = 0; i < FFT; i++) x[i] = sample(t * HOP - FFT / 2 + i) * HANN[i]!;
    power(x, spectrum, re, im);
    for (let m = 0; m < MELS; m++) {
      const [from, to] = SPANS[m]!;
      const filter = FILTERS[m]!;
      let sum = 0;
      for (let bin = from; bin < to; bin++) sum += filter[bin]! * spectrum[bin]!;
      const v = Math.log10(Math.max(sum, 1e-10));
      if (v > max) max = v;
      if (t < frames) out[m * WINDOW_FRAMES + t] = v;
    }
  }
  for (let m = 0; m < MELS; m++) {
    for (let t = 0; t < frames; t++) {
      const at = m * WINDOW_FRAMES + t;
      out[at] = (Math.max(out[at]!, max - 8) + 4) / 4;
    }
  }
  return out;
}

/** Shares of Arabic and French among all the languages, from the scores that follow the first token. */
export function languageShares(logits: Float32Array): LanguageShares {
  const scores = logits.subarray(FIRST_LANGUAGE, FIRST_LANGUAGE + LANGUAGES);
  const max = scores.reduce((a, b) => Math.max(a, b), -Infinity);
  const sum = scores.reduce((a, b) => a + Math.exp(b - max), 0);
  const share = (token: number) => Math.exp(logits[token]! - max) / sum;
  return { ar: share(LANGUAGE_TOKENS.ar), fr: share(LANGUAGE_TOKENS.fr) };
}

/** The likeliest token among those allowed, and its log-probability. `logits` is modified. */
export function nextToken(logits: Float32Array, first: boolean): { token: number; logprob: number } {
  for (const id of SUPPRESSED) logits[id] = -Infinity;
  if (first) for (const id of SUPPRESSED_FIRST) logits[id] = -Infinity;
  logits.fill(-Infinity, FIRST_TIMESTAMP);
  let token = EOT;
  let max = -Infinity;
  for (let i = 0; i < logits.length; i++) {
    if (logits[i]! > max) {
      max = logits[i]!;
      token = i;
    }
  }
  let sum = 0;
  for (const v of logits) sum += Math.exp(v - max);
  return { token, logprob: -Math.log(sum) };
}

/** Reads the vocabulary file of the model: one `<base64 bytes> <number>` per line. */
export function readVocabulary(file: string): Map<number, Uint8Array> {
  const pieces = new Map<number, Uint8Array>();
  for (const line of file.split("\n")) {
    const space = line.lastIndexOf(" ");
    if (space <= 0) continue;
    const bytes = atob(line.slice(0, space).replace(/=+$/, "")); // the last piece is empty: written "="
    pieces.set(Number(line.slice(space + 1)), Uint8Array.from(bytes, (c) => c.charCodeAt(0)));
  }
  return pieces;
}

export function decodeTokens(pieces: ReadonlyMap<number, Uint8Array>, tokens: readonly number[]): string {
  const bytes = tokens.flatMap((t) => [...(pieces.get(t) ?? [])]);
  return new TextDecoder().decode(Uint8Array.from(bytes)).trim();
}
