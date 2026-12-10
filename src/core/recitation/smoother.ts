/**
 * Pure smoothing state machine for live Quran recitation tracking (no Electron or DOM imports).
 *
 * Rules validated against real mosque recordings:
 * 1. Accept a position only when `state === "locked"` and `confidence >= minConfidence` (0.55).
 * 2. Switching to a different surah requires `surahChangeConsecutive` (2) consecutive qualifying events (~1.5 s).
 * 3. Within the same surah, a forward/backward jump greater than `maxImmediateAyahJump` (2) ayahs must persist
 *    for at least `largeJumpPersistMs` (4 s) before being shown (guards against mutashabihat false jumps).
 * 4. Hide the banner after `silenceHideMs` (10 s) with no word progression (during ruku/sujud/du'a, Tilawa stops
 *    emitting events rather than transitioning to `lost`).
 */
import { getSurah } from "./surahs";
import type { RecitationBest, RecitationPositionEvent, VersePosition } from "./types";

export interface SmootherThresholds {
  /** Minimum Tilawa confidence to qualify a locked event. */
  readonly minConfidence: number;
  /** Number of consecutive qualifying events required before changing surah. */
  readonly surahChangeConsecutive: number;
  /** Maximum intra-surah ayah delta accepted immediately (strictly greater triggers persistence check). */
  readonly maxImmediateAyahJump: number;
  /** Persistence duration (ms) required for a large intra-surah ayah jump (mutashabihat). */
  readonly largeJumpPersistMs: number;
  /** Duration (ms) without word progression before hiding the displayed verse (ruku/sujud/du'a). */
  readonly silenceHideMs: number;
}

export const SMOOTHER_THRESHOLDS: SmootherThresholds = {
  minConfidence: 0.55,
  surahChangeConsecutive: 2,
  maxImmediateAyahJump: 2,
  largeJumpPersistMs: 4_000,
  silenceHideMs: 10_000,
};

interface WordCursor {
  surah: number;
  ayah: number;
  word: number;
}

interface PendingSurah {
  surah: number;
  count: number;
}

interface PendingJump {
  surah: number;
  lastAyah: number;
  startedAtMs: number;
}

function sameWord(a: WordCursor | null, b: RecitationBest): boolean {
  return a !== null && a.surah === b.surah && a.ayah === b.ayah && a.word === b.word;
}

function isValidBest(best: RecitationBest | null, minConfidence: number): best is RecitationBest {
  if (!best) return false;
  if (!Number.isFinite(best.confidence) || best.confidence < minConfidence) return false;
  const surah = getSurah(best.surah);
  if (!surah) return false;
  return Number.isInteger(best.ayah) && best.ayah >= 1 && best.ayah <= surah.ayahs;
}

export class RecitationSmoother {
  private readonly cfg: SmootherThresholds;
  private current: VersePosition | null = null;
  private lastWord: WordCursor | null = null;
  private lastProgressAtMs: number | null = null;
  private pendingSurah: PendingSurah | null = null;
  private pendingJump: PendingJump | null = null;

  constructor(thresholds: Partial<SmootherThresholds> = {}) {
    this.cfg = { ...SMOOTHER_THRESHOLDS, ...thresholds };
  }

  /** Currently shown verse, or `null` when hidden. */
  get verse(): VersePosition | null {
    return this.current ? { surah: this.current.surah, ayah: this.current.ayah } : null;
  }

  reset(): void {
    this.current = null;
    this.lastWord = null;
    this.lastProgressAtMs = null;
    this.pendingSurah = null;
    this.pendingJump = null;
  }

  /** Checks the silence timeout at `nowMs` (call periodically while listening). Returns the verse to display. */
  tick(nowMs: number): VersePosition | null {
    if (this.current !== null && this.lastProgressAtMs !== null && nowMs - this.lastProgressAtMs >= this.cfg.silenceHideMs) {
      this.reset();
    }
    return this.verse;
  }

  /** Feeds one Tilawa position event at wall/session timestamp `nowMs` (defaults to `event.timeMs`). */
  push(event: RecitationPositionEvent, nowMs: number = event.timeMs): VersePosition | null {
    // Expire any stale banner before evaluating the incoming event (covers long ruku/sujud gaps).
    this.tick(nowMs);

    if (event.state !== "locked" || !isValidBest(event.best, this.cfg.minConfidence)) {
      return this.verse;
    }

    const best = event.best;

    // Initial lock (or re-lock after ruku/sujud silence hide): show immediately.
    if (this.current === null) {
      this.accept(best, nowMs);
      return this.verse;
    }

    // Surah change: require N consecutive qualifying events in the new surah.
    if (best.surah !== this.current.surah) {
      this.pendingJump = null;
      if (this.pendingSurah && this.pendingSurah.surah === best.surah) {
        this.pendingSurah.count += 1;
      } else {
        this.pendingSurah = { surah: best.surah, count: 1 };
      }
      if (this.pendingSurah.count >= this.cfg.surahChangeConsecutive) {
        this.accept(best, nowMs);
      }
      return this.verse;
    }

    // Same surah: any pending surah switch was not consecutive.
    this.pendingSurah = null;

    const delta = Math.abs(best.ayah - this.current.ayah);
    if (delta <= this.cfg.maxImmediateAyahJump) {
      this.pendingJump = null;
      this.updatePosition(best, nowMs);
      return this.verse;
    }

    // Intra-surah jump > 2 ayahs (mutashabihat guard): must persist >= 4 s in the new passage.
    if (this.pendingJump && this.pendingJump.surah === best.surah && Math.abs(best.ayah - this.pendingJump.lastAyah) <= this.cfg.maxImmediateAyahJump) {
      this.pendingJump.lastAyah = best.ayah;
      if (nowMs - this.pendingJump.startedAtMs >= this.cfg.largeJumpPersistMs) {
        this.accept(best, nowMs);
      }
    } else {
      this.pendingJump = { surah: best.surah, lastAyah: best.ayah, startedAtMs: nowMs };
    }

    return this.verse;
  }

  private accept(best: RecitationBest, nowMs: number): void {
    this.pendingSurah = null;
    this.pendingJump = null;
    this.current = { surah: best.surah, ayah: best.ayah };
    this.lastWord = { surah: best.surah, ayah: best.ayah, word: best.word };
    this.lastProgressAtMs = nowMs;
  }

  private updatePosition(best: RecitationBest, nowMs: number): void {
    const progressed = !sameWord(this.lastWord, best);
    this.current = { surah: best.surah, ayah: best.ayah };
    if (progressed) {
      this.lastWord = { surah: best.surah, ayah: best.ayah, word: best.word };
      this.lastProgressAtMs = nowMs;
    }
  }
}
