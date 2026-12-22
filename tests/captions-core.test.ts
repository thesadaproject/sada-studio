import { describe, expect, it, vi } from "vitest";
import { levels, wordsOf, type Heard } from "../src/core/captions/heard";
import { BilingualRecogniser, EDGE_S, type LanguageShares } from "../src/core/captions/language";
import { llamaArchive, MODEL_FILES, nemoDescription } from "../src/core/captions/models";
import { parseReply, toWire, type HeardItem } from "../src/core/captions/protocol";
import { FRAME_SAMPLES, Framer, MAX_S, RATE, Segmenter, type Utterance } from "../src/core/captions/segmenter";
import { SlownessWatch } from "../src/core/captions/slowness";
import { captionsSupported, captionThreads } from "../src/core/captions/support";
import { decodeTokens, EOT, LANGUAGE_TOKENS, languageShares, logMel, MELS, nextToken, readVocabulary, WINDOW_FRAMES } from "../src/core/captions/whisper";

const frame = (level: number) => new Int16Array(FRAME_SAMPLES).fill(level);
const LOUD = 1000;

/** `[seconds, level]`…: level 0 is silence. */
function cut(sound: [number, number][], segmenter = new Segmenter((f) => f[0] !== 0)): Utterance[] {
  const out: Utterance[] = [];
  for (const [seconds, level] of sound) {
    for (let i = 0; i < Math.round((seconds * 1000) / 30); i++) {
      const u = segmenter.feed(frame(level));
      if (u) out.push(u);
    }
  }
  return out;
}

describe("cutting the speech into sentences", () => {
  it("ends a sentence on a pause, a short one only on a real pause", () => {
    const [long] = cut([[1, 0], [6, LOUD], [0.6, 0]]);
    expect(long!.start).toBeCloseTo(0.81, 1);
    expect(long!.end).toBeCloseTo(7.44, 1);
    expect(long!.pcm.length).toBe(Math.round((long!.end - long!.start) * RATE));
    expect(cut([[2, LOUD], [0.6, 0], [2, LOUD], [1, 0]])).toHaveLength(1);
    expect(cut([[2, LOUD], [1, 0], [2, LOUD], [1, 0]])).toHaveLength(2);
  });

  it("ignores a cough and a click", () => {
    expect(cut([[0.4, LOUD], [2, 0], [0.09, LOUD], [2, 0]])).toEqual([]);
  });

  it("cuts someone who never pauses at the quietest moment, and loses nothing", () => {
    const parts = cut([[9, LOUD], [0.15, 10], [8, LOUD], [1, 0]]);
    expect(parts).toHaveLength(2);
    expect(parts[0]!.end).toBeGreaterThan(9);
    expect(parts[0]!.end).toBeLessThan(9.2);
    expect(parts[1]!.start).toBeCloseTo(parts[0]!.end, 5);
    for (const p of parts) expect(p.end - p.start).toBeLessThanOrEqual(MAX_S + 0.05);
  });

  it("forgets the sentence begun when the microphone is cut; the clock goes on", () => {
    const s = new Segmenter((f) => f[0] !== 0);
    cut([[3, LOUD]], s);
    s.reset();
    const [u] = cut([[1.5, 0], [5, LOUD], [1, 0]], s);
    expect(u!.start).toBeGreaterThan(4);
  });

  it("makes 30 ms frames of any chunk size", () => {
    const frames: Int16Array[] = [];
    const framer = new Framer();
    for (let i = 0; i < 3; i++) framer.push(new Float32Array(1600).fill(i === 0 ? 2 : -0.5), (f) => frames.push(f));
    expect(frames).toHaveLength(10);
    expect([frames[0]![0], frames[9]![0]]).toEqual([32_767, -16_384]);
  });
});

describe("measures sent with a sentence", () => {
  it("gives one loudness per 50 ms", () => {
    expect(levels(new Int16Array(1700).fill(1000))).toEqual([60, 60]);
    expect(levels(new Int16Array(800))).toEqual([0]);
  });

  it("puts the pieces of words together, with their times", () => {
    expect(wordsOf(["▁بس", "م", " الله"], [0.1, 0.2, 1], 1.1)).toEqual([["بسم", 0.1, 0.45], ["الله", 1, 1.1]]);
  });
});

