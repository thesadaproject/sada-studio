import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, FatalError } from "../src/core/errors";
import { SadaHttpApi, normalizeBaseUrl } from "../src/core/api/sada-api";
import { IceNotEstablishedError, IceProbe, WhipTransport, preferH264 } from "../src/core/transport/whip";
import { FakePeer, fakeStream, startMockSada, type MockSada } from "./helpers";

let mock: MockSada;
beforeEach(async () => {
  mock = await startMockSada();
});
afterEach(() => mock.close());

/** Full pairing against the fake server, then a client ready to broadcast. */
async function paired() {
  const api = new SadaHttpApi();
  const c = await api.pairing.start(mock.url);
  mock.approve();
  const p = await api.pairing.poll(mock.url, c.deviceCode);
  if (p.status !== "paired") throw new Error("pairing expected");
  api.useDevice({ baseUrl: mock.url, deviceId: p.deviceId, deviceSecret: p.deviceSecret, mosque: p.mosque });
  mock.setLive({ type: "khutba", title: "Live" }); // the server orders the live: without an order, WHIP answers 409 not_ordered
  return { api, secret: p.deviceSecret };
}

describe("WHIP signaling (device secret)", () => {
  it("POSTs the offer as application/sdp with Bearer, reads Location", async () => {
    const { api, secret } = await paired();
    const r = await api.whip.offer("v=0\r\noffer\r\n");
    expect(r).toEqual({ answer: "v=0\r\nanswer\r\n", resource: "/api/v1/live/studio/whip/sess-1" });
    const req = mock.requests.at(-1)!;
    expect(req).toMatchObject({ method: "POST", url: "/api/v1/live/studio/whip", body: "v=0\r\noffer\r\n" });
    expect(req.headers["content-type"]).toBe("application/sdp");
    expect(req.headers.authorization).toBe(`Bearer ${secret}`);
    expect(req.headers.cookie).toBeUndefined();
  });

  it("PATCH ICE and DELETE on the resource", async () => {
    const { api } = await paired();
    await api.whip.patchIce("/api/v1/live/studio/whip/sess-1", "a=candidate:1\r\n");
    await api.whip.close("/api/v1/live/studio/whip/sess-1");
    const [patch, del] = mock.requests.slice(-2);
    expect(patch).toMatchObject({ method: "PATCH", body: "a=candidate:1\r\n" });
    expect(patch.headers["content-type"]).toBe("application/trickle-ice-sdpfrag");
    expect(del.method).toBe("DELETE");
  });

  it("refuses a Location outside the instance: the secret never goes elsewhere", async () => {
    const bad = new SadaHttpApi({ fetch: async () => new Response("x", { status: 201, headers: { location: "https://evil.example/whip/1" } }) });
    bad.useDevice({ baseUrl: mock.url, deviceId: "d", deviceSecret: "s", mosque: { name: "M" } });
    await expect(bad.whip.offer("sdp")).rejects.toMatchObject({ status: 502 });
  });

  it("revoked device: 401 becomes DeviceRevokedError", async () => {
    const { api } = await paired();
    mock.revokeAll();
    await expect(api.whip.offer("sdp")).rejects.toMatchObject({ name: "DeviceRevokedError" });
  });
});

