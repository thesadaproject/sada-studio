/** Pure types for offline Quran recitation tracking (shared across core, main, preload, and renderer). */

export interface VersePosition {
  surah: number;
  ayah: number;
}

export interface RecitationBest {
  surah: number;
  ayah: number;
  word: number;
  confidence: number;
}

export type TilawaTrackerState = "acquiring" | "locked" | "ambiguous" | "lost";

/** Slimmed Tilawa position event forwarded from the utility worker to the renderer. */
export interface RecitationPositionEvent {
  timeMs: number;
  state: TilawaTrackerState;
  best: RecitationBest | null;
}

export type RecitationPhase = "idle" | "loading" | "listening" | "error";

/** Lifecycle state of the recitation worker as displayed in the Régie panel. */
export interface RecitationStatus {
  phase: RecitationPhase;
  /** Model download/load progress in 0..100 when `phase === "loading"`, else null. */
  progress: number | null;
  /** Human-readable error detail when `phase === "error"`, else null. */
  error: string | null;
}

/** Events pushed from main to the renderer over IPC. */
export type RecitationEvent =
  | { kind: "status"; status: RecitationStatus }
  | { kind: "position"; event: RecitationPositionEvent };

export const INITIAL_RECITATION_STATUS: RecitationStatus = {
  phase: "idle",
  progress: null,
  error: null,
};
