import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineEvent, TilawaSession } from "@tilawa/core";
import type { LoadProgress, NodeTilawaOptions, Tilawa } from "@tilawa/core/node";
import { Backoff } from "../src/core/kiosk/backoff";
import type { RecitationEvent } from "../src/core/recitation/types";
import { RecitationWorkerEngine, slimPositionEvent, type TilawaModule, type WorkerInMessage, type WorkerOutMessage } from "../src/main/recitation-engine";
import { RecitationService, type RecitationWorkerHandle } from "../src/main/recitation";

function fakeWorker() {
  const sent: WorkerInMessage[] = [];
  const listeners = {
    message: new Set<(data: unknown) => void>(),
    exit: new Set<(code: number) => void>(),
  };
  let killed = false;
  const handle: RecitationWorkerHandle = {
    postMessage: (m) => sent.push(m),
    on: (ev, fn) => {
      if (ev === "message") listeners.message.add(fn as (data: unknown) => void);
      else listeners.exit.add(fn as (code: number) => void);
    },
    kill: () => {
      killed = true;
      return true;
    },
  };
  return {
    handle,
    sent,
    get killed() {
      return killed;
    },
    emitMessage: (m: WorkerOutMessage) => {
      for (const fn of listeners.message) fn(m);
    },
    emitExit: (code: number) => {
      for (const fn of listeners.exit) fn(code);
    },
  };
}

describe("RecitationWorkerEngine", () => {
  it("loads the model lazily once, reports progress, slims position events, and reuses the model across stop/start", async () => {
    const out: WorkerOutMessage[] = [];
    let listener: ((ev: EngineEvent) => void) | null = null;
    const disposedSessions: number[] = [];
    const pushed: Float32Array[] = [];
    let sessionSeq = 0;
    const createTilawa = vi.fn(async (opts?: NodeTilawaOptions) => {
      opts?.onProgress?.({ stage: "model", loaded: 34_000_000, total: 68_000_000, fraction: 0.5, fromCache: false } as LoadProgress);
      opts?.onProgress?.({ stage: "model", loaded: 68_000_000, total: 68_000_000, fraction: 1, fromCache: false } as LoadProgress);
      const fake: Partial<Tilawa> = {
        model: { id: "tilawa-v3", version: "1", sha256: "abc", tier: "full", backend: "onnxruntime-node", fallbacks: [] },
        startFreeRecitation: () => {
          const id = ++sessionSeq;
          const sess: Partial<TilawaSession> = {
            subscribe: (fn) => {
              listener = fn;
              return () => {
                if (listener === fn) listener = null;
              };
            },
            pushAudio: async (samples) => {
              pushed.push(samples);
              return [];
            },
            dispose: () => {
              disposedSessions.push(id);
            },
          };
          return sess as TilawaSession;
        },
        dispose: vi.fn(async () => undefined),
      };
      return fake as Tilawa;
    });

    const engine = new RecitationWorkerEngine((m) => out.push(m), async () => ({ createTilawa }) as TilawaModule);
    await engine.start("/tmp/cache", "https://assets.example/v3/");

    expect(createTilawa).toHaveBeenCalledTimes(1);
    expect(createTilawa).toHaveBeenCalledWith(
      expect.objectContaining({ telemetry: false, cacheDir: "/tmp/cache", assetBase: "https://assets.example/v3/" }),
    );
    expect(out.filter((m) => m.type === "status").map((m) => m.status)).toEqual([
      { phase: "loading", progress: 0, error: null },
      { phase: "loading", progress: 50, error: null },
      { phase: "loading", progress: 100, error: null },
      { phase: "listening", progress: null, error: null },
    ]);

    // Emits slimmed position event and ignores checker events.
    listener!({
      type: "position",
      v: 1,
      timeMs: 1200,
      referenceVersion: "ref-v3",
      expected: null,
      state: "locked",
      observed: [
        {
          word: { surah: 53, ayah: 2, word: 3 },
          span: { start: { surah: 53, ayah: 2, word: 1 }, end: { surah: 53, ayah: 2, word: 3 } },
          confidence: 0.91,
          cost: 0.05,
          per: 0.02,
        },
      ],
    });
    expect(out.at(-1)).toEqual({
      type: "position",
      event: { timeMs: 1200, state: "locked", best: { surah: 53, ayah: 2, word: 3, confidence: 0.91 } },
    });

    // Audio forwarded while listening.
    engine.pushAudio(new Float32Array([0.1, 0.2]));
    expect(pushed).toHaveLength(1);

    // Stop frees session, keeps model loaded.
    engine.stop();
    expect(disposedSessions).toEqual([1]);

    // Second start reuses loaded model without calling createTilawa again.
    await engine.start("/tmp/cache");
    expect(createTilawa).toHaveBeenCalledTimes(1);
    expect(sessionSeq).toBe(2);

    await engine.dispose();
  });

  it("isolates load failures and reports error status without throwing", async () => {
    const out: WorkerOutMessage[] = [];
    const engine = new RecitationWorkerEngine(
      (m) => out.push(m),
      async () => ({ createTilawa: async () => Promise.reject(new Error("network offline")) }),
    );
    await engine.start("/tmp/cache");
    expect(out.filter((m) => m.type === "status").at(-1)).toEqual({
      type: "status",
      status: { phase: "error", progress: null, error: "network offline" },
    });
  });

  it("ignores non-position events in slimPositionEvent", () => {
    expect(
      slimPositionEvent({
        type: "capabilities",
        v: 1,
        modelVersion: "m",
        referenceVersion: "r",
        supported: [],
        unsupported: [],
      }),
    ).toBeNull();
  });
});