describe("which model listens", () => {
  const heard = (lang: "ar" | "fr", confidence: number | null = null): Heard => ({ text: lang, lang, sure: true, confidence, model: "", words: [["w", 0, 1]] });
  const whole = new Int16Array(10 * RATE);
  const edge = EDGE_S * RATE;

  function listen(shares: LanguageShares[], small: Heard | null = null) {
    const arabic = { recognise: vi.fn(async (_pcm: Int16Array) => heard("ar")) };
    const french = vi.fn(async () => ({ recognise: async () => small }));
    const ears = { languages: async () => shares.shift() ?? { ar: 0.9, fr: 0.01 } };
    return { arabic, french, recogniser: new BilingualRecogniser(arabic, ears, french) };
  }

  it("gives Arabic to the Arabic model, and never loads the other", async () => {
    const { arabic, french, recogniser } = listen([{ ar: 0.9, fr: 0.01 }]);
    expect(await recogniser.recognise({ pcm: whole })).toMatchObject({ lang: "ar", sure: true });
    expect(arabic.recognise).toHaveBeenCalledWith(whole);
    expect(french).not.toHaveBeenCalled();
  });

  it("is not sure of what hardly sounds like Arabic", async () => {
    expect(await listen([{ ar: 0.3, fr: 0.01 }]).recogniser.recognise({ pcm: whole })).toMatchObject({ sure: false });
  });

  it("gives French to the French model, loaded once", async () => {
    const { arabic, french, recogniser } = listen([{ ar: 0, fr: 0.97 }, { ar: 0, fr: 0.97 }], heard("fr", -0.9));
    expect(await recogniser.recognise({ pcm: whole })).toMatchObject({ lang: "fr" });
    await recogniser.recognise({ pcm: whole });
    expect(french).toHaveBeenCalledTimes(1);
    expect(arabic.recognise).not.toHaveBeenCalled();
  });

  it("shows nothing of a sentence that mixes both and that no model follows", async () => {
    const mixed = { ar: 0.4, fr: 0.5 };
    expect(await listen([mixed], heard("ar", -0.6)).recogniser.recognise({ pcm: whole })).toBeNull();
    expect(await listen([mixed], heard("ar", -0.2)).recogniser.recognise({ pcm: whole })).toMatchObject({ lang: "ar" });
    expect(await listen([mixed], null).recogniser.recognise({ pcm: whole })).toBeNull();
  });

  it("cuts out a French beginning or end, and places the words after it", async () => {
    const [ar, fr] = [{ ar: 0.9, fr: 0.01 }, { ar: 0.1, fr: 0.8 }];
    const first = listen([ar, fr, ar]);
    expect((await first.recogniser.recognise({ pcm: whole }))!.words).toEqual([["w", EDGE_S, EDGE_S + 1]]);
    expect(first.arabic.recognise.mock.calls[0]![0].length).toBe(whole.length - edge);
    const last = listen([ar, ar, fr]);
    expect((await last.recogniser.recognise({ pcm: whole }))!.words).toEqual([["w", 0, 1]]);
    expect(last.arabic.recognise.mock.calls[0]![0].length).toBe(whole.length - edge);
    expect(await listen([ar, fr, fr]).recogniser.recognise({ pcm: whole })).toBeNull();
  });

  it("tries the French model again after it could not be loaded", async () => {
    const fr = { ar: 0, fr: 0.97 };
    const load = vi.fn().mockRejectedValueOnce(new Error("memory")).mockResolvedValue({ recognise: async () => heard("fr") });
    const r = new BilingualRecogniser({ recognise: async () => null }, { languages: async () => fr }, load);
    await expect(r.recognise({ pcm: whole })).rejects.toThrow("memory");
    expect(await r.recognise({ pcm: whole })).toMatchObject({ lang: "fr" });
  });
});

describe("around the Whisper network", () => {
  it("places a pure tone in its band, and silence after the end", () => {
    const tone = Int16Array.from({ length: RATE }, (_, i) => 10_000 * Math.sin((2 * Math.PI * 1000 * i) / RATE));
    const mel = logMel(tone);
    expect(mel.length).toBe(MELS * WINDOW_FRAMES);
    const at = (t: number) => Array.from({ length: MELS }, (_, m) => mel[m * WINDOW_FRAMES + t]!);
    const bands = at(50);
    expect(bands.indexOf(Math.max(...bands))).toBe(26); // 1 kHz on Slaney's scale: 15 of the 45.2 mels, 81 steps
    expect(Math.max(...bands) - Math.min(...bands)).toBeCloseTo(2, 5); // 8 decades at most, divided by 4
    expect(at(200).every((v) => v === 0)).toBe(true);
  });

  it("reads the share of each language among languages only", () => {
    const logits = new Float32Array(51_865).fill(-20);
    logits[0] = 50; // a word: not a language
    logits[LANGUAGE_TOKENS.ar] = Math.log(3);
    logits[LANGUAGE_TOKENS.fr] = 0;
    const { ar, fr } = languageShares(logits);
    expect([ar, fr]).toEqual([expect.closeTo(0.75, 3), expect.closeTo(0.25, 3)]);
  });

  it("chooses the likeliest token, never a symbol, a timestamp, or silence at first", () => {
    const logits = () => {
      const l = new Float32Array(51_865).fill(-50);
      l[1] = 9; // a symbol
      l[50_400] = 8; // a timestamp
      l[EOT] = 5;
      l[300] = 4;
      return l;
    };
    expect(nextToken(logits(), true).token).toBe(300);
    expect(nextToken(logits(), false)).toEqual({ token: EOT, logprob: expect.closeTo(-Math.log(1 + Math.exp(-1)), 3) });
  });

  it("puts a letter cut between two pieces together again", () => {
    const b64 = (...bytes: number[]) => btoa(String.fromCharCode(...bytes));
    const pieces = readVocabulary(`${b64(0x20, 0xc3)} 0\n${b64(0xa9)} 1\n= 2\n`);
    expect(decodeTokens(pieces, [0, 1, 2, 99])).toBe("é");
  });
});

