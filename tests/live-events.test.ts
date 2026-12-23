import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeLiveEvents, SadaHttpApi } from "../src/core/api/sada-api";
import type { LiveEvents, LiveEventsReply } from "../src/core/api/types";
import { LiveEventsLoop, NOT_PUBLISHING_RETRY_MS, UNSUPPORTED_RETRY_MS } from "../src/core/live/live-events";
import { createRegieStore } from "../src/core/regie/store";
import { loadRegie, pollStatus, type RegieApi } from "../src/core/regie/thunks";
import { isDirectSession, parseDirectAnswer } from "../src/main/ipc-guards";
import { startMockSada, type MockSada } from "./helpers";

const nothing: LiveEvents = { rev: 1, changed: false, offers: [], closed: [] };

/** A loop whose polls are answered by hand. */
function setup() {
  const polls: Array<{ rev: number | null; direct: boolean; resolve(e: LiveEventsReply): void; reject(e: Error): void }> = [];
  const state = { rev: 1 as number | null, server: 1 };
  const refresh = vi.fn(async () => {
    state.rev = state.server;
  });
  const onOffer = vi.fn();
  const onClosed = vi.fn();
  const onNotPublishing = vi.fn();
  const loop = new LiveEventsLoop({
    poll: (rev, direct) => new Promise((resolve, reject) => polls.push({ rev, direct, resolve, reject })),
    cancel: () => polls.at(-1)?.reject(new Error("cancelled")),
    rev: () => state.rev,
    refresh,
    onOffer,
    onClosed,
    onNotPublishing,
  });
  const flush = () => vi.advanceTimersByTimeAsync(0);
  return { loop, polls, state, refresh, onOffer, onClosed, onNotPublishing, flush };
}

