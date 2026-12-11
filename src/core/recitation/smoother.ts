/**
 * Pure smoothing state machine for live Quran recitation tracking (no Electron or DOM imports).
 *
 * Rules validated against real mosque recordings:
 * 1. Accept a position only when `state === "locked"` and `confidence >= minConfidence` (0.55).
 * 2. Switching to a different surah requires `surahChangeConsecutive` (2) consecutive qualifying events, at least
 *    `minEventSpacingMs` (500 ms) apart so two events of one inference window never count twice.
 * 3. Within the same surah, a forward/backward jump greater than `maxImmediateAyahJump` (2) ayahs must persist
 *    for at least `largeJumpPersistMs` (4 s) before being shown (guards against mutashabihat false jumps).
 * 4. A non-qualifying event drops any pending surah change or jump.
 * 5. Hide the banner after `silenceHideMs` (10 s) with no word progression (during ruku/sujud/du'a, Tilawa stops
 *    emitting events rather than transitioning to `lost`). The last passage is remembered: rules 2 and 3 still apply
 *    to what comes back, so a single false lock cannot show up after a pause.
 */
import { getSurah } from "./surahs";
import type { RecitationBest, RecitationPosition, RecitationPositionEvent, VersePosition } from "./types";

export interface SmootherThresholds {
  /** Minimum Tilawa confidence to qualify a locked event. */
  readonly minConfidence: number;
  /** Number of consecutive qualifying events required before changing surah. */
  readonly surahChangeConsecutive: number;
  /** Minimum spacing (ms) between two events counted towards a surah change. */
  readonly minEventSpacingMs: number;
  /** Maximum intra-surah ayah delta accepted immediately (strictly greater triggers persistence check). */
  readonly maxImmediateAyahJump: number;
  /** Persistence duration (ms) required for a large intra-surah ayah jump (mutashabihat). */
  readonly largeJumpPersistMs: number;
  /** Duration (ms) without word progression before hiding the displayed verse (ruku/sujud/du'a). */
  readonly silenceHideMs: number;
  /** A pending surah change or jump not seen again for this long is forgotten. */
  readonly candidateTtlMs: number;
}

export const SMOOTHER_THRESHOLDS: SmootherThresholds = {
  minConfidence: 0.55,
  surahChangeConsecutive: 2,
  minEventSpacingMs: 500,
  maxImmediateAyahJump: 2,
  largeJumpPersistMs: 4_000,
  silenceHideMs: 10_000,
  candidateTtlMs: 15_000,
};

interface WordCursor {
  surah: number;
  ayah: number;
  word: number;
}

interface PendingSurah {
  surah: number;
  count: number;
  countedAtMs: number;
}

interface PendingJump {
  surah: number;
  lastAyah: number;
  startedAtMs: number;
  seenAtMs: number;
}

function sameWord(a: WordCursor | null, b: RecitationBest): boolean {
  return a !== null && a.surah === b.surah && a.ayah === b.ayah && a.word === b.word;
}

function isValidBest(best: RecitationBest | null, minConfidence: number): best is RecitationBest {
  if (!best) return false;
  if (!Number.isFinite(best.confidence) || best.confidence < minConfidence) return false;
  const surah = getSurah(best.surah);
  if (!surah) return false;
  if (!Number.isInteger(best.ayah) || best.ayah < 1 || best.ayah > surah.ayahs) return false;
  return Number.isInteger(best.word) && best.word >= 1;
}

/** True when a Tilawa position event qualifies for smoothing and screen word updates. */
export function isQualifyingPositionEvent(
  event: RecitationPositionEvent,
  minConfidence: number = SMOOTHER_THRESHOLDS.minConfidence,
): event is RecitationPositionEvent & { state: "locked"; best: RecitationBest } {
  return event.state === "locked" && isValidBest(event.best, minConfidence);
}

export class RecitationSmoother {
  private readonly cfg: SmootherThresholds;
  /** Last accepted passage. Kept while hidden: it is what a returning recitation is compared with. */
  private current: VersePosition | null = null;
  private hidden = true;
  private lastWord: WordCursor | null = null;
  private lastProgressAtMs: number | null = null;
  private pendingSurah: PendingSurah | null = null;
  private pendingJump: PendingJump | null = null;

  constructor(thresholds: Partial<SmootherThresholds> = {}) {
    this.cfg = { ...SMOOTHER_THRESHOLDS, ...thresholds };
  }

