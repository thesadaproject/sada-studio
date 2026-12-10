/**
 * Geometry of the on-air Quran subtitle (1280×720 base, scaled by height/720). Pure: text widths come from an injected
 * `measure`. The whole ayah is laid out once; the recited word only picks which page is shown, so nothing moves from
 * one word to the next.
 *
 * - Arabic: right to left, lines balanced, at most two shown. A longer ayah is turned two lines at a time (the last
 *   page keeps two lines, so the panel keeps its height).
 * - French: at most two lines. It is cut where the Arabic pages are cut (by proportion of the words, preferably at a
 *   punctuation mark) and, when a part is still too long, cut again and turned as the recitation advances: all of the
 *   translation is shown, none of it is lost to an ellipsis.
 */
import { ayahMarker, displayWord } from "../recitation/quran-text";
import type { FontSpec, Measure, Scale } from "./overlay-layout";

export interface SubtitleContent {
  /** The ayah's words as the server gives them. */
  words: string[];
  ayah: number;
  /** French translation, `null` to show the Arabic alone. */
  fr: string | null;
  /** "Sourate An-Najm · 53:3" */
  tag: string;
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface SubtitleWord {
  /** 0-based index in the ayah. */
  index: number;
  text: string;
  /** Right edge: the word is drawn leftwards from it. */
  right: number;
  width: number;
}

export interface ArabicLine {
  words: SubtitleWord[];
  /** The ayah number, after the last word (never alone on a line). */
  marker: { text: string; right: number; width: number } | null;
  baseline: number;
}

export interface FrenchLine {
  text: string;
  baseline: number;
}

export interface SubtitleLayout {
  box: Box;
  radius: number;
  border: number;
  tag: { text: string; font: FontSpec; cx: number; cy: number; w: number; h: number };
  arabicFont: FontSpec;
  /** Distance between the baselines of two Arabic lines. */
  arabicLineHeight: number;
  /** The lines shown on each Arabic page (at most two). */
  pages: ArabicLine[][];
  pageOfWord: number[];
  french: { font: FontSpec; x: number; pages: FrenchLine[][]; pageOfWord: number[] } | null;
}

export const SUBTITLE = {
  arabicSize: 38,
  arabicLine: 72,
  /**
   * From the top of an Arabic line to its baseline. Measured over every word of the Quran, Amiri Quran rises 1.33 em
   * and goes 0.71 em below the baseline in 99 % of them (tall marks, deep letters).
   */
  arabicBaseline: 48,
  wordGap: 0.32,
  frenchSize: 22,
  frenchLine: 28,
  frenchBaseline: 21,
  frenchGap: 4,
  tagSize: 18,
  tagHeight: 30,
  padX: 28,
  padTop: 18,
  padBottom: 12,
  minWidth: 520,
  /** From each side of the picture: the mobile apps cover the corners and the bottom. */
  sideMargin: 96,
} as const;

/** Greedy line filling: indexes of the items on each line. An item wider than a line gets one to itself. */
export function breakLines(widths: readonly number[], gap: number, maxW: number): number[][] {
  const lines: number[][] = [];
  let used = 0;
  widths.forEach((w, i) => {
    const line = lines[lines.length - 1];
    if (line && used + gap + w <= maxW) {
      line.push(i);
      used += gap + w;
    } else {
      lines.push([i]);
      used = w;
    }
  });
  return lines;
}

/** As many lines as `breakLines`, of lengths as even as possible (no lonely last word). */
export function balancedLines(widths: readonly number[], gap: number, maxW: number): number[][] {
  const count = breakLines(widths, gap, maxW).length;
  if (count < 2) return breakLines(widths, gap, maxW);
  let lo = 0;
  let hi = maxW;
  while (hi - lo > 1) {
    const mid = (lo + hi) / 2;
    if (breakLines(widths, gap, mid).length > count) lo = mid;
    else hi = mid;
  }
  return breakLines(widths, gap, hi);
}

/** First of the two lines shown for page `page` (lines `2p`, `2p + 1`) of `total` lines. */
export function pageStart(page: number, total: number): number {
  return Math.max(0, Math.min(page * 2, total - 2));
}

/**
 * Where to cut `tokens[from, to)` at the given shares (0..1) of its length: at the nearest word boundary, or at a
 * punctuation mark close to it. Returns the boundaries, `from` and `to` included.
 */
export function cutPoints(tokens: readonly string[], from: number, to: number, shares: readonly number[]): number[] {
  const at: number[] = [0];
  for (let i = from; i < to; i++) at.push(at[at.length - 1]! + tokens[i]!.length + 1);
  const total = at[at.length - 1]!;
  const cuts = [from];
  for (const share of shares) {
    const target = share * total;
    let best = from;
    let bestScore = Infinity;
    for (let i = from; i <= to; i++) {
      const distance = Math.abs(at[i - from]! - target);
      // A punctuation mark is worth about twenty characters of imprecision.
      const score = distance - (i > from && /[.,;:!?»)\]-]$/.test(tokens[i - 1]!) ? 20 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    }
    cuts.push(Math.max(best, cuts[cuts.length - 1]!));
  }
  cuts.push(to);
  return cuts;
}