describe("RecitationService", () => {
  it("spawns lazily on first start, keeps worker alive across stop, and forwards audio only while listening", () => {
    const workers: ReturnType<typeof fakeWorker>[] = [];
    const events: RecitationEvent[] = [];
    const service = new RecitationService({
      cacheDir: "/tmp/tilawa",
      assetBase: "https://mirror.example/v3/",
      spawnWorker: () => {
        const w = fakeWorker();
        workers.push(w);
        return w.handle;
      },
      onEvent: (e) => events.push(e),
      log: () => undefined,
    });

    // Lazy: no worker before first start().
    expect(workers).toHaveLength(0);

    service.start();
    expect(workers).toHaveLength(1);
    expect(workers[0]!.sent).toEqual([{ type: "start", cacheDir: "/tmp/tilawa", assetBase: "https://mirror.example/v3/" }]);

    // Audio ignored while still loading.
    service.pushAudio(new Float32Array([0.5]));
    expect(workers[0]!.sent).toHaveLength(1);

    // Worker transitions to listening -> audio is forwarded.
    workers[0]!.emitMessage({ type: "status", status: { phase: "listening", progress: null, error: null } });
    service.pushAudio(new Float32Array([0.5]));
    expect(workers[0]!.sent).toHaveLength(2);
    expect(workers[0]!.sent[1]!.type).toBe("audio");

    // Stop sends stop message but does NOT kill worker (model stays cached in memory).
    service.stop();
    expect(workers[0]!.killed).toBe(false);
    expect(workers[0]!.sent.at(-1)).toEqual({ type: "stop" });

    // Second start reuses the same worker process.
    service.start();
    expect(workers).toHaveLength(1);

    // Dispose kills worker cleanly.
    service.dispose();
    expect(workers[0]!.killed).toBe(true);
  });

  it("restarts a crashed worker with bounded backoff when tracking is active", () => {
    vi.useFakeTimers();
    try {
      const workers: ReturnType<typeof fakeWorker>[] = [];
      const events: RecitationEvent[] = [];
      const service = new RecitationService({
        cacheDir: "/tmp/tilawa",
        spawnWorker: () => {
          const w = fakeWorker();
          workers.push(w);
          return w.handle;
        },
        onEvent: (e) => events.push(e),
        log: () => undefined,
        maxRestarts: 2,
        backoff: new Backoff({ baseMs: 1_000, maxMs: 4_000, jitter: 0 }),
      });

      service.start();
      expect(workers).toHaveLength(1);

      // Crash 1 -> restarts after 1 s
      workers[0]!.emitExit(1);
      expect(events.at(-1)).toMatchObject({ kind: "status", status: { phase: "error" } });
      vi.advanceTimersByTime(999);
      expect(workers).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(workers).toHaveLength(2);

      // Crash 2 -> restarts after 2 s
      workers[1]!.emitExit(1);
      vi.advanceTimersByTime(2_000);
      expect(workers).toHaveLength(3);

      // Crash 3 -> maxRestarts (2) exhausted, does not loop forever
      workers[2]!.emitExit(1);
      vi.advanceTimersByTime(60_000);
      expect(workers).toHaveLength(3);

      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("RecitationService retries and prefetch", () => {
  const setup = (options: { supported?: boolean } = {}) => {
    const workers: ReturnType<typeof fakeWorker>[] = [];
    const events: RecitationEvent[] = [];
    const service = new RecitationService({
      cacheDir: "/tmp/tilawa",
      spawnWorker: () => {
        const w = fakeWorker();
        workers.push(w);
        return w.handle;
      },
      onEvent: (e) => events.push(e),
      log: () => undefined,
      retryBackoff: new Backoff({ baseMs: 5_000, maxMs: 60_000, jitter: 0 }),
      backoff: new Backoff({ baseMs: 1_000, maxMs: 4_000, jitter: 0 }),
      ...options,
    });
    const types = () => (workers.at(-1)?.sent ?? []).map((m) => m.type);
    return { service, workers, events, types };
  };
  const failed: WorkerOutMessage = { type: "status", status: { phase: "error", progress: null, error: "network offline" } };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("retries a failed load or inference for as long as tracking is requested, from 5 s up to 60 s", () => {
    const { service, workers, events, types } = setup();
    service.start();
    for (const wait of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
      const before = types().length;
      workers[0]!.emitMessage(failed);
      vi.advanceTimersByTime(wait - 1);
      expect(types()).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(types().slice(before)).toEqual(["start"]);
    }
    expect(events.at(-1)).toMatchObject({ kind: "status", status: { phase: "error", error: "Recitation tracking unavailable (network offline)." } });

    const before = types().length;
    workers[0]!.emitMessage(failed);
    service.stop();
    vi.advanceTimersByTime(120_000);
    expect(types().slice(before)).toEqual(["stop"]);
    service.dispose();
  });

  it("prefetches the model once, retrying until it succeeds", () => {
    const { service, workers, types, events } = setup();
    service.prefetch();
    service.prefetch();
    expect(types()).toEqual(["prefetch"]);

    workers[0]!.emitMessage({ type: "prefetched", ok: false });
    vi.advanceTimersByTime(5_000);
    expect(types()).toEqual(["prefetch", "prefetch"]);

    workers[0]!.emitMessage({ type: "prefetched", ok: true });
    service.prefetch();
    vi.advanceTimersByTime(120_000);
    expect(types()).toEqual(["prefetch", "prefetch"]);
    // Silent: nothing was asked to track.
    expect(events).toEqual([]);
    service.dispose();
  });

  it("resumes the prefetch after a tracking session that never got the model", () => {
    const { service, workers, types } = setup();
    service.prefetch();
    service.start();
    workers[0]!.emitMessage({ type: "prefetched", ok: false });
    workers[0]!.emitMessage(failed);
    service.stop();
    vi.advanceTimersByTime(60_000);
    expect(types()).toEqual(["prefetch", "start", "stop", "prefetch"]);
    service.dispose();
  });

  it("starts nothing on a computer the runtime does not support", () => {
    const { service, workers, events } = setup({ supported: false });
    service.prefetch();
    service.start();
    service.stop();
    expect(workers).toHaveLength(0);
    expect(events).toEqual([]);
    expect(service.getStatus().phase).toBe("unsupported");
    service.dispose();
  });
});

describe("RecitationWorkerEngine prefetch", () => {
  it("loads silently, and a start during the load reports it", async () => {
    const out: WorkerOutMessage[] = [];
    let finish!: (t: Tilawa) => void;
    const loading = new Promise<Tilawa>((resolve) => (finish = resolve));
    const createTilawa = vi.fn(() => loading);
    const engine = new RecitationWorkerEngine((m) => out.push(m), async () => ({ createTilawa }));
    const statuses = () => out.flatMap((m) => (m.type === "status" ? [m.status.phase] : []));

    const prefetched = engine.prefetch("/tmp/cache");
    expect(statuses()).toEqual([]);
    const started = engine.start("/tmp/cache");
    await Promise.resolve();
    expect(statuses()).toEqual(["loading"]);

    const session = { subscribe: () => () => undefined, pushAudio: async () => [], dispose: () => undefined };
    finish({ model: { id: "m", backend: "cpu" }, startFreeRecitation: () => session, dispose: async () => undefined } as unknown as Tilawa);
    await Promise.all([prefetched, started]);
    expect(createTilawa).toHaveBeenCalledTimes(1);
    expect(out.filter((m) => m.type === "prefetched")).toEqual([{ type: "prefetched", ok: true }]);
    expect(statuses()).toEqual(["loading", "listening"]);
  });
});