describe("LiveEventsLoop", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reads the state at once when it changed, then waits from the new rev", async () => {
    const s = setup();
    s.loop.start();
    s.state.server = 2;
    s.polls[0]!.resolve({ ...nothing, rev: 2, changed: true });
    await s.flush();
    expect(s.refresh).toHaveBeenCalledTimes(1);
    expect(s.polls[1]).toMatchObject({ rev: 2 });
    s.loop.stop();
  });

  it("reads nothing for a change the store already holds (our own command)", async () => {
    const s = setup();
    s.loop.start();
    s.state.rev = 5;
    s.polls[0]!.resolve({ ...nothing, rev: 5, changed: true });
    await s.flush();
    expect(s.refresh).not.toHaveBeenCalled();
    s.loop.stop();
  });

  it("a status that lags behind the announced rev is read again, less and less often", async () => {
    const s = setup();
    s.loop.start();
    s.polls[0]!.resolve({ ...nothing, rev: 9, changed: true });
    await s.flush();
    expect(s.polls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.polls).toHaveLength(2);
    s.polls[1]!.resolve({ ...nothing, rev: 9, changed: true });
    await vi.advanceTimersByTimeAsync(399);
    expect(s.polls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.polls).toHaveLength(3);
    s.loop.stop();
  });

  it("a status read that hangs does not hold the screens' offers", async () => {
    const s = setup();
    s.refresh.mockImplementation(() => new Promise(() => undefined));
    s.loop.start();
    s.polls[0]!.resolve({ ...nothing, rev: 2, changed: true });
    await vi.advanceTimersByTimeAsync(2_200);
    expect(s.polls).toHaveLength(2);
    s.loop.stop();
  });

  it("passes on the offers and the screens gone", async () => {
    const s = setup();
    s.loop.start();
    s.polls[0]!.resolve({ ...nothing, offers: [{ session: "a", sdp: "v=0" }], closed: ["b"] });
    await s.flush();
    expect(s.onOffer).toHaveBeenCalledWith("a", "v=0");
    expect(s.onClosed).toHaveBeenCalledWith("b");
    expect(s.polls).toHaveLength(2);
    s.loop.stop();
  });

  it("tells the server at once that it can serve screens", async () => {
    const s = setup();
    s.loop.start();
    expect(s.polls[0]).toMatchObject({ direct: false });
    s.loop.setDirect(true);
    await s.flush();
    expect(s.polls[1]).toMatchObject({ direct: true });
    s.loop.stop();
  });

  it("older server (404): asked again rarely", async () => {
    const s = setup();
    s.loop.start();
    s.polls[0]!.resolve("unsupported");
    await vi.advanceTimersByTimeAsync(UNSUPPORTED_RETRY_MS - 1);
    expect(s.polls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.polls).toHaveLength(2);
    s.loop.stop();
  });

  it("not feeding the live (409): the screens are let go, and the question is asked again calmly", async () => {
    const s = setup();
    s.loop.start();
    s.polls[0]!.resolve("not_publishing");
    await vi.advanceTimersByTimeAsync(NOT_PUBLISHING_RETRY_MS - 1);
    expect(s.onNotPublishing).toHaveBeenCalledTimes(1);
    expect(s.polls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.polls).toHaveLength(2);
    s.loop.stop();
  });

  it("backs off on failures, and never hammers a server that answers nothing at once", async () => {
    const s = setup();
    s.loop.start();
    s.polls[0]!.reject(new Error("network"));
    await vi.advanceTimersByTimeAsync(1_000);
    s.polls[1]!.reject(new Error("network"));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(s.polls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    s.polls[2]!.resolve(nothing);
    await vi.advanceTimersByTimeAsync(999);
    expect(s.polls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.polls).toHaveLength(4);
    s.loop.stop();
  });

  it("stopped: an answer that arrives afterwards does nothing, and no poll follows", async () => {
    const s = setup();
    s.loop.start();
    s.loop.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.polls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("live events against the simulated server", () => {
  let mock: MockSada;
  beforeEach(async () => {
    mock = await startMockSada();
  });
  afterEach(() => mock.close());

  async function paired() {
    const api = new SadaHttpApi();
    const c = await api.pairing.start(mock.url);
    mock.approve();
    const p = await api.pairing.poll(mock.url, c.deviceCode);
    if (p.status !== "paired") throw new Error("pairing expected");
    api.useDevice({ baseUrl: mock.url, deviceId: p.deviceId, deviceSecret: p.deviceSecret, mosque: p.mosque });
    return api;
  }

  it("a scene taken in the web control room reaches the store without waiting for a poll", async () => {
    const api = await paired();
    const regie = { get: () => api.getRegie(), status: () => api.getLiveStatus() } as unknown as RegieApi;
    const store = createRegieStore({ api: regie });
    await store.dispatch(loadRegie());
    let abort = new AbortController();
    const loop = new LiveEventsLoop({
      poll: (rev, direct) => api.getLiveEvents(rev, direct, 20, (abort = new AbortController()).signal),
      cancel: () => abort.abort(),
      rev: () => store.getState().regie.rev,
      refresh: () => store.dispatch(pollStatus()),
      onOffer: () => undefined,
      onClosed: () => undefined,
      onNotPublishing: () => undefined,
    });
    loop.start();
    await vi.waitFor(() => expect(mock.requests.some((r) => r.url.endsWith("/live/events"))).toBe(true));
    const at = performance.now();
    mock.setScene("priere");
    await vi.waitFor(() => expect(store.getState().regie.server.scene).toBe("priere"), { interval: 5 });
    expect(performance.now() - at).toBeLessThan(500);
    loop.stop();
  });

  it("carries a screen's offer and the studio's answer or refusal", async () => {
    const api = await paired();
    const asked = mock.askDirect("v=0\r\noffer");
    const events = (await api.getLiveEvents(1, true, 1)) as LiveEvents;
    expect(events.offers).toEqual([{ session: expect.any(String), sdp: "v=0\r\noffer" }]);
    expect(mock.directAvailable).toBe(true);
    await api.answerScreen(events.offers[0]!.session, "v=0\r\nanswer");
    expect(await asked).toMatchObject({ sdp: "v=0\r\nanswer" });

    const second = mock.askDirect("v=0\r\nother");
    const next = (await api.getLiveEvents(1, true, 1)) as LiveEvents;
    await api.answerScreen(next.offers[0]!.session, null);
    expect(await second).toMatchObject({ refused: "full" });
  });

  it("an older server, or one that sees another publisher, is not an error", async () => {
    const api = await paired();
    mock.otherPublisher = true;
    expect(await api.getLiveEvents(1, false, 1)).toBe("not_publishing");
    mock.liveEvents = false;
    expect(await api.getLiveEvents(1, false, 1)).toBe("unsupported");
  });
});

describe("what crosses the boundaries is checked", () => {
  it("drops the unusable entries of an answer", () => {
    expect(normalizeLiveEvents(null)).toEqual({ rev: null, changed: false, offers: [], closed: [] });
    expect(
      normalizeLiveEvents({ rev: 3, changed: true, offers: [null, { session: "a" }, { session: "b", sdp: "x".repeat(70_000) }, { session: "c", sdp: "v=0" }], closed: [1, "d"] }),
    ).toEqual({ rev: 3, changed: true, offers: [{ session: "c", sdp: "v=0" }], closed: ["d"] });
  });

  it("accepts an SDP of a bounded size or a refusal, for a plain session id", () => {
    expect(parseDirectAnswer(null)).toBeNull();
    expect(parseDirectAnswer("v=0\r\n")).toBe("v=0\r\n");
    for (const bad of [undefined, "", "hello", 3, `v=0${"x".repeat(70_000)}`]) expect(parseDirectAnswer(bad)).toBeUndefined();
    expect(isDirectSession("abc")).toBe(true);
    for (const bad of ["", "..", ".", 4, "x".repeat(201)]) expect(isDirectSession(bad)).toBe(false);
  });
});
