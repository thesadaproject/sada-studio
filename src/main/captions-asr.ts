/**
 * The recognisers of the captions, on the processor (no Electron import). `onnxruntime-node` runs Whisper, whose
 * language shares and scores sherpa-onnx does not give; sherpa-onnx runs the Arabic model.
 */
// Loaded before sherpa-onnx, always: on Windows both bring an `onnxruntime.dll`, the first one loaded serves the two,
// and only this one, the newer, can (a runtime accepts programs built for an older one).
import { InferenceSession, Tensor } from "onnxruntime-node";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OfflineRecognizer } from "sherpa-onnx-node";
import { wordsOf, type Heard } from "../core/captions/heard";
import { BilingualRecogniser, MIN_LANGUAGE, type Ears, type LanguageShares, type Recogniser } from "../core/captions/language";
import { MODEL_FILES } from "../core/captions/models";
import { RATE } from "../core/captions/segmenter";
import { decodeTokens, EOT, LANGUAGE_TOKENS, languageShares, logMel, MELS, NO_TIMESTAMPS, nextToken, readVocabulary, SOT, TRANSCRIBE, WINDOW_FRAMES } from "../core/captions/whisper";

const MAX_TOKENS = 160;
/** Longest text the decoder can hold. */
const CONTEXT = 448;

type Tensors = Record<string, Tensor>;

const toFloat = (pcm: Int16Array) => Float32Array.from(pcm, (v) => v / 32_768);

class Whisper {
  private constructor(
    private readonly encoder: InferenceSession,
    private readonly decoder: InferenceSession,
    /** Of the decoder: layers and width. */
    private readonly layers: number,
    private readonly width: number,
  ) {}

  static async load(encoder: string, decoder: string, threads: number, layers: number, width: number): Promise<Whisper> {
    const options = { intraOpNumThreads: threads, interOpNumThreads: 1 };
    return new Whisper(await InferenceSession.create(encoder, options), await InferenceSession.create(decoder, options), layers, width);
  }

  async listen(pcm: Int16Array): Promise<Tensors> {
    return (await this.encoder.run({ mel: new Tensor("float32", logMel(pcm), [1, MELS, WINDOW_FRAMES]) })) as Tensors;
  }

  /** Scores of what follows `tokens`, and the state to go on from there. */
  async read(sound: Tensors, tokens: readonly number[], offset: number, state: Tensors | null): Promise<{ logits: Float32Array; state: Tensors }> {
    const empty = () => new Tensor("float32", new Float32Array(this.layers * CONTEXT * this.width), [this.layers, 1, CONTEXT, this.width]);
    const out = (await this.decoder.run({
      tokens: new Tensor("int64", BigInt64Array.from(tokens, BigInt), [1, tokens.length]),
      in_n_layer_self_k_cache: state?.out_n_layer_self_k_cache ?? empty(),
      in_n_layer_self_v_cache: state?.out_n_layer_self_v_cache ?? empty(),
      n_layer_cross_k: sound.n_layer_cross_k!,
      n_layer_cross_v: sound.n_layer_cross_v!,
      offset: new Tensor("int64", BigInt64Array.of(BigInt(offset)), [1]),
    })) as Tensors;
    const all = out.logits!.data as Float32Array;
    return { logits: all.slice(-all.length / tokens.length), state: out };
  }

  async languages(sound: Tensors): Promise<LanguageShares> {
    return languageShares((await this.read(sound, [SOT], 0, null)).logits);
  }
}

/** Only tells the language. */
class WhisperEars implements Ears {
  constructor(private readonly model: Whisper) {}

  async languages(pcm: Int16Array): Promise<LanguageShares> {
    return this.model.languages(await this.model.listen(pcm));
  }
}

class WhisperRecogniser implements Recogniser {
  constructor(
    private readonly model: Whisper,
    private readonly pieces: ReadonlyMap<number, Uint8Array>,
    private readonly name: string,
  ) {}

  async recognise(pcm: Int16Array): Promise<Heard | null> {
    const sound = await this.model.listen(pcm);
    const spoken = await this.model.languages(sound);
    if (spoken.ar + spoken.fr < MIN_LANGUAGE) return null;
    const lang = spoken.fr > spoken.ar ? "fr" : "ar";
    const prompt = [SOT, LANGUAGE_TOKENS[lang], TRANSCRIBE, NO_TIMESTAMPS];
    const said: number[] = [];
    let total = 0;
    let offset = prompt.length;
    let step = await this.model.read(sound, prompt, 0, null);
    for (;;) {
      const { token, logprob } = nextToken(step.logits, said.length === 0);
      total += logprob;
      if (token === EOT) break;
      said.push(token);
      if (said.length >= MAX_TOKENS) break;
      step = await this.model.read(sound, [token], offset++, step.state);
    }
    const text = decodeTokens(this.pieces, said);
    return text ? { text, lang, sure: true, confidence: total / said.length, model: this.name, words: [] } : null;
  }
}

/** A NeMo CTC model. It only knows Arabic. */
class ArabicRecogniser implements Recogniser {
  private constructor(
    private readonly model: OfflineRecognizer,
    private readonly name: string,
  ) {}

  static async load(model: string, tokens: string, threads: number, name: string): Promise<ArabicRecogniser> {
    const { OfflineRecognizer } = (await import("sherpa-onnx-node")).default;
    return new ArabicRecogniser(await OfflineRecognizer.createAsync({ modelConfig: { nemoCtc: { model }, tokens, numThreads: threads } }), name);
  }

  async recognise(pcm: Int16Array): Promise<Heard | null> {
    const stream = this.model.createStream();
    stream.acceptWaveform({ samples: toFloat(pcm), sampleRate: RATE });
    const { text, tokens, timestamps } = await this.model.decodeAsync(stream);
    if (!text.trim()) return null;
    return { text: text.trim(), lang: "ar", sure: true, confidence: null, model: this.name, words: wordsOf(tokens, timestamps, pcm.length / RATE) };
  }
}

const modelName = (path: string) => path.split("/")[0]!;

export async function loadRecogniser(folder: string, threads: number): Promise<BilingualRecogniser> {
  const at = (file: keyof typeof MODEL_FILES) => join(folder, MODEL_FILES[file].path);
  const ears = new WhisperEars(await Whisper.load(at("tinyEncoder"), at("tinyDecoder"), threads, 4, 384));
  const arabic = await ArabicRecogniser.load(at("arabic"), at("arabicTokens"), threads, modelName(MODEL_FILES.arabic.path));
  return new BilingualRecogniser(arabic, ears, async () => {
    const model = await Whisper.load(at("smallEncoder"), at("smallDecoder"), threads, 12, 768);
    return new WhisperRecogniser(model, readVocabulary(readFileSync(at("smallTokens"), "utf8")), modelName(MODEL_FILES.smallEncoder.path));
  });
}
