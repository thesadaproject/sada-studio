import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CaptionsReply, CaptionsStatus } from "../src/core/captions/protocol";
import type { Utterance } from "../src/core/captions/segmenter";
import { CaptionsEngine, type CaptionsWorkerIn, type CaptionsWorkerOut } from "../src/main/captions-engine";
import { CaptionsService, type CaptionsWorkerHandle } from "../src/main/captions-service";

const HEARD = { text: "نص", lang: "ar" as const, sure: true, confidence: null, model: "m", words: [] };
const ok = (o: Partial<Extract<CaptionsReply, { kind: "ok" }>> = {}): CaptionsReply => ({ kind: "ok", wanted: true, warm: false, translate: [], ...o });
const ask = (id: number) => ({ id, text: "نص", prompt: `prompt ${id}` });

class FakeWorker implements CaptionsWorkerHandle {
  got: CaptionsWorkerIn[] = [];
  killed = false;
  private onMessage: (m: CaptionsWorkerOut) => void = () => undefined;
  private onExit: () => void = () => undefined;
  postMessage(m: CaptionsWorkerIn) {
    this.got.push(m);
  }
  on(event: "message" | "exit", cb: never) {
    if (event === "message") this.onMessage = cb;
    else this.onExit = cb;
  }
  kill() {
    return (this.killed = true);
  }
  say(m: CaptionsWorkerOut) {
    this.onMessage(m);
  }
  exit() {
    this.onExit();
  }
  get types() {
    return this.got.map((m) => m.type);
  }
}