/** The French pages, and the page of each Arabic word. `groups`: the Arabic words of each Arabic page. */
function frenchPages(
  fr: string,
  groups: readonly { first: number; count: number }[],
  wordCount: number,
  measure: (text: string) => number,
  maxW: number,
): { pages: string[][]; pageOfWord: number[] } {
  const tokens = fr.split(/\s+/).filter(Boolean);
  const gap = measure(" ");
  const widths = tokens.map(measure);
  const outer = cutPoints(tokens, 0, tokens.length, groups.slice(1).map((g) => g.first / wordCount));
  const pages: string[][] = [];
  const pageOfWord: number[] = [];
  const wrap = (from: number, to: number): string[] => {
    const part = tokens.slice(from, to);
    const w = widths.slice(from, to);
    // The ellipses saying "continued" are part of what must fit.
    if (from > 0) {
      part.unshift("…");
      w.unshift(measure("…"));
    }
    if (to < tokens.length) {
      part.push("…");
      w.push(measure("…"));
    }
    return balancedLines(w, gap, maxW).map((line) => line.map((i) => part[i]!).join(" "));
  };
  groups.forEach((group, g) => {
    const from = outer[g]!;
    const to = outer[g + 1]!;
    let parts: string[][] = [];
    let n = Math.max(1, Math.ceil(wrap(from, to).length / 2));
    for (; ; n++) {
      const cuts = cutPoints(tokens, from, to, Array.from({ length: n - 1 }, (_, i) => (i + 1) / n));
      parts = cuts.slice(1).flatMap((end, i) => (end > cuts[i]! ? [wrap(cuts[i]!, end)] : []));
      if (parts.every((p) => p.length <= 2) || n >= to - from) break;
    }
    // A very short translation against a long ayah: the page keeps the text before it.
    if (!parts.length) parts = [pages[pages.length - 1] ?? []];
    const first = pages.length;
    pages.push(...parts.map((p) => p.slice(0, 2)));
    for (let i = 0; i < group.count; i++) {
      pageOfWord.push(first + Math.min(parts.length - 1, Math.floor(((i + 0.5) / group.count) * parts.length)));
    }
  });
  return { pages, pageOfWord };
}