describe("talking with the server", () => {
  const item: HeardItem = { id: 1, text: "نص", lang: "ar", sure: true, confidence: -0.12345, model: "m", words: [["نص", 0.123, 0.456], ["x".repeat(61), 1, 2]], endedAt: 1_000, durationMs: 6200.4, levels: [41, 44] };

  it("writes a report as agreed", () => {
    expect(toWire({ run: "c0ffee00", n: 2, state: "local", heard: [item], translated: [{ id: 12, text: "…" }] }, 1_400.6)).toEqual({
      run: "c0ffee00",
      n: 2,
      state: "local",
      heard: [{ id: 1, text: "نص", lang: "ar", sure: true, age_ms: 401, duration_ms: 6200, levels: [41, 44], words: [["نص", 0.12, 0.46]], model: "m", confidence: -0.123 }],
      translated: [{ id: 12, text: "…" }],
    });
  });

  it("reads any answer without failing", () => {
    const good = { id: 3, text: "نص", prompt: "Translate…" };
    expect(parseReply({ wanted: true, warm: false, translate: [good, { id: "4", prompt: "p" }, { id: 5 }, null] })).toEqual({ kind: "ok", wanted: true, warm: false, translate: [good] });
    expect(parseReply(null)).toEqual({ kind: "ok", wanted: false, warm: false, translate: [] });
  });
});

describe("a computer that cannot keep up", () => {
  it("is not judged on one late sentence", () => {
    const w = new SlownessWatch();
    expect([9_000, 11_000, 0, 1_000].map((lag, i) => w.look(lag, i * 2_000))).toEqual([false, false, false, false]);
    expect(w.look(9_000, 70_000)).toBe(false);
  });

  it("is told apart by being late again and again", () => {
    const w = new SlownessWatch();
    const looks = [9_000, 10_000, 1_000, 9_000, 10_000, 8_000, 12_000].map((lag, i) => w.look(lag, i * 2_000));
    expect(looks).toEqual([false, false, false, false, false, false, true]);
  });
});

describe("which computers", () => {
  const pc = { platform: "win32", arch: "x64", cores: 8, memory: 7.8 * 1024 ** 3 };
  it("needs the programs, the memory and the cores", () => {
    expect(captionsSupported(pc)).toBe(true);
    expect(captionsSupported({ ...pc, memory: 4 * 1024 ** 3 })).toBe(false);
    expect(captionsSupported({ ...pc, cores: 2 })).toBe(false);
    expect(captionsSupported({ ...pc, platform: "darwin" })).toBe(false); // Intel Mac
    expect(llamaArchive("darwin", "x64")).toBeNull();
    for (const [platform, arch] of [["darwin", "arm64"], ["win32", "x64"], ["linux", "x64"]] as const) expect(llamaArchive(platform, arch)?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("leaves cores to the live", () => {
    expect([2, 4, 6, 12].map(captionThreads)).toEqual([1, 2, 4, 4]);
  });

  it("pins every file to a revision", () => {
    for (const f of Object.values(MODEL_FILES)) expect(f.url).toMatch(/\/resolve\/[0-9a-f]{40}\//);
  });

  it("describes the Arabic model the way sherpa-onnx reads it", () => {
    const bytes = nemoDescription();
    expect(bytes.length).toBe(155);
    expect(bytes.slice(0, 2)).toEqual(Uint8Array.of(0x72, 18)); // field 14, "vocab_size" and "1024"
    expect(new TextDecoder().decode(bytes)).toContain("EncDecHybridRNNTCTCBPEModel");
  });
});
