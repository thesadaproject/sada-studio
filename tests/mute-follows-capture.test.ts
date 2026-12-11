import { describe, expect, it, vi } from "vitest";
import { InputAudioMixer } from "../src/core/audio/mixer";
import { CompositedSource, type OutputCompositor } from "../src/core/sources/compositor";
import { DEFAULT_AUDIO, type MediaSourceStrategy } from "../src/core/sources/types";

const micTrack = (id: string) => ({ id, kind: "audio", enabled: true }) as unknown as MediaStreamTrack;
const stream = (...tracks: MediaStreamTrack[]) =>
  ({
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
    getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
  }) as unknown as MediaStream;
const compositor = () => ({ compose: vi.fn(), setRunning: vi.fn(), dispose: vi.fn() }) as unknown as OutputCompositor;

function setup(captures: MediaStream[]) {
  const inner = {
    id: "inner",
    acquire: vi.fn(async () => captures.shift() as MediaStream),
    release: vi.fn(),
    onEnded: () => () => undefined,
  } satisfies MediaSourceStrategy;
  const src = new CompositedSource(inner, compositor(), { canvasAvailable: false });
  const mixer = new InputAudioMixer();
  src.onRawChange((raw) => mixer.mix([raw]));
  return { src, mixer };
}

describe("the mute follows every capture, not only the preview's", () => {
  it("cuts the microphone of a live that opened its own capture before any preview", async () => {
    const mic = micTrack("live-mic");
    const { src, mixer } = setup([stream(mic)]);
    mixer.setMuted(true); // muted from the Régie while nothing was captured yet
    await src.acquire({ audio: DEFAULT_AUDIO }); // the live opens the capture itself
    expect(mic.enabled).toBe(false);
    mixer.setMuted(false);
    expect(mic.enabled).toBe(true);
    mixer.setMuted(true);
    expect(mic.enabled).toBe(false);
  });

  it("follows a source swapped while live, and leaves the old microphone alone", async () => {
    const first = micTrack("camera-mic");
    const second = micTrack("screen-mic");
    const { src, mixer } = setup([stream(first), stream(second)]);
    await src.acquire({ audio: DEFAULT_AUDIO });
    await src.acquire({ audio: DEFAULT_AUDIO }); // screen shared while live: a new capture
    mixer.setMuted(true);
    expect(second.enabled).toBe(false);
    expect(first.enabled).toBe(true);
  });

  it("does not announce the same capture twice, and hands the current one to a late listener", async () => {
    const raw = stream(micTrack("mic"));
    const inner = { id: "inner", acquire: vi.fn(async () => raw), release: vi.fn(), onEnded: () => () => undefined } satisfies MediaSourceStrategy;
    const src = new CompositedSource(inner, compositor(), { canvasAvailable: false });
    const seen: MediaStream[] = [];
    src.onRawChange((s) => seen.push(s));
    await src.acquire({ audio: DEFAULT_AUDIO });
    await src.acquire({ audio: DEFAULT_AUDIO }); // the camera reuses its open stream
    expect(seen).toEqual([raw]);
    const late: MediaStream[] = [];
    src.onRawChange((s) => late.push(s));
    expect(late).toEqual([raw]);
  });
});
