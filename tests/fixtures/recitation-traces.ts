import type { RecitationPositionEvent } from "../../src/core/recitation/types";

const ev = (
  timeMs: number,
  state: RecitationPositionEvent["state"],
  surah?: number,
  ayah?: number,
  word?: number,
  confidence?: number,
): RecitationPositionEvent => ({
  timeMs,
  state,
  best: surah !== undefined && ayah !== undefined && word !== undefined && confidence !== undefined ? { surah, ayah, word, confidence } : null,
});

/**
 * Compact fixture derived from a real mosque tarawih recording (Al-Fatiha -> An-Najm, 1:3..7 -> 53:1..5).
 * Exercises late Al-Fatiha lock (starts at 1:3), brief silence between Al-Fatiha and An-Najm, and low-confidence start of 53:1.
 */
export const TRACE_FATIHA_TO_NAJM: readonly RecitationPositionEvent[] = [
  ev(960, "ambiguous"),
  ev(15760, "locked", 1, 3, 1, 0.632),
  ev(16720, "locked", 1, 3, 2, 0.837),
  ev(18360, "locked", 1, 4, 1, 0.661),
  ev(19680, "locked", 1, 4, 3, 0.758),
  ev(21920, "locked", 1, 5, 1, 0.718),
  ev(24960, "locked", 1, 5, 4, 0.848),
  ev(27400, "locked", 1, 6, 1, 0.581),
  ev(29240, "locked", 1, 6, 3, 0.601),
  ev(31800, "locked", 1, 7, 1, 0.737),
  ev(40440, "locked", 1, 7, 9, 0.873),
  // Pause / Amin + basmala (~18 s silence -> banner hides after 10 s)
  ev(58480, "locked", 53, 1, 2, 0.51),
  ev(58920, "locked", 53, 1, 3, 0.762),
  ev(60000, "locked", 53, 2, 1, 0.821),
  ev(63520, "locked", 53, 2, 5, 0.918),
  ev(64720, "locked", 53, 3, 1, 0.927),
  ev(68680, "locked", 53, 4, 1, 0.952),
  ev(74040, "locked", 53, 5, 1, 0.964),
];

/**
 * Compact fixture derived from a real Haramain tarawih rak'ah transition (Al-Fatiha -> Al-Baqara 2:1..11 -> ruku/sujud -> 2nd rak'ah).
 * Exercises:
 * - False initial locks (40:65, 40:66) with low confidence (< 0.55) rejected
 * - Brief low-confidence dip on 1:5 (0.498) without flicker
 * - Ruku/sujud (~56 s gap with no events -> banner hides after 10 s)
 * - Clean re-lock on 2nd rak'ah Al-Fatiha and Al-Baqara 2:11..15
 */
export const TRACE_HARAMAIN_BAQARA_RAKAT: readonly RecitationPositionEvent[] = [
  ev(2800, "ambiguous"),
  ev(5600, "lost"),
  ev(16000, "ambiguous"),
  // False early lock with low confidence: must be ignored
  ev(31960, "locked", 40, 65, 14, 0.185),
  ev(33760, "locked", 40, 66, 1, 0.206),
  // Real lock on Al-Fatiha
  ev(38720, "locked", 1, 4, 2, 0.704),
  ev(38840, "locked", 1, 4, 3, 0.714),
  ev(40440, "locked", 1, 5, 1, 0.498), // brief confidence dip
  ev(43600, "locked", 1, 5, 4, 0.788),
  ev(45480, "locked", 1, 6, 1, 0.632),
  ev(49280, "locked", 1, 7, 1, 0.694),
  ev(56160, "locked", 1, 7, 9, 0.854),
  // Al-Baqara opening (first 2 ayahs start low confidence)
  ev(66880, "locked", 2, 1, 1, 0.088),
  ev(72720, "locked", 2, 2, 1, 0.089),
  ev(76440, "locked", 2, 2, 7, 0.857),
  ev(78680, "locked", 2, 3, 1, 0.699),
  ev(85760, "locked", 2, 3, 8, 0.884),
  ev(88360, "locked", 2, 4, 1, 0.888),
  ev(164520, "locked", 2, 11, 1, 0.684),
  // Ruku + sujud (~56 s with no progression)
  ev(220520, "lost"),
  ev(220520, "locked", 1, 3, 1, 0.515),
  ev(223760, "locked", 1, 4, 1, 0.642),
  ev(226920, "locked", 1, 5, 1, 0.674),
  ev(231760, "locked", 1, 6, 1, 0.558),
  ev(235320, "locked", 1, 7, 1, 0.714),
  // Brief low-confidence glitches before Al-Baqara resumes
  ev(250240, "locked", 1, 5, 3, 0.463),
  ev(252520, "locked", 1, 6, 1, 0.0),
  ev(253200, "locked", 2, 11, 7, 1.0),
  ev(257600, "locked", 2, 12, 1, 0.863),
  ev(263640, "locked", 2, 13, 1, 0.97),
];

/**
 * Compact fixture derived from a phone-mic tarawih recording (Az-Zumar 39:66..68 with low-confidence glitches -> ruku -> Fatiha -> 39:67..70).
 */
export const TRACE_AVIGNON_ZUMAR: readonly RecitationPositionEvent[] = [
  ev(97160, "locked", 39, 66, 1, 0.865),
  ev(101080, "locked", 39, 66, 6, 0.964),
  ev(104640, "locked", 39, 67, 1, 0.659),
  ev(105160, "locked", 39, 68, 14, 0.372), // low-conf jump glitch: ignored
  ev(113720, "locked", 39, 67, 1, 0.661),
  ev(114800, "locked", 39, 68, 14, 0.193), // low-conf jump glitch: ignored
  // Ruku/sujud (~47 s silence)
  ev(162440, "locked", 1, 3, 1, 0.698),
  ev(164120, "locked", 1, 4, 1, 0.76),
  ev(166440, "locked", 1, 5, 1, 0.763),
  ev(170440, "locked", 1, 6, 1, 0.605),
  ev(174040, "locked", 1, 7, 1, 0.761),
  // Next surah after ~20 s pause
  ev(193920, "locked", 39, 67, 7, 1.0),
  ev(206600, "locked", 39, 68, 1, 0.89),
];
