import { describe, expect, it } from "vitest";
import { t } from "../src/core/messages";
import { layoutOverlays, scaleFor, type Measure } from "../src/core/program/overlay-layout";
import { verseContent } from "../src/core/program/overlay-painter";
import { SubtitleAnimator, SUBTITLE_FADE_MS, SUBTITLE_WORD_MS, wordLight } from "../src/core/program/subtitle-animation";
import { balancedLines, breakLines, cutPoints, pageStart, pagesAt, placeSubtitle, SUBTITLE, subtitleLayout, type SubtitleContent } from "../src/core/program/subtitle-layout";

/** Deterministic text width: half the font size per character. */
const measure: Measure = (text, font) => Array.from(text).length * font.size * 0.5;
const sc = scaleFor(1280, 720);
const MAX_W = 1280 - 2 * 96;

/** `n` distinct words of six characters: 114 px each at 38 px. */
const words = (n: number) => Array.from({ length: n }, (_, i) => `w${String(i).padStart(5, "0")}`);
const content = (n: number, fr: string | null = null): SubtitleContent => ({ words: words(n), ayah: 3, fr, tag: "Sourate An-Najm · 53:3" });
const french = (n: number) => Array.from({ length: n }, (_, i) => `mot${i}${i % 9 === 8 ? ";" : ""}`).join(" ");
const layout = (c: SubtitleContent) => subtitleLayout(sc, c, 674, MAX_W, measure);

describe("line breaking and paging", () => {
  it("fills lines greedily, then evens them out without adding one", () => {
    const widths = [40, 40, 40, 40, 40];
    expect(breakLines(widths, 10, 190)).toEqual([[0, 1, 2, 3], [4]]);
    expect(balancedLines(widths, 10, 190)).toEqual([[0, 1, 2], [3, 4]]);
  });

  it("gives an over-wide item a line of its own", () => {
    expect(breakLines([500, 20], 5, 100)).toEqual([[0], [1]]);
  });

  it("turns two lines at a time, the last page still holding two", () => {
    expect([0, 1, 2].map((p) => pageStart(p, 5))).toEqual([0, 2, 3]);
    expect(pageStart(0, 1)).toBe(0);
    expect([0, 1].map((p) => pageStart(p, 4))).toEqual([0, 2]);
  });

  it("cuts a translation at a punctuation mark close to the target", () => {
    const tokens = "aaaa bbbb cccc, dddd eeee ffff gggg hhhh".split(" ");
    expect(cutPoints(tokens, 0, tokens.length, [0.5])).toEqual([0, 3, 8]);
  });
});

