/** What was heard in one utterance, and the measures that go with it. */
import { RATE } from "./segmenter";

export type CaptionLanguage = "ar" | "fr";
/** Word, start and end in seconds from the start of the utterance. */
export type HeardWord = [string, number, number];

export interface Heard {
  text: string;
  lang: CaptionLanguage;
  /** False: it does not sound like Arabic speech (a chanted call to prayer, an echo, a noise). */
  sure: boolean;
  /** Mean log-probability of the words, when the model gives one. */
  confidence: number | null;
  model: string;
  words: HeardWord[];
}

/** One value per 50 ms: with it the server finds the exact place of an utterance in the recording. */
const LEVEL_SAMPLES = RATE * 0.05;

/** Loudness in dB (`sada/captions/draft.py`). */
export function levels(pcm: Int16Array): number[] {
  const out: number[] = [];
  for (let at = 0; at + LEVEL_SAMPLES <= pcm.length; at += LEVEL_SAMPLES) {
    let sum = 0;
    for (let i = at; i < at + LEVEL_SAMPLES; i++) sum += pcm[i]! * pcm[i]!;
    out.push(Math.round(20 * Math.log10(Math.sqrt(sum / LEVEL_SAMPLES) + 1)));
  }
  return out;
}

const OPENS_WORD = /^[ \u2581]/;
const EDGES = /^[ \u2581]+|[ \u2581]+$/g;

/** Words with their times, from the pieces of a CTC model (a piece that opens a word starts with a space). */
export function wordsOf(tokens: readonly string[], times: readonly number[], seconds: number): HeardWord[] {
  const words: HeardWord[] = [];
  for (let i = 0; i < Math.min(tokens.length, times.length); i++) {
    const token = tokens[i]!;
    const at = times[i]!;
    const last = words.at(-1);
    if (!last || OPENS_WORD.test(token)) {
      words.push([token.replace(EDGES, ""), at, at]);
    } else {
      last[0] += token;
      last[2] = at;
    }
  }
  return words
    .map(([w, s, e], i): HeardWord => [w, s, Math.max(s, Math.min(e + 0.25, words[i + 1]?.[1] ?? seconds))])
    .filter(([w]) => w !== "");
}
