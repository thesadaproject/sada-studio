/** Pure types for offline Quran recitation tracking (shared across core, main, preload, and renderer). */
import type { SurahText } from "./quran-text";

export interface VersePosition {
  surah: number;
  ayah: number;
}

/** Word-level Quran position (1-based surah, ayah, word) published to Sada Écran TVs. */
export interface RecitationPosition {
  surah: number;
  ayah: number;
  word: number;
}

/** Mosque setting of the on-air subtitle: the Arabic alone, or with its French translation. */
export type RecitationTranslation = "ar" | "ar_fr";

/** What the compositor shows: the recited word, and the surah's text (`null`: the compact banner instead). */
export interface VerseCue extends RecitationPosition {
  text: SurahText | null;
  translation: RecitationTranslation;
}

/** Result of publishing a recitation position to the server (`404` -> `"unsupported"`). */
export type RecitationPublishResult = "ok" | "unsupported";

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

/** `unsupported`: the inference runtime has no binary for this computer; nothing is ever started. */
export type RecitationPhase = "idle" | "loading" | "listening" | "error" | "unsupported";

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
  | { kind: "position"; event: RecitationPositionEvent }
  /** Whether positions are being published to the mosque's screens. */
  | { kind: "screens"; active: boolean };

export const INITIAL_RECITATION_STATUS: RecitationStatus = {
  phase: "idle",
  progress: null,
  error: null,
};