describe("subtitle layout", () => {
  it("one line, right to left, the ayah number after the last word, centred above the bottom margin", () => {
    const l = layout(content(4));
    expect(l.pages).toHaveLength(1);
    const [line] = l.pages[0]!;
    const rights = line!.words.map((w) => w.right);
    expect(rights).toEqual([...rights].sort((a, b) => b - a));
    expect(line!.marker!.text).toBe("۝٣");
    expect(line!.marker!.right).toBeLessThan(line!.words.at(-1)!.right - line!.words.at(-1)!.width);
    expect(l.box.y1).toBe(674);
    expect(l.box.x0 + l.box.x1).toBe(1280);
    expect(l.box.x1 - l.box.x0).toBeGreaterThanOrEqual(SUBTITLE.minWidth);
  });

  it("never shows more than two lines, and every word is on the page it is looked up on", () => {
    const l = layout(content(130));
    expect(l.pages.length).toBeGreaterThan(2);
    for (const page of l.pages) expect(page.length).toBe(2);
    for (let word = 1; word <= 130; word++) {
      const { page } = pagesAt(l, word);
      expect(l.pages[page]!.flatMap((line) => line.words.map((w) => w.index))).toContain(word - 1);
    }
  });

  it("keeps the same page and the same places from one word to the next", () => {
    const l = layout(content(60));
    expect(pagesAt(l, 1).page).toBe(pagesAt(l, 2).page);
    // The words themselves are placed once for the ayah: the recited word is no input of the layout.
    expect(l).toEqual(layout(content(60)));
  });

  it("stays within the maximum width and applies the tanween fix", () => {
    const l = layout({ ...content(1), words: ["وَحْىٌۭ"] });
    expect(l.pages[0]![0]!.words[0]!.text).toBe("وَحْىࣱ");
    for (const line of layout(content(130)).pages.flat()) {
      expect(line.words[0]!.right).toBeLessThanOrEqual(1280 - 96);
      const last = line.marker ?? line.words.at(-1)!;
      expect(last.right - last.width).toBeGreaterThanOrEqual(96);
    }
  });

  it("clamps a word outside the ayah", () => {
    const l = layout(content(3));
    expect(pagesAt(l, 99).active).toBe(2);
    expect(pagesAt(l, 0).active).toBe(0);
  });

  it("has no French part without a translation", () => {
    expect(layout(content(4)).french).toBeNull();
    expect(layout(content(4, "   ")).french).toBeNull();
  });

  it("shows all of a long translation, two lines at a time, in step with the words", () => {
    const fr = french(240);
    const l = layout(content(130, fr));
    const f = l.french!;
    for (const page of f.pages) expect(page.length).toBeLessThanOrEqual(2);
    const shown = f.pages.map((p) => p.map((line) => line.text).join(" ").replaceAll("…", "").trim()).join(" ");
    expect(shown.split(/\s+/)).toEqual(fr.split(" "));
    const order = Array.from({ length: 130 }, (_, i) => pagesAt(l, i + 1).frenchPage);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBe(0);
    expect(order.at(-1)).toBe(f.pages.length - 1);
    // The translation turns with the Arabic page (and possibly inside it), never keeping a page across it.
    for (let word = 1; word < 130; word++) {
      if (pagesAt(l, word).page !== pagesAt(l, word + 1).page) expect(pagesAt(l, word).frenchPage).not.toBe(pagesAt(l, word + 1).frenchPage);
    }
  });

  it("scales with the picture height", () => {
    const l = subtitleLayout(scaleFor(1920, 1080), content(4), 1011, 1920 - 288, measure);
    expect(l.arabicFont.size).toBe(57);
    expect(l.arabicLineHeight).toBe(108);
  });

  it("narrows, still centred, beside a QR card in a bottom corner", () => {
    const qr = { x0: 1075, y0: 485, x1: 1240, y1: 680 };
    const free = placeSubtitle(sc, content(60), 674, [], measure);
    const beside = placeSubtitle(sc, content(60), 674, [qr], measure);
    expect(free.box.x1).toBeGreaterThan(qr.x0);
    expect(beside.box.x1).toBeLessThanOrEqual(qr.x0 - 16);
    expect(beside.box.x0 + beside.box.x1).toBe(1280);
    const left = placeSubtitle(sc, content(60), 674, [{ x0: 40, y0: 485, x1: 205, y1: 680 }], measure);
    expect(left.box.x0).toBeGreaterThanOrEqual(205 + 16);
  });

  it("sits above the free banner", () => {
    const overlays = {
      qr: { visible: false, url: "", label: "", corner: "tr" as const },
      banner: { visible: true, title: "Collecte", subtitle: "Ce soir" },
      logo: { visible: false },
    };
    const { banner } = layoutOverlays(overlays, 1280, 720, measure, () => 25);
    const l = placeSubtitle(sc, content(4), banner!.y0 - 12, [], measure);
    expect(l.box.y1).toBeLessThan(banner!.y0);
  });
});

