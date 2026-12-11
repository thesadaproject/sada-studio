/**
 * Draws the live overlays (logo medallion, free banner, QR card, and the Quran verse on its own layer) into offscreen canvases, with the geometry of
 * `overlay-layout.ts` (the engine's). Redrawn only when the state, the logo, the size or the fonts change; the
 * compositor then lays the canvas over each frame with one `drawImage`.
 */
import type { LiveOverlays } from "../api/types";
import { t } from "../messages";
import { getSurah } from "../recitation/surahs";
import type { VerseCue, VersePosition } from "../recitation/types";
import {
  GOLD,
  layoutOverlays,
  IVORY,
  IVORY_DIM,
  LEAF,
  palette,
  PANEL_ALPHA,
  placeVerseBanner,
  QR_DARK,
  scaleFor,
  verseBottom,
  type BannerLayout,
  type FontSpec,
  type MedallionLayout,
  type OverlayLayout,
  type QrCardLayout,
  type Rgb,
  type TextLayout,
  type VerseOverlayContent,
} from "./overlay-layout";
import { encodeQr, type QrMatrix } from "./qr";
import { SubtitleAnimator, wordLight, type Highlight, type Page, type SubtitleScene } from "./subtitle-animation";
import { placeSubtitle, type Box, type SubtitleLayout } from "./subtitle-layout";

/** Formats a detected surah/ayah into the Arabic title and localized line drawn on the compact verse banner. */
export function formatVerseOverlay(pos: VersePosition): VerseOverlayContent | null {
  const surah = getSurah(pos.surah);
  if (!surah) return null;
  return {
    arabic: surah.arabic,
    subtitle: t("verse.banner", { surah: surah.transliteration, ayah: pos.ayah }),
  };
}

/** What the verse layer shows: the subtitle of the recited ayah, or the compact banner when the text is not there. */
export type VerseContent =
  | ({ kind: "compact" } & VerseOverlayContent)
  | { kind: "subtitle"; ayah: number; word: number; words: string[]; fr: string | null; tag: string };

/**
 * The content of a cue. `quranFont`: whether Amiri Quran is loaded; until then nothing is drawn (the Uthmani text in a
 * stand-in face would be wrong), and if it cannot be loaded the compact banner is.
 */
export function verseContent(cue: VerseCue, quranFont: "loading" | "ready" | "failed"): VerseContent | null {
  const ayah = cue.text?.surah === cue.surah ? cue.text.ayahs[cue.ayah - 1] : undefined;
  if (ayah && quranFont !== "failed") {
    if (quranFont === "loading") return null;
    return {
      kind: "subtitle",
      ayah: cue.ayah,
      word: cue.word,
      words: ayah.words,
      fr: cue.translation === "ar_fr" ? ayah.fr : null,
      tag: t("verse.tag", { surah: cue.text!.nameTranslit, ref: `${cue.surah}:${cue.ayah}` }),
    };
  }
  const compact = formatVerseOverlay(cue);
  return compact ? { kind: "compact", ...compact } : null;
}

/** The application's own fonts (EB Garamond for titles, Source Sans 3 for text), as the engine's; Arabic falls back. */
export const FONT_FAMILIES: Record<FontSpec["family"], string> = {
  serif: '"EB Garamond", "Amiri", "Noto Naskh Arabic", "Geeza Pro", Georgia, serif',
  sans: '"Source Sans 3 Variable", "Source Sans 3", "Noto Naskh Arabic", "Geeza Pro", "Segoe UI", Arial, sans-serif',
  quran: '"Amiri Quran", "Amiri", "Noto Naskh Arabic", "Geeza Pro", serif',
};
export const cssFont = (f: FontSpec) => `${f.weight} ${f.size}px ${FONT_FAMILIES[f.family]}`;
/** The faces to load before the first drawing (fontsource registers them lazily). */
export const OVERLAY_FONTS = [cssFont({ family: "serif", weight: 600, size: 40 }), cssFont({ family: "sans", weight: 600, size: 24 }), cssFont({ family: "sans", weight: 400, size: 24 })];
/** Loaded with an Arabic sample, and awaited on its own: the subtitle is not drawn without it. */
export const QURAN_FONT = cssFont({ family: "quran", weight: 400, size: 38 });

