/**
 * Main-process supervisor for the recitation utilityProcess:
 * - Lazy launch on first `start()` (never spawns until tracking is actually needed).
 * - Keeps the utility process and loaded model alive across `stop()` calls; kills it cleanly on `dispose()`.
 * - Isolates every failure so the live stream is never affected; restarts a crashed worker with bounded backoff.
 * - Accepts 16 kHz mono Float32 PCM chunks over a validated MessagePort from the main Studio window only.
 */
import { app, ipcMain, utilityProcess, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type MessagePortMain } from "electron";
import { join } from "node:path";
import { ApiError } from "../core/errors";
import { Backoff } from "../core/kiosk/backoff";
import { t } from "../core/messages";
import { INITIAL_RECITATION_STATUS, type RecitationEvent, type RecitationStatus } from "../core/recitation/types";
import type { IpcResult } from "../shared/ipc";
import { parseRecitationAudioChunk } from "./ipc-guards";
import { log as defaultLog } from "./log";
import type { WorkerInMessage, WorkerOutMessage } from "./recitation-engine";

const MAX_RESTARTS = 5;
const RESTART_BASE_MS = 2_000;
const RESTART_MAX_MS = 60_000;
const STABLE_RESET_MS = 30_000;

/** Minimal surface of Electron's `UtilityProcess` (injectable in unit tests). */
export interface RecitationWorkerHandle {
  postMessage(message: WorkerInMessage): void;
  on(event: "message", listener: (data: unknown) => void): void;
  on(event: "exit", listener: (code: number) => void): void;
  kill(): boolean;
}

export interface RecitationServiceDeps {
  cacheDir: string;
  assetBase?: string;
  spawnWorker: () => RecitationWorkerHandle;
  onEvent: (event: RecitationEvent) => void;
  log?: (message: string) => void;
  maxRestarts?: number;
  backoff?: Backoff;
}

export class RecitationService {
  private readonly deps: RecitationServiceDeps;
  private readonly log: (message: string) => void;
  private readonly backoff: Backoff;
  private readonly maxRestarts: number;
  private worker: RecitationWorkerHandle | null = null;
  private wanted = false;
  private disposed = false;
  private restarts = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private status: RecitationStatus = { ...INITIAL_RECITATION_STATUS };

  constructor(deps: RecitationServiceDeps) {
    this.deps = deps;
    this.log = deps.log ?? defaultLog;
    this.maxRestarts = deps.maxRestarts ?? MAX_RESTARTS;
    this.backoff = deps.backoff ?? new Backoff({ baseMs: RESTART_BASE_MS, maxMs: RESTART_MAX_MS, jitter: 0.2 });
  }

  getStatus(): RecitationStatus {
    return this.status;
  }

  /** Lazily starts the utility process and begins a free-recitation session. */
  start(): void {
    if (this.disposed) return;
    this.wanted = true;
    this.restarts = 0;
    this.backoff.reset();
    this.clearRestartTimer();
    this.launchAndStart();
  }

  /** Stops the active session while keeping the utility process and loaded model ready in memory. */
  stop(): void {
    this.wanted = false;
    this.clearRestartTimer();
    this.clearStableTimer();
    if (this.worker) {
      try {
        this.worker.postMessage({ type: "stop" });
      } catch {
        // ignore if already closing
      }
    }
    this.setStatus({ ...INITIAL_RECITATION_STATUS });
  }

