import { describe, expect, it } from "vitest";
import { RecitationSmoother, SMOOTHER_THRESHOLDS } from "../src/core/recitation/smoother";
import type { RecitationPositionEvent, VersePosition } from "../src/core/recitation/types";
import { TRACE_AVIGNON_ZUMAR, TRACE_FATIHA_TO_NAJM, TRACE_HARAMAIN_BAQARA_RAKAT } from "./fixtures/recitation-traces";

const locked = (timeMs: number, surah: number, ayah: number, word = 1, confidence = 0.85): RecitationPositionEvent => ({
  timeMs,
  state: "locked",
  best: { surah, ayah, word, confidence },
});

function replay(events: readonly RecitationPositionEvent[]): Array<{ timeMs: number; verse: VersePosition | null }> {
  const s = new RecitationSmoother();
  const changes: Array<{ timeMs: number; verse: VersePosition | null }> = [];
  let prevKey = "null";
  const record = (timeMs: number, v: VersePosition | null) => {
    const key = v ? `${v.surah}:${v.ayah}` : "null";
    if (key !== prevKey) {
      prevKey = key;
      changes.push({ timeMs, verse: v });
    }
  };
  let prevTime = 0;
  for (const e of events) {
    // Simulate periodic 1 s ticks between events so silence hides happen at the right time.
    for (let t = prevTime + 1_000; t < e.timeMs; t += 1_000) {
      record(t, s.tick(t));
    }
    record(e.timeMs, s.push(e));
    prevTime = e.timeMs;
  }
  return changes;
}

