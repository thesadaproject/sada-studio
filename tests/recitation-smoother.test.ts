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
      maxImmediateAyahJump: 2,
      largeJumpPersistMs: 4_000,
      silenceHideMs: 10_000,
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

  it("ignores non-qualifying events in between without flickering or breaking a real surah transition", () => {
    const s = new RecitationSmoother();
    expect(s.push(locked(1000, 1, 7, 1, 0.8))).toEqual({ surah: 1, ayah: 7 });
    expect(s.push(locked(2000, 53, 1, 1, 0.7))).toEqual({ surah: 1, ayah: 7 });
    expect(s.push(locked(2500, 53, 1, 2, 0.4))).toEqual({ surah: 1, ayah: 7 }); // below threshold
    expect(s.push(locked(3000, 53, 2, 1, 0.85))).toEqual({ surah: 53, ayah: 2 });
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

    // Re-locks immediately when recitation resumes.
    expect(s.push(locked(25000, 1, 4, 1, 0.7))).toEqual({ surah: 1, ayah: 4 });
  });
});

describe("RecitationSmoother against spike-derived mosque traces", () => {
  it("follows Al-Fatiha -> pause -> An-Najm cleanly without false positions", () => {
    const changes = replay(TRACE_FATIHA_TO_NAJM);
    const seq = changes.map((c) => (c.verse ? `${c.verse.surah}:${c.verse.ayah}` : "hidden"));
    expect(seq).toEqual(["1:3", "1:4", "1:5", "1:6", "1:7", "hidden", "53:1", "53:2", "53:3", "53:4", "53:5"]);
  });

  it("rejects early 40:65/40:66 false locks, hides during ruku/sujud, and tracks both rak'ahs of Al-Baqara", () => {
    const changes = replay(TRACE_HARAMAIN_BAQARA_RAKAT);
    const seq = changes.map((c) => (c.verse ? `${c.verse.surah}:${c.verse.ayah}` : "hidden"));
    // Never shows surah 40!
    expect(seq.some((x) => x.startsWith("40:"))).toBe(false);
    // Hides during ruku/sujud and resumes cleanly in the 2nd rak'ah.
    expect(seq).toContain("hidden");
    expect(seq).toEqual([
      "1:4",
      "1:5",
      "1:6",
      "1:7",
      "hidden",
      "2:2",
      "2:3",
      "2:4",
      "hidden",
      "2:11",
      "hidden",
      "1:4",
      "1:5",
      "1:6",
      "1:7",
      "hidden",
      "2:11",
      "2:12",
      "2:13",
    ]);
  });

  it("ignores low-confidence 39:68 glitches in the phone-mic Az-Zumar recording", () => {
    const changes = replay(TRACE_AVIGNON_ZUMAR);
    const seq = changes.map((c) => (c.verse ? `${c.verse.surah}:${c.verse.ayah}` : "hidden"));
    expect(seq).toEqual(["39:66", "39:67", "hidden", "1:3", "1:4", "1:5", "1:6", "1:7", "hidden", "39:67", "hidden", "39:68"]);
  });
});