const rgba = (c: Rgb, a = 1) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;

/** From colour `a` at opacity `alpha` towards the opaque colour `b`. */
const mixRgba = (a: Rgb, alpha: number, b: Rgb, t: number) =>
  rgba([0, 1, 2].map((i) => Math.round(a[i]! + (b[i]! - a[i]!) * t)) as unknown as Rgb, alpha + (1 - alpha) * t);

type Ctx = CanvasRenderingContext2D;

export class OverlayPainter {
  readonly canvas: HTMLCanvasElement;
  /** Separate layer for the verse (subtitle or compact banner), faded in and out by the compositor. */
  readonly verseCanvas: HTMLCanvasElement;
  private readonly ctx: Ctx;
  private readonly verseCtx: Ctx;
  private key = "";
  private empty = true;
  private verseEmpty = true;
  private qr: { url: string; matrix: QrMatrix } | null = null;
  private emblem: HTMLCanvasElement | null = null;
  private emblemKey = "";
  /** What the verse is placed around, from the last `update`. */
  private around: Pick<OverlayLayout, "banner" | "qr"> = { banner: null, qr: null };
  private panel: Rgb = palette().panel;
  private epoch = 0;
  private readonly animator = new SubtitleAnimator();
  private subtitle: { key: string; layout: SubtitleLayout } | null = null;
  /** What the verse layer holds, to redraw only when it changes. */
  private verseKey = "";
  private verseDirty = null as Box | null;

  constructor() {
    this.canvas = document.createElement("canvas");
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas context unavailable");
    this.ctx = ctx;

    this.verseCanvas = document.createElement("canvas");
    const verseCtx = this.verseCanvas.getContext("2d");
    if (!verseCtx) throw new Error("2D canvas context unavailable");
    this.verseCtx = verseCtx;
  }

  /** True when nothing is drawn on the main overlay canvas (logo, banner, QR). */
  get isEmpty(): boolean {
    return this.empty;
  }

  /** True when nothing is drawn on the verse layer. */
  get isVerseEmpty(): boolean {
    return this.verseEmpty;
  }

