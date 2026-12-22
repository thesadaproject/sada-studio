/**
 * Which model writes an utterance down (`BilingualRecogniser` of the server's `sada/captions/asr.py`). The Arabic model
 * writes Arabic letters whatever it hears: given French, it produces words that mean nothing. A small Whisper therefore
 * tells the language first, a better one decides when there is any French in it, and what neither follows shows nothing.
 */
import type { Heard } from "./heard";
import { RATE, type Utterance } from "./segmenter";

/** Below this share of Arabic + French, the utterance is neither, or is not speech. */
export const MIN_LANGUAGE = 0.12;
/** Share of French below which an utterance is Arabic. Between it and 0.9 is a sentence that mixes both. */
export const MIN_FRENCH = 0.045;
/** Share of Arabic below which the Arabic model may be writing down a noise. */
export const MIN_ARABIC = 0.6;
/** Both languages in one utterance, and neither model follows it. */
export const MIN_MIXED_LOGPROB = -0.42;
/** Looked at on their own: a speaker changes language without a pause. */
export const EDGE_S = 3.5;
export const MIN_FRENCH_EDGE = 0.6;

export interface LanguageShares {
  ar: number;
  fr: number;
}

export interface Ears {
  languages(pcm: Int16Array): Promise<LanguageShares>;
}
export interface Recogniser {
  recognise(pcm: Int16Array): Promise<Heard | null>;
}

export class BilingualRecogniser {
  private loaded: Promise<Recogniser> | null = null;

  /** `french` is loaded the first time it is needed. */
  constructor(
    private readonly arabic: Recogniser,
    private readonly ears: Ears,
    private readonly french: () => Promise<Recogniser>,
  ) {}

  async recognise({ pcm }: Pick<Utterance, "pcm">): Promise<Heard | null> {
    const spoken = await this.ears.languages(pcm);
    if (spoken.fr < MIN_FRENCH) {
      const kept = await this.withoutFrenchEdges(pcm);
      const heard = kept && (await this.arabic.recognise(kept.pcm));
      if (!heard) return null;
      const words = kept.late ? heard.words.map(([w, s, e]): Heard["words"][number] => [w, s + kept.late, e + kept.late]) : heard.words;
      return { ...heard, words, sure: spoken.ar >= MIN_ARABIC };
    }
    this.loaded ??= this.french().catch((e: unknown) => {
      this.loaded = null;
      throw e;
    });
    const heard = await (await this.loaded).recognise(pcm);
    if (!heard || heard.lang === "fr") return heard;
    return (heard.confidence ?? -Infinity) >= MIN_MIXED_LOGPROB ? this.arabic.recognise(pcm) : null;
  }

  /** The utterance less its first or last seconds when they are French. The words lost there would be nonsense. */
  private async withoutFrenchEdges(pcm: Int16Array): Promise<{ pcm: Int16Array; late: number } | null> {
    const size = EDGE_S * RATE;
    if (pcm.length < 2 * size) return { pcm, late: 0 };
    const first = (await this.ears.languages(pcm.subarray(0, size))).fr >= MIN_FRENCH_EDGE;
    const last = (await this.ears.languages(pcm.subarray(-size))).fr >= MIN_FRENCH_EDGE;
    if (first && last) return null;
    if (first) return { pcm: pcm.subarray(size), late: EDGE_S };
    return { pcm: last ? pcm.subarray(0, -size) : pcm, late: 0 };
  }
}