function setup(o: { ready?: boolean; supported?: boolean; translate?: (prompt: string) => Promise<string> } = {}) {
  const workers: FakeWorker[] = [];
  const closed = vi.fn();
  const statuses: CaptionsStatus[] = [];
  const sent: { n: number; run: string; state: string; heard: { id: number; age_ms: number }[]; translated: unknown[] }[] = [];
  const reply = { next: async (): Promise<CaptionsReply> => ok() };
  const models = { folder: "/models", ready: vi.fn(() => o.ready ?? true), fetch: vi.fn(async (_o: { gentle: () => boolean; onProgress: (p: number) => void }) => undefined) };
  const translate = vi.fn(o.translate ?? (async (prompt: string) => `fr ${prompt}`));
  const service = new CaptionsService({
    supported: o.supported ?? true,
    threads: 4,
    models,
    spawn: () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    translator: () => ({ ready: Promise.resolve(), translate, close: closed }),
    send: (body) => {
      sent.push(body as (typeof sent)[number]);
      return reply.next();
    },
    onStatus: (s) => statuses.push(s),
    log: () => undefined,
  });
  /** A live on air, models loaded. */
  const onAir = async () => {
    service.setAllowed(true);
    service.start();
    await vi.advanceTimersByTimeAsync(10);
    workers.at(-1)!.say({ type: "ready" });
    await vi.advanceTimersByTimeAsync(300);
  };
  const hear = (n = 1) => {
    for (let i = 0; i < n; i++) workers.at(-1)!.say({ type: "heard", heard: HEARD, ageMs: 100, durationMs: 5000, levels: [] });
  };
  return { service, workers, closed, statuses, sent, reply, models, translate, onAir, hear };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("the captions made on this computer", () => {
  it("says nothing to a server that did not ask, nor outside a live", async () => {
    const t = setup();
    t.service.start();
    await vi.advanceTimersByTimeAsync(20_000);
    t.service.stop();
    t.service.setAllowed(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.sent).toEqual([]);
    expect(t.workers).toEqual([]);
  });

  it("loads, listens, and reports every 2 s with the same run and one more each time", async () => {
    const t = setup();
    await t.onAir();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.workers[0]!.types).toEqual(["load", "run"]);
    expect(t.sent[0]!.state).toBe("off");
    expect(t.sent.at(-1)!.state).toBe("local");
    expect(t.sent.map((r) => r.n)).toEqual(t.sent.map((_, i) => i + 1));
    expect(new Set(t.sent.map((r) => r.run)).size).toBe(1);
    expect(t.sent[0]!.run).toMatch(/^[a-f0-9]{8,32}$/);
    expect(t.sent.length).toBeLessThanOrEqual(7);
    expect(t.service.status).toEqual({ state: "local", progress: null, listening: true });
  });

  it("sends what it hears at once, translates what it is given once, and sends it back", async () => {
    const t = setup();
    await t.onAir();
    const before = t.sent.length;
    t.reply.next = async () => ok({ translate: [ask(12)] });
    t.hear();
    await vi.advanceTimersByTimeAsync(600);
    expect(t.sent[before]!.heard).toEqual([expect.objectContaining({ id: 1, text: "نص" })]);
    expect(t.sent[before]!.heard[0]!.age_ms).toBeLessThan(400);
    expect(t.sent[before + 1]!.translated).toEqual([{ id: 12, text: "fr prompt 12" }]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.translate).toHaveBeenCalledTimes(1); // though every answer repeats it
  });

  it("never exceeds what one report may hold, nor five reports a second", async () => {
    const t = setup();
    await t.onAir();
    const before = t.sent.length;
    t.hear(10);
    await vi.advanceTimersByTimeAsync(999);
    const reports = t.sent.slice(before);
    expect(reports.map((r) => r.heard.length)).toEqual([4, 4, 2]);
  });

  it("sends an unanswered report again as it was, only older", async () => {
    const t = setup();
    await t.onAir();
    t.reply.next = () => Promise.reject(new Error("network"));
    t.hear();
    await vi.advanceTimersByTimeAsync(300);
    const lost = t.sent.at(-1)!;
    t.hear();
    t.reply.next = async () => ok();
    await vi.advanceTimersByTimeAsync(2_000);
    const again = t.sent.find((r) => r !== lost && r.n === lost.n)!;
    expect(again.heard.map((h) => h.id)).toEqual([1]);
    expect(again.heard[0]!.age_ms).toBeGreaterThan(lost.heard[0]!.age_ms);
    await vi.advanceTimersByTimeAsync(300);
    expect(t.sent.at(-1)).toMatchObject({ n: lost.n + 1, heard: [{ id: 2 }] });
  });

  it("stops listening when the server has been silent for 10 s: another does the work", async () => {
    const t = setup();
    await t.onAir();
    t.reply.next = () => Promise.reject(new Error("network"));
    await vi.advanceTimersByTimeAsync(14_000);
    expect(t.workers[0]!.types.at(-1)).toBe("pause");
    t.reply.next = async () => ok();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(t.workers[0]!.types.at(-1)).toBe("run");
  });

  it("gives nothing to the models while the microphone is cut", async () => {
    const t = setup();
    await t.onAir();
    t.service.setMuted(true);
    t.service.push(new Float32Array(1600));
    t.hear();
    await vi.advanceTimersByTimeAsync(300);
    expect(t.workers[0]!.types).toEqual(["load", "run", "pause"]);
    expect(t.sent.at(-1)).toMatchObject({ state: "paused", heard: [] });
    t.service.setMuted(false);
    t.service.push(new Float32Array(1600));
    expect(t.workers[0]!.types).toEqual(["load", "run", "pause", "run", "audio"]);
  });

  it("only loads the models for a khutba that is coming, and frees the memory once it is over", async () => {
    const t = setup();
    t.reply.next = async () => ok({ wanted: false, warm: true });
    await t.onAir();
    expect(t.workers[0]!.types).toEqual(["load"]);
    expect(t.service.status.listening).toBe(false);
    t.reply.next = async () => ok({ wanted: false });
    await vi.advanceTimersByTimeAsync(50_000);
    expect(t.workers[0]!.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(t.workers[0]!.killed).toBe(true);
    expect(t.closed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(t.sent.at(-1)!.state).toBe("off");
  });

  it("gives up for the whole live when it cannot keep up, whatever is asked afterwards", async () => {
    const t = setup();
    await t.onAir();
    for (let s = 0; s < 14; s++) {
      t.workers[0]!.say({ type: "lag", ms: 9_000 });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(t.sent.at(-1)!.state).toBe("slow");
    expect(t.workers[0]!.killed).toBe(true);
    expect(t.closed).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(t.workers).toHaveLength(1);
    expect(new Set(t.sent.slice(-50).map((r) => r.state))).toEqual(new Set(["slow"]));
    expect(t.service.status).toMatchObject({ state: "slow", listening: false });
    t.service.stop();
    t.service.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(t.workers).toHaveLength(2);
  });

  it("counts translations that wait, and a worker that says nothing any more, as being late", async () => {
    const slow = setup({ translate: () => new Promise(() => undefined) });
    await slow.onAir();
    slow.reply.next = async () => ok({ translate: [ask(1)] });
    for (let s = 0; s < 22; s++) {
      slow.workers[0]!.say({ type: "lag", ms: 0 });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(slow.sent.at(-1)!.state).toBe("slow");
    const quiet = setup();
    await quiet.onAir();
    await vi.advanceTimersByTimeAsync(22_000);
    expect(quiet.sent.at(-1)!.state).toBe("slow");
  });

  it("starts again after a crash, three times at most in a live", async () => {
    const t = setup();
    await t.onAir();
    t.workers[0]!.exit();
    await vi.advanceTimersByTimeAsync(300);
    expect(t.sent.at(-1)!.state).toBe("starting");
    await vi.advanceTimersByTimeAsync(2_000);
    t.workers[1]!.say({ type: "error", message: "memory" });
    await vi.advanceTimersByTimeAsync(2_300);
    t.workers[2]!.exit();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.workers).toHaveLength(3);
    expect(t.closed).toHaveBeenCalledTimes(3);
    expect(t.sent.at(-1)!.state).toBe("off");
  });

  it("leaves everything to the server on a computer that cannot do it", async () => {
    const t = setup({ supported: false, ready: false });
    t.service.setAllowed(true);
    t.service.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.sent.at(-1)!.state).toBe("off");
    expect(t.models.fetch).not.toHaveBeenCalled();
    expect(t.workers).toEqual([]);
    expect(t.service.status.listening).toBe(false);
  });

  it("asks an older server again rarely, a refusal every 5 s, and waits as told when it is busy", async () => {
    const count = async (answer: CaptionsReply, ms: number) => {
      const t = setup();
      t.reply.next = async () => answer;
      t.service.setAllowed(true);
      t.service.start();
      await vi.advanceTimersByTimeAsync(ms);
      expect(t.workers).toEqual([]);
      return t.sent.length;
    };
    expect(await count({ kind: "unsupported" }, 500_000)).toBe(1);
    expect(await count({ kind: "refused" }, 14_000)).toBe(3);
    expect(await count({ kind: "busy", retryAfterS: 10 }, 9_000)).toBe(1);
  });

  it("does not send a refused report again", async () => {
    const t = setup();
    await t.onAir();
    t.reply.next = async () => ({ kind: "invalid" });
    t.hear();
    await vi.advanceTimersByTimeAsync(300);
    t.reply.next = async () => ok();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.sent.filter((r) => r.heard.length > 0)).toHaveLength(1);
  });

  it("downloads the models ahead of any live, gently during one, and tries again later", async () => {
    const t = setup({ ready: false });
    let finish: (e?: Error) => void = () => undefined;
    t.models.fetch.mockImplementation(({ onProgress }) => {
      onProgress(42);
      return new Promise<undefined>((resolve, reject) => (finish = (e) => (e ? reject(e) : resolve(undefined))));
    });
    t.service.setAllowed(true);
    expect(t.service.status).toEqual({ state: "downloading", progress: 42, listening: false });
    const { gentle } = t.models.fetch.mock.calls[0]![0];
    expect(gentle()).toBe(false);
    t.service.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(gentle()).toBe(true);
    expect(t.sent[0]!.state).toBe("downloading");
    finish(new Error("network"));
    await vi.advanceTimersByTimeAsync(300);
    expect(t.sent.at(-1)!.state).toBe("off");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(t.models.fetch).toHaveBeenCalledTimes(2);
    t.models.ready.mockReturnValue(true);
    finish();
    await vi.advanceTimersByTimeAsync(300);
    expect(t.workers).toHaveLength(1);
  });

  it("stops everything with the application", async () => {
    const t = setup();
    await t.onAir();
    t.service.dispose();
    const { length } = t.sent;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.workers[0]!.killed).toBe(true);
    expect(t.closed).toHaveBeenCalled();
    expect(t.sent).toHaveLength(length);
  });
});