describe("subtitle animation", () => {
  const first = layout(content(60, french(80)));
  const next = layout({ ...content(4), tag: "Sourate An-Najm · 53:4" });

  it("appears at rest, then slides the highlight from word to word", () => {
    const a = new SubtitleAnimator();
    expect(a.step(first, 1, 1_000).moving).toBe(false);
    const mid = a.step(first, 2, 2_000);
    expect(mid.moving).toBe(true);
    const half = a.step(first, 2, 2_000 + SUBTITLE_WORD_MS / 2).arabic[0]!.highlight;
    expect(wordLight(half, 0).lit).toBeCloseTo(0.5);
    expect(wordLight(half, 1).lit).toBeCloseTo(0.5);
    const done = a.step(first, 2, 2_000 + SUBTITLE_WORD_MS);
    expect(done.moving).toBe(false);
    expect(wordLight(done.arabic[0]!.highlight, 0)).toEqual({ lit: 0, past: 1 });
    expect(wordLight(done.arabic[0]!.highlight, 1)).toEqual({ lit: 1, past: 0 });
    expect(wordLight(done.arabic[0]!.highlight, 2)).toEqual({ lit: 0, past: 0 });
  });

  it("fades the old ayah out before the new one comes in, the panel gliding between", () => {
    const a = new SubtitleAnimator();
    a.step(first, 3, 1_000);
    a.step(next, 1, 2_000);
    const early = a.step(next, 1, 2_000 + SUBTITLE_FADE_MS / 4);
    expect(early.arabic.map((p) => p.value.layout)).toEqual([first]);
    // The leaving ayah keeps the look it had.
    expect(early.arabic[0]!.highlight.to).toBe(2);
    expect(early.box.y0).toBeGreaterThan(first.box.y0);
    expect(early.box.y0).toBeLessThan(next.box.y0);
    const late = a.step(next, 1, 2_000 + (SUBTITLE_FADE_MS * 3) / 4);
    expect(late.arabic.map((p) => p.value.layout)).toEqual([next]);
    const done = a.step(next, 1, 2_000 + SUBTITLE_FADE_MS);
    expect(done.box).toEqual(next.box);
    expect(done.arabic).toMatchObject([{ alpha: 1 }]);
    expect(done.moving).toBe(false);
  });

  it("turns a page without touching the panel", () => {
    const a = new SubtitleAnimator();
    a.step(first, 1, 1_000);
    const turned = a.step(first, 60, 2_000);
    expect(turned.moving).toBe(true);
    expect(turned.box).toEqual(first.box);
    expect(turned.arabic[0]!.value.page).toBe(0);
    expect(a.step(first, 60, 2_000 + SUBTITLE_FADE_MS).arabic[0]!.value.page).toBe(first.pages.length - 1);
  });
});

describe("verse content", () => {
  const text = { surah: 53, nameAr: "النجم", nameTranslit: "An-Najm", ayahs: [{ words: ["a", "b"], fr: "Par l'étoile" }] };
  const cue = { surah: 53, ayah: 1, word: 2, text, translation: "ar_fr" as const };

  it("is the subtitle when the text is there, with the French only if the mosque wants it", () => {
    expect(verseContent(cue, "ready")).toEqual({ kind: "subtitle", ayah: 1, word: 2, words: ["a", "b"], fr: "Par l'étoile", tag: t("verse.tag", { surah: "An-Najm", ref: "53:1" }) });
    expect(verseContent({ ...cue, translation: "ar" }, "ready")).toMatchObject({ kind: "subtitle", fr: null });
  });

  it("falls back to the compact banner without the text, the ayah or the font", () => {
    expect(verseContent({ ...cue, text: null }, "ready")).toMatchObject({ kind: "compact", subtitle: t("verse.banner", { surah: "An-Najm", ayah: 1 }) });
    expect(verseContent({ ...cue, ayah: 2 }, "ready")).toMatchObject({ kind: "compact" });
    expect(verseContent(cue, "failed")).toMatchObject({ kind: "compact" });
  });

  it("draws nothing while the Quran font loads", () => {
    expect(verseContent(cue, "loading")).toBeNull();
  });
});
