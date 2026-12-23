import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DirectScreens, MAX_SCREENS, STRAIN_PAUSE_MS, STRAIN_SAMPLES } from "../src/core/transport/direct-screens";

const track = (kind: string, id: string) => ({ kind, id }) as unknown as MediaStreamTrack;
const stream = (n: string) => {
  const [v, a] = [track("video", `v${n}`), track("audio", `a${n}`)];
  return { getTracks: () => [v, a], getVideoTracks: () => [v], getAudioTracks: () => [a] } as unknown as MediaStream;
};

const codecs = (kind: string) =>
  kind === "audio"
    ? [{ mimeType: "audio/opus", clockRate: 48_000 }]
    : [
        { mimeType: "video/VP8", clockRate: 90_000 },
        { mimeType: "video/H264", clockRate: 90_000, sdpFmtpLine: "packetization-mode=1;profile-level-id=64001f" },
        { mimeType: "video/H264", clockRate: 90_000, sdpFmtpLine: "packetization-mode=1;profile-level-id=42001f" },
      ];

class ScreenPeer extends EventTarget {
  connectionState: RTCPeerConnectionState = "new";
  iceGatheringState: RTCIceGatheringState = "complete";
  localDescription: { sdp: string } | null = null;
  closed = false;
  badOffer = false;
  private readonly trs = ["video", "audio"].map((kind) => {
    const sender = { track: null as MediaStreamTrack | null, replaceTrack: async (t: MediaStreamTrack) => void (sender.track = t), setStreams: vi.fn(), params: { codecs: codecs(kind), encodings: [{}] as { codec?: { sdpFmtpLine?: string } }[] }, getParameters: () => sender.params, setParameters: async () => undefined };
    return { receiver: { track: { kind } }, sender, direction: "recvonly" };
  });
  getTransceivers() {
    return this.trs;
  }
  getSenders() {
    return this.trs.map((t) => t.sender);
  }
  async setRemoteDescription() {
    if (this.badOffer) throw new Error("bad offer");
  }
  async createAnswer() {
    return { sdp: "v=0 answer" };
  }
  async setLocalDescription(d: { sdp: string }) {
    this.localDescription = d;
  }
  close() {
    this.closed = true;
  }
  state(s: RTCPeerConnectionState) {
    this.connectionState = s;
    this.dispatchEvent(new Event("connectionstatechange"));
  }
  get sent() {
    return this.trs.map((t) => t.sender.track?.id);
  }
}

function setup() {
  const peers: ScreenPeer[] = [];
  const s = {
    peers,
    live: stream("1") as MediaStream | null,
    badOffer: false,
    answer: vi.fn(async (_id: string, _sdp: string) => undefined),
    refuse: vi.fn(async (_id: string) => undefined),
    onAvailable: vi.fn(),
  };
  const screens = new DirectScreens({
    signaling: { answer: s.answer, refuse: s.refuse },
    outgoing: () => s.live,
    onAvailable: s.onAvailable,
    createPeer: () => {
      const p = new ScreenPeer();
      p.badOffer = s.badOffer;
      peers.push(p);
      return p as unknown as RTCPeerConnection;
    },
  });
  return Object.assign(s, { screens });
}