/** Lays out one ayah centred, its bottom at `y1`, no wider than `maxW`. */
export function subtitleLayout(sc: Scale, content: SubtitleContent, y1: number, maxW: number, measure: Measure): SubtitleLayout {
  const { px, W } = sc;
  const S = SUBTITLE;
  const arabicFont: FontSpec = { family: "quran", weight: 400, size: px(S.arabicSize) };
  const frenchFont: FontSpec = { family: "sans", weight: 400, size: px(S.frenchSize) };
  const tagFont: FontSpec = { family: "sans", weight: 600, size: px(S.tagSize) };
  const padX = px(S.padX);
  const inner = maxW - 2 * padX;

  const words = content.words.map(displayWord);
  const markerText = ayahMarker(content.ayah);
  const gap = Math.round(arabicFont.size * S.wordGap);
  const wordWidths = words.map((w) => measure(w, arabicFont));
  const markerWidth = measure(markerText, arabicFont);
  const unitWidths = wordWidths.map((w, i) => (i === words.length - 1 ? w + gap + markerWidth : w));
  const lines = balancedLines(unitWidths, gap, inner);
  const lineWidths = lines.map((l) => l.reduce((sum, i) => sum + unitWidths[i]!, (l.length - 1) * gap));
  const pageCount = Math.ceil(lines.length / 2);
  const groups = Array.from({ length: pageCount }, (_, p) => {
    const own = lines.slice(p * 2, p * 2 + 2).flat();
    return { first: own[0]!, count: own.length };
  });
  const pageOfWord = groups.flatMap((g, p) => Array.from({ length: g.count }, () => p));

  const fr = content.fr?.trim() ? frenchPages(content.fr, groups, words.length, (t) => measure(t, frenchFont), inner) : null;
  const frWidth = fr ? Math.max(0, ...fr.pages.flat().map((t) => measure(t, frenchFont))) : 0;
  const frLines = fr ? Math.max(0, ...fr.pages.map((p) => p.length)) : 0;

  const tagHeight = px(S.tagHeight);
  const tagWidth = Math.ceil(measure(content.tag, tagFont)) + px(36);
  const width = Math.min(maxW, Math.max(px(S.minWidth), tagWidth + 2 * padX, Math.ceil(Math.max(frWidth, ...lineWidths)) + 2 * padX));
  const arabicLineHeight = px(S.arabicLine);
  const arLines = Math.min(2, lines.length);
  const frHeight = frLines ? px(S.frenchGap) + frLines * px(S.frenchLine) : 0;
  const height = px(S.padTop) + arLines * arabicLineHeight + frHeight + px(S.padBottom);
  const x0 = Math.round((W - width) / 2);
  const y0 = y1 - height;
  const cx = x0 + width / 2;
  const arTop = y0 + px(S.padTop);

  const pages = Array.from({ length: pageCount }, (_, p) => {
    const start = pageStart(p, lines.length);
    return lines.slice(start, start + 2).map((line, row): ArabicLine => {
      let right = Math.round(cx + lineWidths[start + row]! / 2);
      const placed = line.map((i): SubtitleWord => {
        const word = { index: i, text: words[i]!, right, width: wordWidths[i]! };
        right -= wordWidths[i]! + gap;
        return word;
      });
      const marker = line.includes(words.length - 1) ? { text: markerText, right, width: markerWidth } : null;
      return { words: placed, marker, baseline: arTop + row * arabicLineHeight + px(S.arabicBaseline) };
    });
  });

  const frTop = arTop + arLines * arabicLineHeight + px(S.frenchGap);
  return {
    box: { x0, y0, x1: x0 + width, y1 },
    radius: px(10),
    border: Math.max(1, px(1.5)),
    tag: { text: content.tag, font: tagFont, cx, cy: y0, w: tagWidth, h: tagHeight },
    arabicFont,
    arabicLineHeight,
    pages,
    pageOfWord,
    french: fr
      ? {
          font: frenchFont,
          x: cx,
          // A page with fewer lines than the tallest one is centred in the room kept for it.
          pages: fr.pages.map((p) =>
            p.map((text, row) => ({ text, baseline: frTop + ((frLines - p.length) * px(S.frenchLine)) / 2 + row * px(S.frenchLine) + px(S.frenchBaseline) })),
          ),
          pageOfWord: fr.pageOfWord,
        }
      : null,
  };
}

/**
 * The subtitle above `y1`, narrowed (it stays centred) when it would run into one of the `avoid` rectangles (the QR
 * card in a bottom corner).
 */
export function placeSubtitle(sc: Scale, content: SubtitleContent, y1: number, avoid: readonly Box[], measure: Measure): SubtitleLayout {
  const { px, W } = sc;
  const maxW = W - 2 * px(SUBTITLE.sideMargin);
  const layout = subtitleLayout(sc, content, y1, maxW, measure);
  const gap = px(16);
  const top = (l: SubtitleLayout) => l.box.y0 - l.tag.h / 2;
  let allowed = maxW;
  for (const a of avoid) {
    const overlaps = a.y1 > top(layout) && a.y0 < y1 && a.x1 > layout.box.x0 - gap && a.x0 < layout.box.x1 + gap;
    if (!overlaps) continue;
    const half = a.x0 + a.x1 > W ? a.x0 - gap - W / 2 : W / 2 - a.x1 - gap;
    allowed = Math.min(allowed, Math.floor(2 * half));
  }
  return allowed < maxW ? subtitleLayout(sc, content, y1, Math.max(px(SUBTITLE.minWidth), allowed), measure) : layout;
}

/** The pages shown while word `word` (1-based) is recited. */
export function pagesAt(layout: SubtitleLayout, word: number): { active: number; page: number; frenchPage: number } {
  const active = Math.max(0, Math.min(layout.pageOfWord.length - 1, word - 1));
  return { active, page: layout.pageOfWord[active]!, frenchPage: layout.french?.pageOfWord[active] ?? 0 };
}