  /** Forwards a validated 16 kHz mono Float32 PCM chunk to the utility process when listening. */
  pushAudio(pcm: Float32Array): void {
    if (this.disposed || !this.wanted || !this.worker || this.status.phase !== "listening") return;
    try {
      this.worker.postMessage({ type: "audio", pcm });
    } catch (e) {
      this.log(`Recitation audio forward failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Permanently shuts down the utility process (on app quit or mode switch). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.wanted = false;
    this.clearRestartTimer();
    this.clearStableTimer();
    const w = this.worker;
    this.worker = null;
    if (w) {
      try {
        w.postMessage({ type: "dispose" });
      } catch {
        // ignore
      }
      try {
        w.kill();
      } catch {
        // ignore
      }
    }
  }

  private launchAndStart(): void {
    if (this.disposed || !this.wanted) return;
    if (!this.worker) {
      try {
        const w = this.deps.spawnWorker();
        this.worker = w;
        w.on("message", (raw) => this.onWorkerMessage(w, raw));
        w.on("exit", (code) => this.onWorkerExit(w, code));
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        this.log(`Recitation worker spawn failed: ${detail}`);
        this.setStatus({ phase: "error", progress: null, error: t("recitation.unavailable", { detail }) });
        return;
      }
    }
    try {
      this.worker.postMessage({
        type: "start",
        cacheDir: this.deps.cacheDir,
        ...(this.deps.assetBase ? { assetBase: this.deps.assetBase } : {}),
      });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      this.log(`Recitation worker start message failed: ${detail}`);
      this.setStatus({ phase: "error", progress: null, error: t("recitation.unavailable", { detail }) });
    }
  }

  private onWorkerMessage(sender: RecitationWorkerHandle, raw: unknown): void {
    if (sender !== this.worker || this.disposed) return;
    const msg = raw as WorkerOutMessage | null;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "log" && typeof msg.message === "string") {
      this.log(msg.message);
      return;
    }
    if (msg.type === "status" && msg.status) {
      // Ignore stale status updates if stop() was already called.
      if (!this.wanted && msg.status.phase !== "idle") return;
      this.setStatus(msg.status);
      if (msg.status.phase === "listening") {
        this.scheduleStableReset();
      } else {
        this.clearStableTimer();
      }
      return;
    }
    if (msg.type === "position" && msg.event && this.wanted) {
      this.deps.onEvent({ kind: "position", event: msg.event });
    }
  }

  private onWorkerExit(sender: RecitationWorkerHandle, code: number): void {
    if (sender !== this.worker) return;
    this.worker = null;
    this.clearStableTimer();
    if (this.disposed) return;
    if (!this.wanted) {
      if (code !== 0) this.log(`Recitation worker exited while idle (code ${code}).`);
      return;
    }

    this.log(`Recitation worker exited unexpectedly (code ${code}).`);
    this.setStatus({ phase: "error", progress: null, error: t("recitation.workerCrashed") });

    if (this.restarts >= this.maxRestarts) {
      this.log(`Recitation worker reached max restarts (${this.maxRestarts}); staying stopped.`);
      return;
    }
    this.restarts++;
    const waitMs = this.backoff.next();
    this.log(`Recitation worker restarting in ${waitMs} ms (attempt ${this.restarts}/${this.maxRestarts}).`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.launchAndStart();
    }, waitMs);
  }

  private scheduleStableReset(): void {
    if (this.stableTimer !== null) return;
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      this.restarts = 0;
      this.backoff.reset();
    }, STABLE_RESET_MS);
    this.stableTimer.unref?.();
  }

  private clearStableTimer(): void {
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private setStatus(next: RecitationStatus): void {
    if (this.status.phase === next.phase && this.status.progress === next.progress && this.status.error === next.error) return;
    this.status = next;
    this.deps.onEvent({ kind: "status", status: next });
  }
}

async function run<T>(fn: () => Promise<T> | T): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    if (e instanceof ApiError) return { ok: false, status: e.status, message: e.message, ...(e.code ? { code: e.code } : {}) };
    return { ok: false, status: 0, message: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Registers IPC handlers and the MessagePort audio tap for offline Quran recitation tracking.
 * Only the main Studio window may invoke or send audio; events go to that window alone.
 */
export function registerRecitation(getMain: () => BrowserWindow | null): { dispose(): void } {
  const mainContents = () => {
    const w = getMain();
    return w && !w.isDestroyed() ? w.webContents : null;
  };
  const fromMain = (e: IpcMainInvokeEvent | IpcMainEvent) => mainContents() !== null && e.sender === mainContents();

  const cacheDir = join(app.getPath("userData"), "tilawa");
  const assetBase = process.env.SADA_STUDIO_TILAWA_ASSETS?.trim() || undefined;
  const workerScript = join(__dirname, "recitation-worker.js");

  const service = new RecitationService({
    cacheDir,
    assetBase,
    spawnWorker: () =>
      utilityProcess.fork(workerScript, [], {
        serviceName: "Sada Recitation",
        env: { ...process.env, TILAWA_TELEMETRY: "0" },
      }),
    onEvent: (event) => {
      mainContents()?.send("recitation:event", event);
    },
    log: defaultLog,
  });

  let audioPort: MessagePortMain | null = null;
  const closePort = () => {
    if (!audioPort) return;
    try {
      audioPort.close();
    } catch {
      // ignore
    }
    audioPort = null;
  };

  const handle = <T>(channel: string, fn: () => Promise<T> | T) =>
    ipcMain.handle(channel, (e) =>
      run(() => {
        if (!fromMain(e)) throw new ApiError(0, t("ipc.invalidSource"));
        return fn();
      }),
    );

  ipcMain.handle("recitation:status", (e) => (fromMain(e) ? service.getStatus() : { ...INITIAL_RECITATION_STATUS }));
  handle("recitation:start", () => {
    service.start();
    return null;
  });
  handle("recitation:stop", () => {
    service.stop();
    return null;
  });

  const onAudioPort = (e: IpcMainEvent) => {
    if (!fromMain(e) || e.ports.length !== 1) return;
    closePort();
    const port = e.ports[0]!;
    audioPort = port;
    port.on("message", (msg) => {
      const pcm = parseRecitationAudioChunk(msg.data);
      if (pcm) service.pushAudio(pcm);
    });
    port.on("close", () => {
      if (audioPort === port) audioPort = null;
    });
    port.start();
  };
  ipcMain.on("recitation:audio-port", onAudioPort);

  return {
    dispose() {
      ipcMain.removeHandler("recitation:status");
      ipcMain.removeHandler("recitation:start");
      ipcMain.removeHandler("recitation:stop");
      ipcMain.removeListener("recitation:audio-port", onAudioPort);
      closePort();
      service.dispose();
    },
  };
}
