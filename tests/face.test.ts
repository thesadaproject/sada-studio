import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { MinbarWatch, SETTLED_S, worthSending } from "../src/core/face/minbar";
import { decodeFaces, FRAME_BYTES, INPUT_SIZE, toInput, type Face } from "../src/core/face/yunet";
import { FaceService, type FaceWorkerHandle } from "../src/main/face-service";
import type { FaceWorkerIn, FaceWorkerOut } from "../src/main/face-worker";
import { parseFaceFrame } from "../src/main/ipc-guards";

const face = (x: number, y = 100): Face => ({ x, y, w: 40, h: 48, score: 0.9 });
const STEP = 1 / 3;

function settle(seq: Face[][], step = STEP): number {
  const w = new MinbarWatch();
  return seq.reduce((_, faces, i) => w.update(faces, i * step).settledS, 0);
}
const times = (n: number, f: (i: number) => Face[]) => Array.from({ length: n }, (_, i) => f(i));

describe("who stays at the minbar", () => {
  it("counts someone who stays, swaying or turning away for an instant", () => {
    expect(settle(times(16, (i) => [face(300 + (i % 3) * 8)]))).toBeGreaterThanOrEqual(4);
    expect(settle(times(18, (i) => (i >= 6 && i <= 8 ? [] : [face(300)])))).toBeGreaterThanOrEqual(4);
  });

  it("ignores someone walking past, even in front of the imam", () => {
    expect(settle(times(18, (i) => [face(20 + i * 30)]))).toBeLessThan(4);
    expect(settle(times(18, (i) => [face(300), face(20 + i * 30)]))).toBeGreaterThanOrEqual(4);
  });

  it("ignores stray detections and whoever has left", () => {
    expect(settle(times(40, (i) => (i % 5 === 0 ? [face(300)] : [])))).toBe(0);
    expect(settle(times(24, (i) => (i < 15 ? [face(300)] : [])))).toBe(0);
  });

  it("still works at one picture a second, the pace once the camera is on air", () => {
    expect(settle(times(6, () => [face(300)]), 1)).toBe(5);
  });

  it("says how long nobody has been seen, and nothing before the first face", () => {
    const w = new MinbarWatch();
    expect(w.update([], 0).absenceS).toBeNull();
    w.update([face(300)], 1);
    expect(w.update([], 31).absenceS).toBe(30);
  });

  it("does not take the room for the imam once they have left", () => {
    const w = new MinbarWatch();
    const room = { ...face(500), w: 24 };
    expect(w.update([room], 0).absenceS).toBe(0); // a very wide shot: the only faces there are
    w.update([face(300), room], 1);
    expect(w.update([room], 31)).toEqual({ absenceS: 30, settledS: 0 });
  });

  it("reports every 2 s, and at once when the imam takes place or leaves", () => {
    const prev = { report: { absenceS: 0, settledS: 3.9 }, atS: 10 };
    expect(worthSending(null, prev.report, 10)).toBe(true);
    expect(worthSending(prev, { absenceS: 0, settledS: 3.95 }, 10.3)).toBe(false);
    expect(worthSending(prev, { absenceS: 0, settledS: SETTLED_S }, 10.3)).toBe(true);
    expect(worthSending(prev, prev.report, 12)).toBe(true);
  });
});

describe("the face model", () => {
  it("lays the pixels out in planes, blue first", () => {
    const rgba = new Uint8Array(FRAME_BYTES);
    rgba.set([1, 2, 3, 255], 4 * 641); // x = 1, y = 1
    const plane = INPUT_SIZE * INPUT_SIZE;
    const t = toInput(rgba, new Float32Array(3 * plane));
    const at = INPUT_SIZE + 1;
    expect([t[at], t[at + plane], t[at + 2 * plane]]).toEqual([3, 2, 1]);
  });

  it("reads the boxes and keeps one per person", () => {
    const out: Record<string, Float32Array> = {};
    for (const s of [8, 16, 32]) {
      const n = (INPUT_SIZE / s) ** 2;
      out[`cls_${s}`] = new Float32Array(n);
      out[`obj_${s}`] = new Float32Array(n);
      out[`bbox_${s}`] = new Float32Array(4 * n);
    }
    const put = (i: number, score: number) => {
      out.cls_16![i] = score;
      out.obj_16![i] = score;
      out.bbox_16!.set([0.5, 0.5, Math.log(3), Math.log(4)], 4 * i);
    };
    put(5 * 40 + 10, 0.9);
    put(5 * 40 + 11, 0.8); // the same face, one cell to the right
    put(20 * 40 + 30, 0.5); // too unsure
    const faces = decodeFaces(out);
    expect(faces).toHaveLength(1);
    expect(faces[0]!.x + faces[0]!.w / 2).toBeCloseTo(10.5 * 16);
    expect(faces[0]!.h).toBeCloseTo(64);
    expect(() => decodeFaces({})).toThrow(/unexpected face model/);
  });

  it("is the model file the application ships, and one the runtime can load", async () => {
    const ort = await import("onnxruntime-node").catch(() => null);
    if (!ort) return; // no binary for this computer
    const s = await ort.InferenceSession.create(readFileSync(new URL("../src/main/models/face_detection_yunet_2023mar.onnx", import.meta.url)));
    const empty = new ort.Tensor("float32", new Float32Array(3 * INPUT_SIZE * INPUT_SIZE), [1, 3, INPUT_SIZE, INPUT_SIZE]);
    const out = await s.run({ [s.inputNames[0]!]: empty });
    expect(decodeFaces(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.data as Float32Array])))).toEqual([]);
  });

  it("accepts one exact picture from the window and nothing else", () => {
    expect(parseFaceFrame(new Uint8Array(FRAME_BYTES))).not.toBeNull();
    for (const bad of [new Uint8Array(4), "x", null, new ArrayBuffer(FRAME_BYTES)]) expect(parseFaceFrame(bad)).toBeNull();
  });
});