  /**
   * Redraws the main layer if anything changed. `logoKey` identifies the logo picture (its ETag), `epoch` anything else
   * that invalidates the drawing (fonts loaded).
   */
  update(o: LiveOverlays, W: number, H: number, logo: CanvasImageSource | null, logoKey: string, darkGreen: string | undefined, epoch: number): void {
    const key = JSON.stringify([o, W, H, logo ? logoKey : "", darkGreen ?? "", epoch]);
    if (key === this.key) return;
    this.key = key;
    const c = this.canvas;
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    } else {
      this.ctx.clearRect(0, 0, W, H);
    }
    const layout = layoutOverlays(o, W, H, (text, font) => this.measure(text, font), (url) => this.qrMatrix(url).size);
    this.empty = !layout.logo && !layout.banner && !layout.qr;
    this.around = { banner: layout.banner, qr: layout.qr };
    const pal = palette(darkGreen);
    this.panel = pal.panel;
    this.epoch = epoch;
    this.paint(layout, logo, pal);
  }

  /**
   * Draws the verse layer for the picture at `nowMs`, placed around what the last `update` drew. Called on every frame:
   * it redraws only when the content changes or while an animation runs.
   */
  verse(content: VerseContent | null, nowMs: number): void {
    const c = this.verseCanvas;
    const W = this.canvas.width;
    const H = this.canvas.height;
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
      this.verseKey = "";
      this.verseDirty = null;
      this.animator.reset();
    }
    if (!content) {
      if (!this.verseEmpty) this.clearVerse();
      this.verseEmpty = true;
      this.verseKey = "";
      this.animator.reset();
      return;
    }
    const sc = scaleFor(W, H);
    const { banner, qr } = this.around;
    const place = [W, H, this.epoch, this.panel, banner?.y0, qr && [qr.x, qr.y, qr.w, qr.h]];
    const measure = (text: string, font: FontSpec) => this.measure(text, font);

    if (content.kind === "compact") {
      this.animator.reset();
      const key = JSON.stringify([content.arabic, content.subtitle, place]);
      if (key === this.verseKey) return;
      this.verseKey = key;
      this.clearVerse();
      const layout = placeVerseBanner(sc, content, this.around, measure);
      this.verseEmpty = !layout;
      if (!layout) return;
      this.banner(this.verseCtx, layout, this.panel);
      this.verseDirty = { x0: 0, y0: layout.y0, x1: W, y1: layout.y1 };
      return;
    }

    const layoutKey = JSON.stringify([content.words, content.ayah, content.fr, content.tag, place]);
    if (this.subtitle?.key !== layoutKey) {
      const avoid = qr ? [{ x0: qr.x, y0: qr.y, x1: qr.x + qr.w, y1: qr.y + qr.h }] : [];
      this.subtitle = { key: layoutKey, layout: placeSubtitle(sc, content, verseBottom(sc, banner), avoid, measure) };
    }
    const scene = this.animator.step(this.subtitle.layout, content.word, nowMs);
    // At rest the picture depends only on the layout and the word.
    const key = scene.moving ? "" : `${content.word}|${layoutKey}`;
    if (key !== "" && key === this.verseKey) return;
    this.verseKey = key;
    this.clearVerse();
    this.verseDirty = this.paintSubtitle(scene, this.subtitle.layout);
    this.verseEmpty = false;
  }

  private clearVerse(): void {
    const d = this.verseDirty;
    // Room for the shadow around what was drawn.
    const m = Math.ceil(this.verseCanvas.height * 0.07);
    if (d) this.verseCtx.clearRect(0, d.y0 - m, this.verseCanvas.width, d.y1 - d.y0 + 2 * m);
    this.verseDirty = null;
  }

  /** The panel (as the QR card: mosque green, gold rim), the surah tag astride its top edge, then the texts. */
  private paintSubtitle(scene: SubtitleScene, layout: SubtitleLayout): Box {
    const ctx = this.verseCtx;
    const { x0, y0, x1, y1 } = scene.box;
    const { radius, border } = layout;
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.43)";
    ctx.shadowBlur = radius * 2;
    ctx.shadowOffsetY = Math.round(radius * 0.4);
    ctx.fillStyle = rgba(this.panel, PANEL_ALPHA);
    ctx.beginPath();
    ctx.roundRect(x0, y0, x1 - x0, y1 - y0, radius);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = rgba(GOLD, 0.7);
    ctx.lineWidth = border;
    ctx.beginPath();
    ctx.roundRect(x0 + border / 2, y0 + border / 2, x1 - x0 - border, y1 - y0 - border, Math.max(0, radius - border / 2));
    ctx.stroke();

    // The texts never leave the panel while it changes size.
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.clip();
    for (const a of scene.arabic) this.arabicPage(a.value, a.alpha, a.highlight);
    for (const f of scene.french) {
      const french = f.value.layout.french;
      if (!french) continue;
      ctx.globalAlpha = f.alpha;
      for (const line of french.pages[f.value.page] ?? []) {
        this.text(ctx, { text: line.text, font: french.font, x: french.x, y: line.baseline, anchor: "mm", color: IVORY_DIM }, true);
      }
    }
    ctx.restore();

    const { tag } = layout;
    const cy = y0;
    ctx.fillStyle = rgba(this.panel);
    ctx.strokeStyle = rgba(GOLD);
    ctx.lineWidth = border;
    ctx.beginPath();
    ctx.roundRect(tag.cx - tag.w / 2, cy - tag.h / 2, tag.w, tag.h, tag.h / 2);
    ctx.fill();
    ctx.stroke();
    for (const t of scene.tag) {
      ctx.globalAlpha = t.alpha;
      this.text(ctx, { text: t.value.tag.text, font: t.value.tag.font, x: t.value.tag.cx, y: cy, anchor: "mm", color: IVORY });
    }
    ctx.globalAlpha = 1;
    return { x0, y0: y0 - tag.h, x1, y1 };
  }

  /** One page of Arabic. Every word has its place whatever its state: only colours change. */
  private arabicPage({ layout, page }: Page, alpha: number, highlight: Highlight): void {
    const ctx = this.verseCtx;
    const size = layout.arabicFont.size;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = cssFont(layout.arabicFont);
    ctx.direction = "rtl";
    ctx.textAlign = "right";
    ctx.textBaseline = "alphabetic";
    for (const line of layout.pages[page] ?? []) {
      for (const word of line.words) {
        const { lit, past } = wordLight(highlight, word.index);
        if (lit > 0) {
          const pad = size * 0.14;
          ctx.fillStyle = rgba(LEAF, 0.2 * lit);
          ctx.beginPath();
          ctx.roundRect(word.right - word.width - pad, line.baseline - size * 1.08, word.width + 2 * pad, size * 1.62, size * 0.26);
          ctx.fill();
        }
        ctx.fillStyle = mixRgba(IVORY, 1 - 0.38 * past, LEAF, lit);
        ctx.fillText(word.text, word.right, line.baseline);
      }
      if (line.marker) {
        ctx.fillStyle = rgba(LEAF);
        ctx.fillText(line.marker.text, line.marker.right, line.baseline);
      }
    }
    ctx.restore();
  }

  private measure(text: string, font: FontSpec): number {
    const f = cssFont(font);
    if (this.ctx.font !== f) this.ctx.font = f;
    return this.ctx.measureText(text).width;
  }

  private qrMatrix(url: string): QrMatrix {
    if (this.qr?.url !== url) this.qr = { url, matrix: encodeQr(url, "L") };
    return this.qr.matrix;
  }

  private paint(l: OverlayLayout, logo: CanvasImageSource | null, pal: ReturnType<typeof palette>): void {
    const ctx = this.ctx;
    // Same order as render_overlays: logo, banner, QR. The verse lives on its own layer (see `verse`).
    if (l.logo) this.medallion(ctx, l.logo, logo, pal);
    if (l.banner) this.banner(ctx, l.banner, pal.panel);
    if (l.qr) this.qrCard(ctx, l.qr, this.qrMatrix(l.qr.url), pal.panel);
  }

  private medallion(ctx: Ctx, m: MedallionLayout, logo: CanvasImageSource | null, pal: ReturnType<typeof palette>): void {
    const r = m.d / 2;
    const cx = m.x + m.margin + r;
    const cy = m.y + m.margin + r;
    ctx.save();
    // Pillow's GaussianBlur(radius) is a standard deviation; the canvas blur is twice it.
    ctx.shadowColor = "rgba(0, 0, 0, 0.47)";
    ctx.shadowBlur = m.shadowBlur * 2;
    ctx.shadowOffsetY = m.shadowDy;
    ctx.fillStyle = rgba(GOLD);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(cx, cy, r - m.ring, 0, Math.PI * 2);
    ctx.fill();
    const ix = m.x + m.margin + m.ring + m.pad;
    const iy = m.y + m.margin + m.ring + m.pad;
    if (logo) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(ix + m.inner / 2, iy + m.inner / 2, m.inner / 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(logo, ix, iy, m.inner, m.inner);
      ctx.restore();
    } else {
      ctx.drawImage(this.emblemOf(m.inner, pal), ix, iy);
    }
  }

  /** `_emblem`: the neutral crescent and star shown while the mosque has no logo. */
  private emblemOf(size: number, pal: ReturnType<typeof palette>): HTMLCanvasElement {
    const key = `${size}|${pal.dark.join(",")}`;
    if (this.emblem && this.emblemKey === key) return this.emblem;
    const c = (this.emblem ??= document.createElement("canvas"));
    c.width = size;
    c.height = size;
    this.emblemKey = key;
    const g = c.getContext("2d")!;
    const s = size;
    g.clearRect(0, 0, s, s);
    g.save();
    g.beginPath();
    g.arc(s / 2, s / 2, s / 2, 0, Math.PI * 2);
    g.clip();
    g.fillStyle = rgba(pal.pale);
    g.fillRect(0, 0, s, s);
    // Crescent: a disc of radius 0.58 s in the mosque green, bitten by the same disc shifted up-right.
    g.fillStyle = rgba(pal.dark);
    g.beginPath();
    g.arc(s / 2, s / 2, s * 0.58, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = rgba(pal.pale);
    g.beginPath();
    g.arc(s * 0.7, s * 0.3, s * 0.58, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = rgba(GOLD);
    const sx = s * 0.66;
    const sy = s * 0.36;
    const e = s * 0.085;
    for (const pts of [
      [sx, sy - e, sx + e * 0.45, sy, sx, sy + e, sx - e * 0.45, sy],
      [sx - e * 0.8, sy, sx, sy - e * 0.42, sx + e * 0.8, sy, sx, sy + e * 0.42],
    ]) {
      g.beginPath();
      g.moveTo(pts[0]!, pts[1]!);
      for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i]!, pts[i + 1]!);
      g.closePath();
      g.fill();
    }
    g.restore();
    return c;
  }

  private banner(ctx: Ctx, b: BannerLayout, panel: Rgb): void {
    const w = b.x1 - b.x0 + 1;
    const h = b.y1 - b.y0 + 1;
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.43)";
    ctx.shadowBlur = b.shadowBlur * 2;
    ctx.shadowOffsetY = b.shadowDy;
    ctx.fillStyle = rgba(panel, PANEL_ALPHA);
    ctx.beginPath();
    ctx.roundRect(b.x0, b.y0, w, h, [0, b.radius, b.radius, 0]);
    ctx.fill();
    ctx.restore();
    ctx.fillStyle = rgba(GOLD);
    ctx.fillRect(b.x0, b.y0, b.bar, h);
    this.text(ctx, b.title);
    if (b.sub) this.text(ctx, b.sub);
  }

  private qrCard(ctx: Ctx, q: QrCardLayout, code: QrMatrix, panel: Rgb): void {
    ctx.save();
    ctx.translate(q.x, q.y);
    ctx.fillStyle = rgba(panel, PANEL_ALPHA);
    ctx.beginPath();
    ctx.roundRect(0, 0, q.w, q.h, q.radius);
    ctx.fill();
    ctx.strokeStyle = rgba(GOLD);
    ctx.lineWidth = q.border;
    ctx.beginPath();
    ctx.roundRect(q.border / 2, q.border / 2, q.w - q.border, q.h - q.border, Math.max(0, q.radius - q.border / 2));
    ctx.stroke();
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.roundRect(q.pad, q.pad, q.qrPx, q.qrPx, q.innerRadius);
    ctx.fill();
    ctx.fillStyle = rgba(QR_DARK);
    const n = code.size;
    for (let row = 0; row < n; row++) {
      const y = q.pad + (row + q.quiet) * q.cell;
      for (let col = 0; col < n; col++) {
        if (code.isDark(row, col)) ctx.fillRect(q.pad + (col + q.quiet) * q.cell, y, q.cell, q.cell);
      }
    }
    if (q.label) this.text(ctx, q.label);
    ctx.restore();
  }

  /** Pillow anchors: `l`/`m` horizontally, `s` (baseline) or `m` (halfway between ascender and descender). */
  private text(ctx: Ctx, t: TextLayout, onBaseline = false): void {
    ctx.font = cssFont(t.font);
    ctx.fillStyle = rgba(t.color);
    ctx.textAlign = t.anchor[0] === "m" ? "center" : "left";
    ctx.textBaseline = "alphabetic";
    let y = t.y;
    if (t.anchor[1] === "m" && !onBaseline) {
      const m = ctx.measureText(t.text);
      y += (m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2;
    }
    ctx.fillText(t.text, t.x, y);
  }
}