describe("DirectScreens", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("answers with the very tracks the live publishes, send only", async () => {
    const s = setup();
    await s.screens.offer("a", "v=0");
    expect(s.answer).toHaveBeenCalledWith("a", "v=0 answer");
    expect(s.peers[0]!.sent).toEqual(["v1", "a1"]);
    expect(s.peers[0]!.getTransceivers().map((t) => t.direction)).toEqual(["sendonly", "sendonly"]);
  });

  it("sends baseline H.264, even when the screen lists VP8 first", async () => {
    const s = setup();
    await s.screens.offer("a", "v=0");
    const [video, audio] = s.peers[0]!.getSenders();
    expect(video!.params.encodings[0]!.codec?.sdpFmtpLine).toContain("42001f");
    expect(audio!.params.encodings[0]!.codec).toBeUndefined();
  });

  it("follows the live when its output changes, also during the negotiation", async () => {
    const s = setup();
    await s.screens.offer("a", "v=0");
    s.answer.mockImplementationOnce(async () => void (s.live = stream("2")));
    await s.screens.offer("b", "v=0");
    expect(s.peers[1]!.sent).toEqual(["v2", "a2"]);
    s.screens.replaceTracks(stream("3"));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.peers.map((p) => p.sent)).toEqual([["v3", "a3"], ["v3", "a3"]]);
  });

  it("serves four screens, offers arriving together included, and refuses the others", async () => {
    const s = setup();
    await Promise.all(["a", "b", "c", "d", "e"].map((id) => s.screens.offer(id, "v=0")));
    expect(s.screens.count).toBe(MAX_SCREENS);
    expect(s.refuse.mock.calls).toEqual([["e"]]);
    s.screens.close("a");
    await s.screens.offer("f", "v=0");
    expect(s.answer).toHaveBeenCalledTimes(5);
  });

  it("refuses outside a live, and when the offer cannot be used", async () => {
    const s = setup();
    s.live = null;
    await s.screens.offer("a", "v=0");
    expect(s.peers).toHaveLength(0);
    s.live = stream("1");
    s.badOffer = true;
    await s.screens.offer("b", "v=0");
    expect(s.refuse.mock.calls).toEqual([["a"], ["b"]]);
    expect(s.peers[0]!.closed).toBe(true);
    expect(s.screens.count).toBe(0);
  });

  it("an answer that comes too late (404) closes the connection, without a refusal", async () => {
    const s = setup();
    s.answer.mockRejectedValueOnce(new Error("not found"));
    await s.screens.offer("a", "v=0");
    expect(s.peers[0]!.closed).toBe(true);
    expect(s.refuse).not.toHaveBeenCalled();
  });

  it("lets go of a screen that never connects, fails, or stays silent, never of the others", async () => {
    const s = setup();
    for (const id of ["never", "fails", "silent", "back"]) await s.screens.offer(id, "v=0");
    const [never, fails, silent, back] = s.peers as [ScreenPeer, ScreenPeer, ScreenPeer, ScreenPeer];
    for (const p of [fails, silent, back]) p.state("connected");
    fails.state("failed");
    silent.state("disconnected");
    back.state("disconnected");
    await vi.advanceTimersByTimeAsync(1_000);
    back.state("connected");
    await vi.advanceTimersByTimeAsync(10_000);
    expect([never, fails, silent, back].map((p) => p.closed)).toEqual([true, true, true, false]);
  });

  it("closes everything at once at the end of the live", async () => {
    const s = setup();
    await s.screens.offer("a", "v=0");
    let answered = () => undefined as void;
    s.answer.mockImplementationOnce(() => new Promise<undefined>((r) => (answered = () => r(undefined))));
    const pending = s.screens.offer("b", "v=0");
    await vi.advanceTimersByTimeAsync(0);
    s.screens.closeAll();
    expect(s.peers.every((p) => p.closed)).toBe(true);
    answered();
    await pending;
    expect(s.screens.count).toBe(0);
    expect(s.refuse).not.toHaveBeenCalled();
    s.screens.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the live comes first: short of CPU for long, the latest screen goes and no other is taken for a while", async () => {
    const s = setup();
    await s.screens.offer("a", "v=0");
    await s.screens.offer("b", "v=0");
    for (let i = 1; i < STRAIN_SAMPLES; i++) s.screens.sample(true);
    s.screens.sample(false); // a passing spike
    for (let i = 1; i < STRAIN_SAMPLES; i++) s.screens.sample(true);
    expect(s.screens.count).toBe(2);
    s.screens.sample(true);
    expect(s.peers.map((p) => p.closed)).toEqual([false, true]);
    expect(s.onAvailable.mock.calls).toEqual([[false]]);
    await s.screens.offer("c", "v=0");
    expect(s.refuse).toHaveBeenCalledWith("c");
    await vi.advanceTimersByTimeAsync(STRAIN_PAUSE_MS);
    expect(s.screens.available).toBe(true);
    expect(s.onAvailable).toHaveBeenLastCalledWith(true);
  });
});