  /** Currently shown verse, or `null` when hidden. */
  get verse(): VersePosition | null {
    return this.current && !this.hidden ? { surah: this.current.surah, ayah: this.current.ayah } : null;
  }

  /**
   * Currently shown word-level position, or `null` when hidden: the shown verse and the word of the latest accepted
   * event for it (a rejected or non-qualifying event leaves the last known word).
   */
  get position(): RecitationPosition | null {
    return this.verse && this.lastWord ? { ...this.lastWord } : null;
  }

  /** Forgets everything (tracking stopped). */
  reset(): void {
    this.current = null;
    this.hidden = true;
    this.lastWord = null;
    this.lastProgressAtMs = null;
    this.pendingSurah = null;
    this.pendingJump = null;
  }

  /** Checks the silence timeout at `nowMs` (call periodically while listening). Returns the verse to display. */
  tick(nowMs: number): VersePosition | null {
    if (!this.hidden && this.lastProgressAtMs !== null && nowMs - this.lastProgressAtMs >= this.cfg.silenceHideMs) {
      this.hidden = true;
    }
    return this.verse;
  }

  /** Feeds one Tilawa position event at wall/session timestamp `nowMs` (defaults to `event.timeMs`). */
  push(event: RecitationPositionEvent, nowMs: number = event.timeMs): VersePosition | null {
    // Expire any stale banner before evaluating the incoming event (covers long ruku/sujud gaps).
    this.tick(nowMs);

    if (!isQualifyingPositionEvent(event, this.cfg.minConfidence)) {
      this.pendingSurah = null;
      this.pendingJump = null;
      return this.verse;
    }

    const best = event.best;

    // Very first lock: show immediately.
    if (this.current === null) {
      this.accept(best, nowMs);
    } else if (best.surah !== this.current.surah) {
      this.considerSurah(best, nowMs);
    } else {
      // Same surah: any pending surah switch was not consecutive.
      this.pendingSurah = null;
      if (Math.abs(best.ayah - this.current.ayah) <= this.cfg.maxImmediateAyahJump) {
        this.pendingJump = null;
        this.updatePosition(best, nowMs);
      } else {
        this.considerJump(best, nowMs);
      }
    }
    return this.verse;
  }

  /** Surah change: N consecutive qualifying events in the new surah. */
  private considerSurah(best: RecitationBest, nowMs: number): void {
    this.pendingJump = null;
    let p = this.pendingSurah;
    // A candidate from long ago is another moment altogether, not a consecutive event.
    if (!p || p.surah !== best.surah || nowMs - p.countedAtMs >= this.cfg.candidateTtlMs) {
      p = this.pendingSurah = { surah: best.surah, count: 1, countedAtMs: nowMs };
    } else if (nowMs - p.countedAtMs >= this.cfg.minEventSpacingMs) {
      p.count += 1;
      p.countedAtMs = nowMs;
    }
    if (p.count >= this.cfg.surahChangeConsecutive) this.accept(best, nowMs);
  }

  /** Intra-surah jump > 2 ayahs (mutashabihat guard): must persist >= 4 s in the new passage. */
  private considerJump(best: RecitationBest, nowMs: number): void {
    const p = this.pendingJump;
    const continues =
      p !== null &&
      p.surah === best.surah &&
      Math.abs(best.ayah - p.lastAyah) <= this.cfg.maxImmediateAyahJump &&
      nowMs - p.seenAtMs < this.cfg.candidateTtlMs;
    if (!continues) {
      this.pendingJump = { surah: best.surah, lastAyah: best.ayah, startedAtMs: nowMs, seenAtMs: nowMs };
      return;
    }
    p.lastAyah = best.ayah;
    p.seenAtMs = nowMs;
    if (nowMs - p.startedAtMs >= this.cfg.largeJumpPersistMs) this.accept(best, nowMs);
  }

  private accept(best: RecitationBest, nowMs: number): void {
    this.pendingSurah = null;
    this.pendingJump = null;
    this.current = { surah: best.surah, ayah: best.ayah };
    this.hidden = false;
    this.lastWord = { surah: best.surah, ayah: best.ayah, word: best.word };
    this.lastProgressAtMs = nowMs;
  }

  /** A move close to the current passage; repeating the same word is no progression (the banner stays hidden). */
  private updatePosition(best: RecitationBest, nowMs: number): void {
    if (sameWord(this.lastWord, best)) return;
    this.accept(best, nowMs);
  }
}