describe("RecitationSmoother thresholds and rules", () => {
  it("exposes all validated thresholds in one constants object", () => {
    expect(SMOOTHER_THRESHOLDS).toEqual({
      minConfidence: 0.55,
      surahChangeConsecutive: 2,
      minEventSpacingMs: 500,
      maxImmediateAyahJump: 2,
      largeJumpPersistMs: 4_000,
      silenceHideMs: 10_000,
      candidateTtlMs: 15_000,
    });
  });

  it("accepts only locked events with confidence >= 0.55", () => {
    const s = new RecitationSmoother();
    expect(s.push({ timeMs: 1000, state: "acquiring", best: { surah: 1, ayah: 3, word: 1, confidence: 0.9 } })).toBeNull();
    expect(s.push({ timeMs: 2000, state: "ambiguous", best: { surah: 1, ayah: 3, word: 1, confidence: 0.9 } })).toBeNull();
    expect(s.push({ timeMs: 3000, state: "lost", best: { surah: 1, ayah: 3, word: 1, confidence: 0.9 } })).toBeNull();
    expect(s.push({ timeMs: 4000, state: "locked", best: null })).toBeNull();
    expect(s.push(locked(5000, 1, 3, 1, 0.549))).toBeNull();
    expect(s.push(locked(6000, 1, 3, 1, 0.55))).toEqual({ surah: 1, ayah: 3 });
  });

  it("requires 2 consecutive qualifying events before switching to a different surah", () => {
    const s = new RecitationSmoother();
    expect(s.push(locked(1000, 1, 7, 1, 0.8))).toEqual({ surah: 1, ayah: 7 });

    // Single stray event in another surah does not switch.
    expect(s.push(locked(2000, 40, 65, 1, 0.7))).toEqual({ surah: 1, ayah: 7 });
    // Returning to current surah resets the consecutive counter.
    expect(s.push(locked(3000, 1, 7, 2, 0.8))).toEqual({ surah: 1, ayah: 7 });
    expect(s.push(locked(4000, 53, 1, 1, 0.8))).toEqual({ surah: 1, ayah: 7 });
    // Second consecutive qualifying event in surah 53 switches cleanly.
    expect(s.push(locked(5500, 53, 1, 2, 0.85))).toEqual({ surah: 53, ayah: 1 });
  });

  it("drops a pending surah change or jump on a non-qualifying event", () => {
    const s = new RecitationSmoother();
    expect(s.push(locked(1000, 2, 10))).toEqual({ surah: 2, ayah: 10 });

    // Surah change: the low-confidence event in between breaks the "consecutive" pair.
    expect(s.push(locked(2000, 53, 1, 1))).toEqual({ surah: 2, ayah: 10 });
    expect(s.push(locked(2600, 53, 1, 2, 0.4))).toEqual({ surah: 2, ayah: 10 });
    expect(s.push(locked(3200, 53, 1, 3))).toEqual({ surah: 2, ayah: 10 });
    expect(s.push(locked(3900, 53, 2, 1))).toEqual({ surah: 53, ayah: 2 });

    // Jump: the 4 s must start again after a non-qualifying event.
    expect(s.push(locked(5000, 53, 40))).toEqual({ surah: 53, ayah: 2 });
    expect(s.push({ timeMs: 7000, state: "ambiguous", best: null })).toEqual({ surah: 53, ayah: 2 });
    expect(s.push(locked(9500, 53, 40, 3))).toEqual({ surah: 53, ayah: 2 });
    expect(s.push(locked(13_500, 53, 41))).toEqual({ surah: 53, ayah: 41 });
  });

  it("does not count two events of the same inference window as two consecutive ones", () => {
    const s = new RecitationSmoother();
    expect(s.push(locked(1000, 1, 7))).toEqual({ surah: 1, ayah: 7 });
    expect(s.push(locked(2000, 53, 1, 1))).toEqual({ surah: 1, ayah: 7 });
    expect(s.push(locked(2001, 53, 1, 2))).toEqual({ surah: 1, ayah: 7 });
    expect(s.push(locked(2499, 53, 1, 3))).toEqual({ surah: 1, ayah: 7 });
    expect(s.push(locked(2500, 53, 1, 4))).toEqual({ surah: 53, ayah: 1 });
  });

  it("forgets a pending change that was not confirmed for a long time", () => {
    const s = new RecitationSmoother();
    expect(s.push(locked(1000, 2, 10))).toEqual({ surah: 2, ayah: 10 });
    expect(s.push(locked(2000, 40, 65))).toEqual({ surah: 2, ayah: 10 });
    expect(s.push(locked(60_000, 40, 65, 2))).toBeNull(); // hidden by silence, and still a first sighting
    expect(s.push(locked(61_000, 40, 66))).toEqual({ surah: 40, ayah: 66 });

    expect(s.push(locked(62_000, 40, 10))).toEqual({ surah: 40, ayah: 66 });
    expect(s.push(locked(120_000, 40, 10, 2))).toBeNull();
    expect(s.push(locked(124_000, 40, 11))).toEqual({ surah: 40, ayah: 11 });
  });

  it("accepts intra-surah moves within +/-2 ayahs immediately, and holds jumps > 2 ayahs for 4 s (mutashabihat)", () => {
    const s = new RecitationSmoother();
    expect(s.push(locked(1000, 2, 10, 1))).toEqual({ surah: 2, ayah: 10 });
    expect(s.push(locked(2000, 2, 12, 1))).toEqual({ surah: 2, ayah: 12 }); // +2 immediate
    expect(s.push(locked(3000, 2, 10, 1))).toEqual({ surah: 2, ayah: 10 }); // -2 immediate

    // Brief mutashabihat jump (+50 ayahs) lasting 3.5 s that snaps back is never shown.
    expect(s.push(locked(4000, 2, 60, 1))).toEqual({ surah: 2, ayah: 10 });
    expect(s.push(locked(6000, 2, 60, 4))).toEqual({ surah: 2, ayah: 10 });
    expect(s.push(locked(7500, 2, 61, 1))).toEqual({ surah: 2, ayah: 10 });
    expect(s.push(locked(8000, 2, 11, 1))).toEqual({ surah: 2, ayah: 11 });

    // Genuine jump (+50 ayahs) persisting >= 4 s is accepted (including natural progression across adjacent ayahs).
    expect(s.push(locked(9000, 2, 60, 1))).toEqual({ surah: 2, ayah: 11 });
    expect(s.push(locked(11000, 2, 61, 1))).toEqual({ surah: 2, ayah: 11 });
    expect(s.push(locked(12999, 2, 61, 3))).toEqual({ surah: 2, ayah: 11 });
    expect(s.push(locked(13000, 2, 62, 1))).toEqual({ surah: 2, ayah: 62 });

    // Backward jump of 10 ayahs also requires >= 4 s.
    expect(s.push(locked(14000, 2, 52, 1))).toEqual({ surah: 2, ayah: 62 });
    expect(s.push(locked(18000, 2, 52, 4))).toEqual({ surah: 2, ayah: 52 });
  });

  it("hides the banner after 10 s with no word progression (ruku/sujud/du'a)", () => {
    const s = new RecitationSmoother();
    expect(s.push(locked(1000, 2, 11, 1))).toEqual({ surah: 2, ayah: 11 });
    // Repeating the exact same word does NOT count as progression.
    expect(s.push(locked(6000, 2, 11, 1))).toEqual({ surah: 2, ayah: 11 });
    expect(s.tick(10999)).toEqual({ surah: 2, ayah: 11 });
    expect(s.tick(11000)).toBeNull();

    // Still hidden on the very same word, back at once when the recitation moves on nearby.
    expect(s.push(locked(12_000, 2, 11, 1))).toBeNull();
    expect(s.push(locked(25_000, 2, 12, 1))).toEqual({ surah: 2, ayah: 12 });
  });

  it("keeps the passage in mind after the silence hide: one false lock cannot show up", () => {
    const s = new RecitationSmoother();
    expect(s.push(locked(1000, 2, 11))).toEqual({ surah: 2, ayah: 11 });
    expect(s.tick(11_000)).toBeNull();

    // Another surah still needs two events, a far ayah of the same surah still needs 4 s.
    expect(s.push(locked(20_000, 40, 65))).toBeNull();
    expect(s.push(locked(21_000, 2, 90))).toBeNull();
    expect(s.push(locked(23_000, 2, 90, 3))).toBeNull();
    expect(s.push(locked(25_000, 2, 90, 6))).toEqual({ surah: 2, ayah: 90 });

    expect(s.tick(40_000)).toBeNull();
    expect(s.push(locked(41_000, 1, 2))).toBeNull();
    expect(s.push(locked(42_000, 1, 2, 3))).toEqual({ surah: 1, ayah: 2 });

    // `reset` (tracking stopped) forgets it all.
    s.reset();
    expect(s.push(locked(43_000, 53, 1))).toEqual({ surah: 53, ayah: 1 });
  });
});

