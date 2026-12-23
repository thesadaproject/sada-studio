/**
 * Pictures of the camera in, reports to the server out (no Electron import: tested as is).
 *
 * One picture at a time: `look` answers once it has been dealt with, which is what paces the renderer. It answers
 * false when there is no point in sending more (older server, computer that cannot run the model). A worker that
 * crashes or does not answer is replaced, less and less often; meanwhile the server, no longer told anything, falls
 * back on the voice.
 */
import { Backoff } from "../core/kiosk/backoff";
import { MinbarWatch, worthSending, type MinbarReport } from "../core/face/minbar";
import type { Face } from "../core/face/yunet";
import type { FaceWorkerIn, FaceWorkerOut } from "./face-worker";

export interface FaceWorkerHandle {
  postMessage(message: FaceWorkerIn): void;
  on(event: "message", listener: (data: FaceWorkerOut) => void): void;
  on(event: "exit", listener: () => void): void;
  kill(): boolean;
}

export interface FaceServiceDeps {
  spawn: () => FaceWorkerHandle;
  model: () => Uint8Array;
  send: (report: MinbarReport) => Promise<"ok" | "unsupported">;
  log: (message: string) => void;
  supported: boolean;
  now?: () => number;
  timeoutMs?: number;
}

/** No picture for this long: another live, or another camera; what was seen before says nothing about now. */
const STALE_S = 10;

export class FaceService {
  private worker: FaceWorkerHandle | null = null;
  private pending: ((faces: Face[] | null) => void) | null = null;
  private retryAtS = 0;
  private readonly backoff = new Backoff({ baseMs: 5_000, maxMs: 300_000 });
  private readonly watch = new MinbarWatch();
  private lastLookS: number | null = null;
  private sent: { report: MinbarReport; atS: number } | null = null;
  private off: boolean;

  constructor(private readonly deps: FaceServiceDeps) {
    this.off = !deps.supported;
  }

  private now(): number {
    return (this.deps.now?.() ?? performance.now()) / 1000;
  }

  async look(rgba: Uint8Array): Promise<boolean> {
    if (this.off) return false;
    if (this.pending || this.now() < this.retryAtS) return true;
    const faces = await this.infer(rgba);
    if (this.off || !faces) return !this.off;
    this.backoff.reset();
    const now = this.now();
    if (this.lastLookS !== null && now - this.lastLookS > STALE_S) {
      this.watch.reset();
      this.sent = null;
    }
    this.lastLookS = now;
    const report = this.watch.update(faces, now);
    if (worthSending(this.sent, report, now)) {
      this.sent = { report, atS: now };
      // not awaited: a slow network must not slow the looking down
      this.deps.send(report).then(
        (r) => {
          if (r !== "unsupported" || this.off) return;
          this.deps.log("Face at the minbar: the server predates it, nothing more is sent.");
          this.dispose();
        },
        () => undefined, // the next report says the same
      );
    }
    return true;
  }

  private infer(rgba: Uint8Array): Promise<Face[] | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.fail("no answer"), this.deps.timeoutMs ?? 10_000);
      this.pending = (faces) => {
        clearTimeout(timer);
        this.pending = null;
        resolve(faces);
      };
      try {
        this.ensureWorker().postMessage({ type: "frame", rgba });
      } catch (e) {
        this.fail(e instanceof Error ? e.message : String(e));
      }
    });
  }

  private ensureWorker(): FaceWorkerHandle {
    if (this.worker) return this.worker;
    const w = this.deps.spawn();
    this.worker = w;
    w.on("message", (m) => {
      if (w !== this.worker) return;
      if (m.type === "faces") this.pending?.(m.faces);
      else this.fail(m.message);
    });
    w.on("exit", () => {
      if (w === this.worker) this.fail("worker gone");
    });
    w.postMessage({ type: "model", bytes: this.deps.model() });
    return w;
  }

  private fail(why: string): void {
    const waitMs = this.backoff.next();
    this.retryAtS = this.now() + waitMs / 1000;
    this.deps.log(`Face at the minbar: ${why}; next try in ${Math.round(waitMs / 1000)} s.`);
    this.stopWorker();
    this.pending?.(null);
  }

  private stopWorker(): void {
    const w = this.worker;
    this.worker = null;
    try {
      w?.kill();
    } catch {
      // already gone
    }
  }

  dispose(): void {
    this.off = true;
    this.stopWorker();
    this.pending?.(null);
  }
}