class FakeWorker implements FaceWorkerHandle {
  readonly got: FaceWorkerIn[] = [];
  killed = false;
  private message: (m: FaceWorkerOut) => void = () => undefined;
  private exit: () => void = () => undefined;
  constructor(private readonly answer: ((w: FakeWorker) => void) | null) {}
  postMessage(m: FaceWorkerIn) {
    this.got.push(m);
    if (m.type === "frame") this.answer?.(this);
  }
  on(event: "message" | "exit", l: never) {
    if (event === "message") this.message = l;
    else this.exit = l;
  }
  say(m: FaceWorkerOut) {
    this.message(m);
  }
  crash() {
    this.exit();
  }
  kill() {
    return (this.killed = true);
  }
}

function service(answer: ((w: FakeWorker) => void) | null, opts: { reply?: "ok" | "unsupported"; supported?: boolean } = {}) {
  const clock = { ms: 0 };
  const workers: FakeWorker[] = [];
  const send = vi.fn(async () => opts.reply ?? ("ok" as const));
  const s = new FaceService({
    spawn: () => {
      const w = new FakeWorker(answer);
      workers.push(w);
      return w;
    },
    model: () => new Uint8Array(1),
    send,
    log: () => undefined,
    supported: opts.supported ?? true,
    now: () => clock.ms,
    timeoutMs: 20,
  });
  return { s, workers, send, clock };
}
const frame = new Uint8Array(FRAME_BYTES);

describe("the service", () => {
  it("tells the server when the imam has taken place", async () => {
    const { s, send, clock, workers } = service((w) => w.say({ type: "faces", faces: [face(300)] }));
    for (; clock.ms <= 5_000; clock.ms += 333) expect(await s.look(frame)).toBe(true);
    const reports = send.mock.calls.map((c) => (c as unknown as [{ settledS: number }])[0].settledS);
    expect(reports.some((v) => v >= SETTLED_S)).toBe(true);
    expect(send.mock.calls.length).toBeLessThanOrEqual(5);
    expect(workers).toHaveLength(1);
    expect(workers[0]!.got[0]!.type).toBe("model");
  });

  it("forgets what it saw before a pause", async () => {
    const { s, send, clock } = service((w) => w.say({ type: "faces", faces: [face(300)] }));
    await s.look(frame);
    clock.ms = 60_000;
    await s.look(frame);
    expect(send).toHaveBeenLastCalledWith({ absenceS: 0, settledS: 0 });
  });

  it("stops for good with an older server, or without a runtime for this computer", async () => {
    const old = service((w) => w.say({ type: "faces", faces: [] }), { reply: "unsupported" });
    await old.s.look(frame);
    expect(await old.s.look(frame)).toBe(false);
    expect(old.workers[0]!.killed).toBe(true);
    const intelMac = service(null, { supported: false });
    expect(await intelMac.s.look(frame)).toBe(false);
    expect(intelMac.workers).toHaveLength(0);
  });

  it("replaces a worker that crashes, fails or hangs, after a delay, and never rejects", async () => {
    for (const answer of [(w: FakeWorker) => w.crash(), (w: FakeWorker) => w.say({ type: "error", message: "x" }), null]) {
      const { s, workers, send, clock } = service(answer);
      expect(await s.look(frame)).toBe(true);
      expect(await s.look(frame)).toBe(true); // too early: nothing is started
      expect(workers).toHaveLength(1);
      expect(workers[0]!.killed).toBe(true);
      clock.ms = 6_000;
      await s.look(frame);
      expect(workers).toHaveLength(2);
      expect(send).not.toHaveBeenCalled(); // the server hears nothing rather than something false
    }
  });
});
