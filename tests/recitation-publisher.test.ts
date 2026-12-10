import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RECITATION_PUBLISH_KEEPALIVE_MS, RECITATION_PUBLISH_MIN_INTERVAL_MS, RecitationPublisher } from "../src/core/recitation/publisher";
import type { RecitationPosition, RecitationPublishResult } from "../src/core/recitation/types";

describe("RecitationPublisher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends nothing while idle, and flushes immediately once active with a position", () => {
    const sent: Array<{ seq: number; position: RecitationPosition | null }> = [];
    const pub = new RecitationPublisher({
      send: async (seq, position) => {
        sent.push({ seq, position });
        return "ok";
      },
      now: () => Date.now(),
    });

    pub.update({ surah: 1, ayah: 3, word: 1 });
    vi.advanceTimersByTime(10_000);
    expect(sent).toEqual([]);

    // Activating mid-recitation immediately sends the current position.
    pub.setActive(true);
    expect(sent).toEqual([{ seq: 1, position: { surah: 1, ayah: 3, word: 1 } }]);

    pub.dispose();
  });

  it("sends immediately on change, caps at 4 req/s (250 ms), and coalesces intermediate updates (latest wins)", () => {
    expect(RECITATION_PUBLISH_MIN_INTERVAL_MS).toBe(250);
    expect(RECITATION_PUBLISH_KEEPALIVE_MS).toBe(5_000);

    const sent: Array<{ at: number; seq: number; position: RecitationPosition | null }> = [];
    const pub = new RecitationPublisher({
      send: async (seq, position) => {
        sent.push({ at: Date.now(), seq, position });
        return "ok";
      },
      now: () => Date.now(),
    });

    pub.setActive(true);
    pub.update({ surah: 1, ayah: 3, word: 1 }); // t=0 -> immediate
    expect(sent).toEqual([{ at: 0, seq: 1, position: { surah: 1, ayah: 3, word: 1 } }]);

    // Rapid burst within 250 ms: only latest value (word 4) is sent at t=250.
    vi.advanceTimersByTime(50);
    pub.update({ surah: 1, ayah: 3, word: 2 });
    vi.advanceTimersByTime(50);
    pub.update({ surah: 1, ayah: 3, word: 3 });
    vi.advanceTimersByTime(100);
    pub.update({ surah: 1, ayah: 3, word: 4 });
    expect(sent).toHaveLength(1);

    vi.advanceTimersByTime(49);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(1); // t=250
    expect(sent).toEqual([
      { at: 0, seq: 1, position: { surah: 1, ayah: 3, word: 1 } },
      { at: 250, seq: 2, position: { surah: 1, ayah: 3, word: 4 } },
    ]);

    // Reverting back to lastSent within throttle window skips redundant send.
    vi.advanceTimersByTime(50);
    pub.update({ surah: 1, ayah: 3, word: 5 });
    vi.advanceTimersByTime(50);
    pub.update({ surah: 1, ayah: 3, word: 4 });
    vi.advanceTimersByTime(200); // t=550
    expect(sent).toHaveLength(2);

    // After >= 250 ms quiet, next change sends immediately.
    pub.update({ surah: 1, ayah: 4, word: 1 });
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ at: 550, seq: 3, position: { surah: 1, ayah: 4, word: 1 } });

    pub.dispose();
  });

  it("resends a keep-alive every 5 s while non-null, resets timer on change, and stops keep-alive when hidden", () => {
    const sent: Array<{ at: number; seq: number; position: RecitationPosition | null }> = [];
    const pub = new RecitationPublisher({
      send: async (seq, position) => {
        sent.push({ at: Date.now(), seq, position });
        return "ok";
      },
      now: () => Date.now(),
    });

    pub.setActive(true);
    pub.update({ surah: 53, ayah: 1, word: 2 }); // t=0 -> seq 1
    vi.advanceTimersByTime(4_999);
    expect(sent).toHaveLength(1);

    vi.advanceTimersByTime(1); // t=5000 -> keep-alive seq 2
    expect(sent[1]).toEqual({ at: 5_000, seq: 2, position: { surah: 53, ayah: 1, word: 2 } });

    // A change at t=7000 resets the 5 s keep-alive to t=12000 (not t=10000).
    vi.advanceTimersByTime(2_000);
    pub.update({ surah: 53, ayah: 1, word: 3 }); // t=7000 -> seq 3
    vi.advanceTimersByTime(4_999); // t=11999
    expect(sent).toHaveLength(3);
    vi.advanceTimersByTime(1); // t=12000 -> keep-alive seq 4
    expect(sent[3]).toEqual({ at: 12_000, seq: 4, position: { surah: 53, ayah: 1, word: 3 } });

    // Hiding sends ONE null and stops keep-alives.
    vi.advanceTimersByTime(1_000); // t=13000
    pub.update(null);
    pub.update(null); // duplicate null ignored
    expect(sent[4]).toEqual({ at: 13_000, seq: 5, position: null });

    vi.advanceTimersByTime(30_000);
    expect(sent).toHaveLength(5);

    pub.dispose();
  });

  it("sends one null on stop (respecting rate limit) and keeps seq monotonic across sessions", () => {
    const sent: Array<{ at: number; seq: number; position: RecitationPosition | null }> = [];
    const pub = new RecitationPublisher({
      send: async (seq, position) => {
        sent.push({ at: Date.now(), seq, position });
        return "ok";
      },
      now: () => Date.now(),
    });

    // Activating then deactivating without ever sending a non-null position sends nothing.
    pub.setActive(true);
    pub.setActive(false);
    vi.advanceTimersByTime(5_000);
    expect(sent).toEqual([]);

    // Active -> position -> stop within 100 ms -> single null flushed at t=250.
    pub.setActive(true);
    pub.update({ surah: 2, ayah: 2, word: 1 }); // t=5000 -> seq 1
    vi.advanceTimersByTime(100); // t=5100
    pub.setActive(false);
    pub.update(null); // already stopping: must NOT send a second null
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(150); // t=5250
    expect(sent).toEqual([
      { at: 5_000, seq: 1, position: { surah: 2, ayah: 2, word: 1 } },
      { at: 5_250, seq: 2, position: null },
    ]);

    // Subsequent live continues monotonic seq (seq 3, seq 4).
    vi.advanceTimersByTime(1_000);
    pub.setActive(true);
    pub.update({ surah: 2, ayah: 3, word: 1 }); // seq 3
    vi.advanceTimersByTime(500);
    pub.setActive(false); // immediate null -> seq 4
    expect(sent.map((s) => [s.seq, s.position])).toEqual([
      [1, { surah: 2, ayah: 2, word: 1 }],
      [2, null],
      [3, { surah: 2, ayah: 3, word: 1 }],
      [4, null],
    ]);

    pub.dispose();
  });

  it("stops sending for the entire app run and logs once on 404 (unsupported)", async () => {
    const sent: number[] = [];
    const logs: string[] = [];
    const pub = new RecitationPublisher({
      send: async (seq): Promise<RecitationPublishResult> => {
        sent.push(seq);
        return "unsupported";
      },
      log: (m) => logs.push(m),
      now: () => Date.now(),
    });

    pub.setActive(true);
    pub.update({ surah: 1, ayah: 3, word: 1 });
    await Promise.resolve();
    await Promise.resolve();

    expect(pub.isUnsupported).toBe(true);
    expect(sent).toEqual([1]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/404/);

    // Subsequent changes, keep-alives, stop, and restart send nothing and log nothing more.
    vi.advanceTimersByTime(1_000);
    pub.update({ surah: 1, ayah: 3, word: 2 });
    vi.advanceTimersByTime(10_000);
    pub.setActive(false);
    pub.setActive(true);
    pub.update({ surah: 1, ayah: 4, word: 1 });
    vi.advanceTimersByTime(10_000);

    expect(sent).toEqual([1]);
    expect(logs).toHaveLength(1);
    pub.dispose();
  });

  it("ignores transient errors without throwing and retries on next change or keep-alive", async () => {
    let calls = 0;
    const sent: Array<{ seq: number; position: RecitationPosition | null }> = [];
    const pub = new RecitationPublisher({
      send: async (seq, position) => {
        calls++;
        sent.push({ seq, position });
        if (calls === 1) throw new Error("network down");
        return "ok";
      },
      now: () => Date.now(),
    });

    pub.setActive(true);
    pub.update({ surah: 1, ayah: 5, word: 1 });
    await Promise.resolve();
    expect(pub.isUnsupported).toBe(false);

    // Keep-alive resends after 5 s.
    vi.advanceTimersByTime(5_000);
    await Promise.resolve();
    expect(sent).toEqual([
      { seq: 1, position: { surah: 1, ayah: 5, word: 1 } },
      { seq: 2, position: { surah: 1, ayah: 5, word: 1 } },
    ]);

    // Next change also sends normally.
    vi.advanceTimersByTime(500);
    pub.update({ surah: 1, ayah: 5, word: 2 });
    expect(sent[2]).toEqual({ seq: 3, position: { surah: 1, ayah: 5, word: 2 } });

    pub.dispose();
  });
});