describe("WhipTransport", () => {
  const transportWith = (api: SadaHttpApi, peer: FakePeer, extra = {}) =>
    new WhipTransport({ signaling: api.whip, createPeer: () => peer as unknown as RTCPeerConnection, disconnectGraceMs: 50, ...extra });

  it("negotiates against the simulated server and returns the statistics", async () => {
    const { api } = await paired();
    const peer = new FakePeer();
    const t = transportWith(api, peer);
    await t.connect(fakeStream());
    expect(peer.remote?.sdp).toBe("v=0\r\nanswer\r\n");
    peer.bytes = 1234;
    expect(await t.getStats()).toEqual({ bytesSent: 1234, fps: 30, rttMs: 25 });
    await t.close();
    expect(peer.closed).toBe(true);
    expect(mock.requests.at(-1)).toMatchObject({ method: "DELETE", url: "/api/v1/live/studio/whip/sess-1" });
  });

  it("reports the loss when the link fails", async () => {
    const { api } = await paired();
    const peer = new FakePeer();
    const t = transportWith(api, peer);
    const lost = new Promise<string>((r) => t.onLost(r));
    await t.connect(fakeStream());
    peer.setState("failed");
    await expect(lost).resolves.toMatch(/perdue/);
  });

  it("tolerates a brief drop (disconnected, then back)", async () => {
    const { api } = await paired();
    const peer = new FakePeer();
    const t = transportWith(api, peer);
    let fired = false;
    t.onLost(() => (fired = true));
    await t.connect(fakeStream());
    peer.setState("disconnected");
    peer.setState("connected");
    await new Promise((r) => setTimeout(r, 120));
    expect(fired).toBe(false);
  });

  it("translates 409 into a conflict: fatal for this attempt, with the time of the running live", async () => {
    const { api } = await paired();
    mock.whipStatus = 409;
    const t = transportWith(api, new FakePeer());
    const err = await t.connect(fakeStream()).catch((e) => e);
    expect(err).toBeInstanceOf(FatalError);
    expect(err.code).toBe("conflict");
    expect(err.message).toMatch(/^A live is already running since \d\d:\d\d\.$/);
  });

  describe("media link not established (ICE)", () => {
    const sessions = () => mock.requests.filter((r) => r.method === "POST" && r.url === "/api/v1/live/studio/whip").length;
    const deletes = () => mock.requests.filter((r) => r.method === "DELETE").length;

    it("single attempt: the timeout names what the peer saw, with no address in it", async () => {
      const { api } = await paired();
      const peer = new FakePeer();
      peer.autoConnect = false;
      peer.iceConnectionState = "checking";
      const t = transportWith(api, peer, { connectTimeoutMs: 30 });
      const pending = t.connect(fakeStream()).catch((e) => e);
      await new Promise((r) => setTimeout(r, 5));
      peer.emitCandidate("candidate:1 1 udp 2113937151 3f2a-b1c2.local 50000 typ host generation 0");
      peer.emitCandidate("candidate:2 1 udp 1677729535 203.0.113.9 50001 typ srflx raddr 0.0.0.0 rport 0");
      peer.emitIceError(701);
      const err = await pending;
      expect(err).toBeInstanceOf(IceNotEstablishedError);
      expect(err.message).toBe("WebRTC link not established in time. ICE diagnostics: state checking/complete, host candidates 1 (mDNS 1), srflx 1, relay 0, errors 701.");
      expect(err.message).not.toMatch(/203\.0\.113|\.local/);
      expect(sessions()).toBe(1);
      expect(deletes()).toBe(1); // the half-open server session is released
      expect(peer.closed).toBe(true);
    });

    it("the ICE budget starts at the server's answer, not at the offer: a slow signaling does not eat it", async () => {
      const { api } = await paired();
      const peer = new FakePeer();
      peer.autoConnect = false;
      const slow = { ...api.whip, offer: async (sdp: string) => (await new Promise((r) => setTimeout(r, 80)), api.whip.offer(sdp)) };
      const t = new WhipTransport({ signaling: slow, createPeer: () => peer as unknown as RTCPeerConnection, connectTimeoutMs: 50 });
      const connecting = t.connect(fakeStream());
      await new Promise((r) => setTimeout(r, 120)); // longer than connectTimeoutMs since the call, shorter since the answer
      peer.setState("connected");
      await expect(connecting).resolves.toBeUndefined();
      await t.close();
    });

    it("attempts: 2 starts again with a fresh peer and a fresh server session, and succeeds", async () => {
      const { api } = await paired();
      const peers = [new FakePeer(), new FakePeer()];
      peers[0]!.autoConnect = false; // first link never comes up
      let n = 0;
      const t = new WhipTransport({ signaling: api.whip, createPeer: () => peers[n++] as unknown as RTCPeerConnection, connectTimeoutMs: 30, attempts: 2 });
      await t.connect(fakeStream());
      expect(n).toBe(2);
      expect(peers[0]!.closed).toBe(true);
      expect(peers[1]!.closed).toBe(false);
      expect(peers[1]!.remote?.sdp).toBe("v=0\r\nanswer\r\n");
      expect(sessions()).toBe(2);
      expect(deletes()).toBe(1); // only the failed one was released
      await t.close();
      expect(deletes()).toBe(2);
    });

    it("attempts: 2 gives up after the second failure, with the diagnostics, and leaves nothing open", async () => {
      const { api } = await paired();
      const peers = [new FakePeer(), new FakePeer()];
      peers.forEach((p) => (p.autoConnect = false));
      let n = 0;
      const t = new WhipTransport({ signaling: api.whip, createPeer: () => peers[n++] as unknown as RTCPeerConnection, connectTimeoutMs: 20, attempts: 2 });
      const err = await t.connect(fakeStream()).catch((e) => e);
      expect(err).toBeInstanceOf(IceNotEstablishedError);
      expect(err.message).toMatch(/ICE diagnostics/);
      expect(n).toBe(2);
      expect(peers.every((p) => p.closed)).toBe(true);
      expect(deletes()).toBe(2);
    });

    it("a signaling refusal (409) is never retried", async () => {
      const { api } = await paired();
      mock.whipStatus = 409;
      let n = 0;
      const t = new WhipTransport({ signaling: api.whip, createPeer: () => (n++, new FakePeer() as unknown as RTCPeerConnection), attempts: 3 });
      const err = await t.connect(fakeStream()).catch((e) => e);
      expect(err).toBeInstanceOf(FatalError);
      expect(n).toBe(1);
      expect(sessions()).toBe(1);
    });

    it("close() during a retry stops it: no new peer is built", async () => {
      const { api } = await paired();
      let n = 0;
      const first = new FakePeer();
      first.autoConnect = false;
      const t = new WhipTransport({ signaling: api.whip, createPeer: () => ((n++ === 0 ? first : new FakePeer()) as unknown as RTCPeerConnection), connectTimeoutMs: 40, attempts: 3 });
      const connecting = t.connect(fakeStream()).catch((e) => e);
      await new Promise((r) => setTimeout(r, 15));
      await t.close();
      await connecting;
      expect(n).toBe(1);
    });
  });

  it("IceProbe counts candidate kinds from their text, keeps no address", () => {
    const pc = new FakePeer();
    pc.iceConnectionState = "failed";
    pc.iceGatheringState = "gathering";
    const probe = new IceProbe(pc as unknown as RTCPeerConnection);
    pc.emitCandidate("candidate:1 1 udp 1 192.168.1.20 5000 typ host");
    pc.emitCandidate("candidate:2 1 udp 1 xxxx.local 5001 typ host");
    pc.emitCandidate("candidate:3 1 udp 1 1.2.3.4 5002 typ relay raddr 0.0.0.0 rport 0");
    pc.emitIceError(701);
    pc.emitIceError(701);
    pc.emitIceError(401);
    expect(probe.describe(pc as unknown as RTCPeerConnection)).toBe("ICE diagnostics: state failed/gathering, host candidates 2 (mDNS 1), srflx 0, relay 1, errors 701,401.");
  });

  it("a network error remains retryable", async () => {
    const { api } = await paired();
    await mock.close();
    const t = transportWith(api, new FakePeer());
    const err = await t.connect(fakeStream()).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).not.toBeInstanceOf(FatalError);
    mock = await startMockSada();
  });
});

