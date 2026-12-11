/**
 * Timing of the on-air subtitle (pure): the panel glides from one size to the next, a text that changes fades out then
 * the new one fades in (two Arabic texts are never on top of each other), and the highlight slides from word to word.
 */
import { easeInOut } from "./logic";
import { pagesAt, type Box, type SubtitleLayout } from "./subtitle-layout";

export const SUBTITLE_FADE_MS = 320;
export const SUBTITLE_WORD_MS = 180;

/** A value that replaced another at `since`. */
export interface Change<T> {
  key: string;
  to: T;
  from: T | null;
  since: number;
}

/**
 * The change towards `to`. Interrupted before its middle, the value that was leaving goes on leaving; after it, the one
 * that had come in leaves in turn.
 */
export function advance<T>(held: Change<T> | null, key: string, to: T, now: number, duration: number): Change<T> {
  if (!held) return { key, to, from: null, since: now - duration };
  if (held.key === key) return held.to === to ? held : { ...held, to };
  if (held.from !== null && now - held.since < duration / 2) return { key, to, from: held.from, since: held.since };
  return { key, to, from: held.to, since: now };
}

const progress = (c: Change<unknown>, now: number, duration: number) => Math.max(0, Math.min(1, (now - c.since) / duration));

export interface Faded<T> {
  value: T;
  alpha: number;
}

/** Fade through: the old value goes during the first half, the new one comes during the second. */
function fadeThrough<T>(c: Change<T>, now: number): Faded<T>[] {
  const t = progress(c, now, SUBTITLE_FADE_MS);
  const out: Faded<T>[] = [];
  if (c.from !== null && t < 0.5) out.push({ value: c.from, alpha: 1 - easeInOut(t * 2) });
  const alpha = c.from === null ? 1 : easeInOut(t * 2 - 1);
  if (alpha > 0) out.push({ value: c.to, alpha });
  return out;
}

export interface Page {
  layout: SubtitleLayout;
  page: number;
}

/** The highlight on its way from one word to another (0-based indexes); see `wordLight`. */
export interface Highlight {
  from: number | null;
  to: number;
  t: number;
}

export interface SubtitleScene {
  box: Box;
  tag: Faded<SubtitleLayout>[];
  /** Each page with its own highlight: a leaving ayah keeps the look it had. */
  arabic: (Faded<Page> & { highlight: Highlight })[];
  french: Faded<Page>[];
  /** Another frame is needed. */
  moving: boolean;
}

const sameBox = (a: Box, b: Box) => a.x0 === b.x0 && a.y0 === b.y0 && a.x1 === b.x1 && a.y1 === b.y1;
const lerpBox = (a: Box, b: Box, t: number): Box => ({
  x0: a.x0 + (b.x0 - a.x0) * t,
  y0: a.y0 + (b.y0 - a.y0) * t,
  x1: a.x1 + (b.x1 - a.x1) * t,
  y1: a.y1 + (b.y1 - a.y1) * t,
});

/** Holds what changes over time between two calls; one per painter. */
export class SubtitleAnimator {
  private box: Change<Box> | null = null;
  private tag: Change<SubtitleLayout> | null = null;
  private arabic: Change<Page> | null = null;
  private french: Change<Page> | null = null;
  private word: Change<number> | null = null;
  private ids = new WeakMap<SubtitleLayout, number>();
  /** The last word recited of each layout still on screen. */
  private lastWord = new WeakMap<SubtitleLayout, number>();
  private nextId = 0;

  reset(): void {
    this.box = this.tag = this.arabic = this.french = this.word = null;
  }

  /** The picture of the subtitle at `now`, with `word` (1-based) of `layout` being recited. */
  step(layout: SubtitleLayout, word: number, now: number): SubtitleScene {
    let id = this.ids.get(layout);
    if (id === undefined) this.ids.set(layout, (id = ++this.nextId));
    const at = pagesAt(layout, word);
    const held = this.box;
    // The panel leaves from where it is now, not from where it was heading.
    if (held && !sameBox(held.to, layout.box)) {
      this.box = { key: String(id), to: layout.box, from: this.boxAt(held, now), since: now };
    } else if (!held) {
      this.box = { key: String(id), to: layout.box, from: null, since: now };
    }
    this.tag = advance(this.tag, layout.tag.text, layout, now, SUBTITLE_FADE_MS);
    this.arabic = advance(this.arabic, `${id}:${at.page}`, this.pageOf(this.arabic, `${id}:${at.page}`, layout, at.page), now, SUBTITLE_FADE_MS);
    this.french = advance(this.french, `${id}:${at.frenchPage}`, this.pageOf(this.french, `${id}:${at.frenchPage}`, layout, at.frenchPage), now, SUBTITLE_FADE_MS);
    // Another ayah: the highlight starts on its word instead of sliding from the previous ayah's.
    const sameAyah = this.word?.key.startsWith(`${id}:`);
    this.word = advance(sameAyah ? this.word : null, `${id}:${at.active}`, at.active, now, SUBTITLE_WORD_MS);

    const t = progress(this.word, now, SUBTITLE_WORD_MS);
    const highlight = { from: this.word.from, to: this.word.to, t: this.word.from === null ? 1 : easeInOut(t) };
    this.lastWord.set(layout, at.active);
    const frozen = (l: SubtitleLayout): Highlight => ({ from: null, to: this.lastWord.get(l) ?? 0, t: 1 });
    const fading = (c: Change<unknown>) => c.from !== null && now - c.since < SUBTITLE_FADE_MS;
    return {
      box: this.boxAt(this.box!, now),
      tag: fadeThrough(this.tag, now),
      arabic: fadeThrough(this.arabic, now).map((a) => ({ ...a, highlight: a.value.layout === layout ? highlight : frozen(a.value.layout) })),
      french: fadeThrough(this.french, now),
      moving: fading(this.box!) || fading(this.tag) || fading(this.arabic) || fading(this.french) || highlight.t < 1,
    };
  }

  private boxAt(c: Change<Box>, now: number): Box {
    return c.from === null ? c.to : lerpBox(c.from, c.to, easeInOut(progress(c, now, SUBTITLE_FADE_MS)));
  }

  private pageOf(held: Change<Page> | null, key: string, layout: SubtitleLayout, page: number): Page {
    return held?.key === key ? held.to : { layout, page };
  }
}

/** Light of the word `index` and whether it was recited, for a highlight. */
export function wordLight(h: Highlight, index: number): { lit: number; past: number } {
  const lit = (index === h.to ? h.t : 0) + (index === h.from ? 1 - h.t : 0);
  const pastTo = index < h.to ? 1 : 0;
  const pastFrom = h.from === null ? pastTo : index < h.from ? 1 : 0;
  return { lit: Math.min(1, lit), past: pastFrom + (pastTo - pastFrom) * h.t };
}