describe("RecitationSmoother word-level position", () => {
  it("follows the word of accepted events, keeps the last known one otherwise, and is null when hidden", () => {
    const s = new RecitationSmoother();
    expect(s.position).toBeNull();
    s.push(locked(1000, 2, 10, 2));
    expect(s.position).toEqual({ surah: 2, ayah: 10, word: 2 });
    s.push(locked(1500, 2, 10, 5));
    expect(s.position).toEqual({ surah: 2, ayah: 10, word: 5 });
    s.push(locked(1800, 2, 10, 6, 0.4)); // not qualifying
    expect(s.position).toEqual({ surah: 2, ayah: 10, word: 5 });
    s.push(locked(2500, 2, 60, 1)); // pending jump
    s.push(locked(3000, 53, 1, 3)); // pending surah change
    expect(s.position).toEqual({ surah: 2, ayah: 10, word: 5 });
    s.push(locked(4000, 53, 1, 4));
    expect(s.position).toEqual({ surah: 53, ayah: 1, word: 4 });
    s.tick(13_999);
    expect(s.position).toEqual({ surah: 53, ayah: 1, word: 4 });
    s.tick(14_000);
    expect(s.position).toBeNull();
  });
});

describe("RecitationSmoother against spike-derived mosque traces", () => {
  it("follows Al-Fatiha -> pause -> An-Najm cleanly without false positions", () => {
    const changes = replay(TRACE_FATIHA_TO_NAJM);
    const seq = changes.map((c) => (c.verse ? `${c.verse.surah}:${c.verse.ayah}` : "hidden"));
    expect(seq).toEqual(["1:3", "1:4", "1:5", "1:6", "1:7", "hidden", "53:2", "53:3", "53:4", "53:5"]);
  });

  it("rejects early 40:65/40:66 false locks, hides during ruku/sujud, and tracks both rak'ahs of Al-Baqara", () => {
    const changes = replay(TRACE_HARAMAIN_BAQARA_RAKAT);
    const seq = changes.map((c) => (c.verse ? `${c.verse.surah}:${c.verse.ayah}` : "hidden"));
    // Never shows surah 40!
    expect(seq.some((x) => x.startsWith("40:"))).toBe(false);
    // Hides during ruku/sujud and resumes cleanly in the 2nd rak'ah.
    expect(seq).toContain("hidden");
    // After each pause the first event of another surah only counts, the second one shows.
    expect(seq).toEqual(["1:4", "1:5", "1:6", "1:7", "hidden", "2:3", "2:4", "hidden", "1:5", "1:6", "1:7", "hidden", "2:12", "2:13"]);
  });

  it("ignores low-confidence 39:68 glitches in the phone-mic Az-Zumar recording", () => {
    const changes = replay(TRACE_AVIGNON_ZUMAR);
    const seq = changes.map((c) => (c.verse ? `${c.verse.surah}:${c.verse.ayah}` : "hidden"));
    expect(seq).toEqual(["39:66", "39:67", "hidden", "1:4", "1:5", "1:6", "1:7", "hidden", "39:68"]);
  });
});