describe("instance address", () => {
  it("requires https outside local", () => {
    expect(() => normalizeBaseUrl("http://console.example.org")).toThrow(/https/);
    expect(normalizeBaseUrl("console.sadakhutbah.org/")).toBe("https://console.sadakhutbah.org");
    expect(normalizeBaseUrl("http://localhost:8080/x")).toBe("http://localhost:8080");
    // A self-hosted server on the mosque's network has no certificate.
    expect(normalizeBaseUrl("http://192.168.1.40:8090")).toBe("http://192.168.1.40:8090");
    expect(normalizeBaseUrl("192.168.1.40:8090")).toBe("http://192.168.1.40:8090");
    expect(normalizeBaseUrl("https://192.168.1.40")).toBe("https://192.168.1.40");
    expect(() => normalizeBaseUrl("http://8.8.8.8")).toThrow(/https/);
  });
});

describe("preferH264", () => {
  const codec = (mimeType: string, sdpFmtpLine?: string) => ({ mimeType, clockRate: 90000, ...(sdpFmtpLine ? { sdpFmtpLine } : {}) });
  const withCapabilities = (codecs: unknown[], run: () => void) => {
    vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs }) });
    try {
      run();
    } finally {
      vi.unstubAllGlobals();
    }
  };

  it("puts the baseline packetization-mode=1 H.264 first, then the other H.264, then the rest", () => {
    const vp8 = codec("video/VP8");
    const high = codec("video/H264", "profile-level-id=640c1f;packetization-mode=1");
    const baseline0 = codec("video/H264", "profile-level-id=42e01f;packetization-mode=0");
    const baseline1 = codec("video/H264", "profile-level-id=42e01f;packetization-mode=1");
    const setCodecPreferences = vi.fn();
    withCapabilities([vp8, high, baseline0, baseline1], () => preferH264({ setCodecPreferences } as unknown as RTCRtpTransceiver));
    expect(setCodecPreferences).toHaveBeenCalledWith([baseline1, baseline0, high, vp8]);
  });

  it("falls back to the browser default (VP8) when no H.264 is offered", () => {
    const setCodecPreferences = vi.fn();
    withCapabilities([codec("video/VP8"), codec("video/VP9")], () => preferH264({ setCodecPreferences } as unknown as RTCRtpTransceiver));
    expect(setCodecPreferences).not.toHaveBeenCalled();
  });

  it("does nothing when codec preferences are not supported, and survives a refused list", () => {
    withCapabilities([codec("video/H264", "profile-level-id=42e01f")], () => {
      expect(() => preferH264({} as unknown as RTCRtpTransceiver)).not.toThrow();
      const refuse = vi.fn(() => {
        throw new Error("InvalidModificationError");
      });
      expect(() => preferH264({ setCodecPreferences: refuse } as unknown as RTCRtpTransceiver)).not.toThrow();
    });
  });
});