describe("the captions process", () => {
  const speech = (seconds: number, level = 0.5) => new Float32Array(seconds * 16_000).fill(level);

  function engine(recognise: (u: Utterance) => Promise<typeof HEARD | null>) {
    const out: CaptionsWorkerOut[] = [];
    const e = new CaptionsEngine({ load: async () => ({ recognise }), voice: async () => (f) => f[0] !== 0, emit: (m) => out.push(m) });
    return { e, out, heard: () => out.filter((m) => m.type === "heard") };
  }

  it("says what it heard and how long ago it ended", async () => {
    const { e, out, heard } = engine(async () => HEARD);
    await e.handle({ type: "load", folder: "", threads: 1 });
    expect(out).toEqual([{ type: "ready" }]);
    await e.handle({ type: "audio", pcm: speech(6) });
    await e.handle({ type: "run" });
    await e.handle({ type: "audio", pcm: speech(5) });
    await e.handle({ type: "audio", pcm: speech(1, 0) });
    await vi.advanceTimersByTimeAsync(1);
    expect(heard()).toHaveLength(1);
    expect(heard()[0]).toMatchObject({ heard: HEARD, durationMs: expect.closeTo(5450, -2) });
  });

  it("drops what was being listened to when the microphone is cut, and speech that waited too long", async () => {
    let answer: (h: typeof HEARD) => void = () => undefined;
    const recognise = vi.fn((_u: Utterance) => new Promise<typeof HEARD>((r) => (answer = r)));
    const { e, heard } = engine(recognise);
    await e.handle({ type: "load", folder: "", threads: 1 });
    const say = async () => {
      await e.handle({ type: "audio", pcm: speech(5) });
      await e.handle({ type: "audio", pcm: speech(1, 0) });
    };
    await e.handle({ type: "run" });
    await say();
    await e.handle({ type: "pause" });
    await e.handle({ type: "run" });
    answer(HEARD);
    await vi.advanceTimersByTimeAsync(1);
    expect(heard()).toEqual([]);
    await say();
    await say();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(e.lagMs).toBeGreaterThanOrEqual(9_000);
    await vi.advanceTimersByTimeAsync(4_000);
    answer(HEARD);
    await vi.advanceTimersByTimeAsync(1);
    expect(heard()).toHaveLength(1);
    expect(recognise).toHaveBeenCalledTimes(2);
    expect(e.lagMs).toBe(0);
  });

  it("reports a model that cannot be loaded or that fails", async () => {
    const out: CaptionsWorkerOut[] = [];
    const e = new CaptionsEngine({ load: () => Promise.reject(new Error("no file")), voice: async () => () => true, emit: (m) => out.push(m) });
    await e.handle({ type: "load", folder: "", threads: 1 });
    expect(out).toEqual([{ type: "error", message: "no file" }]);
  });
});
