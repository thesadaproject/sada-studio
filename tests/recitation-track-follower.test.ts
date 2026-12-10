import { describe, expect, it } from "vitest";
import { TrackFollower, type FollowedTrack, type TapReport } from "../src/core/recitation/track-follower";

function setup() {
  let track: FollowedTrack | null = { id: "mic-1", readyState: "live" };
  let now = 0;
  const taps: Array<{ id: string; muted: boolean; disposed: boolean; report: TapReport }> = [];
  const errors: Array<string | null> = [];
  const follower = new TrackFollower<FollowedTrack>({
    track: () => track,
    open: (t, muted, report) => {
      const tap = { id: t.id, muted, disposed: false, report };
      taps.push(tap);
      return { setMuted: (m) => void (tap.muted = m), dispose: () => void (tap.disposed = true) };
    },
    onError: (detail) => errors.push(detail),
    now: () => now,
  });
  return {
    follower,
    taps,
    errors,
    set: (t: FollowedTrack | null) => void (track = t),
    advance: (ms: number) => void (now += ms),
  };
}

describe("TrackFollower", () => {
  it("keeps one tap while the track is the same, and rebuilds it when the track is replaced", () => {
    const s = setup();
    s.follower.sync();
    s.follower.sync();
    expect(s.taps.map((t) => t.id)).toEqual(["mic-1"]);

    // Microphone changed: same stream object for the caller, another track.
    s.set({ id: "mic-2", readyState: "live" });
    s.follower.sync();
    expect(s.taps.map((t) => [t.id, t.disposed])).toEqual([
      ["mic-1", true],
      ["mic-2", false],
    ]);
  });

  it("drops the tap of an ended or missing track and comes back with the next one", () => {
    const s = setup();
    s.follower.sync();
    s.set({ id: "mic-1", readyState: "ended" });
    s.follower.sync();
    expect(s.taps[0]!.disposed).toBe(true);
    s.set(null);
    s.follower.sync();
    s.set({ id: "mic-3", readyState: "live" });
    s.follower.sync();
    expect(s.taps.map((t) => t.id)).toEqual(["mic-1", "mic-3"]);
  });

  it("carries the mute to the current and the next tap", () => {
    const s = setup();
    s.follower.setMuted(true);
    s.follower.sync();
    expect(s.taps[0]!.muted).toBe(true);
    s.follower.setMuted(false);
    expect(s.taps[0]!.muted).toBe(false);
  });

  it("reports a failed tap and retries it with a growing delay", () => {
    const s = setup();
    s.follower.sync();
    s.taps[0]!.report.failed("worklet not found");
    expect(s.errors).toEqual(["worklet not found"]);
    expect(s.taps[0]!.disposed).toBe(true);

    s.advance(4_999);
    s.follower.sync();
    expect(s.taps).toHaveLength(1);
    s.advance(1);
    s.follower.sync();
    expect(s.taps).toHaveLength(2);

    s.taps[1]!.report.failed("worklet not found");
    s.advance(9_999);
    s.follower.sync();
    expect(s.taps).toHaveLength(2);
    s.advance(1);
    s.follower.sync();
    s.taps[2]!.report.ready();
    expect(s.errors.at(-1)).toBeNull();
  });

  it("opens nothing once disposed", () => {
    const s = setup();
    s.follower.sync();
    s.follower.dispose();
    s.set({ id: "mic-9", readyState: "live" });
    s.follower.sync();
    expect(s.taps).toHaveLength(1);
    expect(s.taps[0]!.disposed).toBe(true);
  });
});
