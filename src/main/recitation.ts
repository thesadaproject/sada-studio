/**
 * Main-process supervisor for the recitation utilityProcess:
 * - Lazy launch on first `start()` or `prefetch()` (never spawns until the feature is used).
 * - Keeps the utility process and loaded model alive across `stop()` calls; kills it cleanly on `dispose()`.
 * - Isolates every failure so the live stream is never affected; restarts a crashed worker with bounded backoff, and
 *   retries a failed load or inference (5 s up to 60 s) for as long as tracking is requested.
 * - Publishes the word position to the mosque's screens with the device credential, which stays in this process.
 * - Accepts 16 kHz mono Float32 PCM chunks over a validated MessagePort from the main Studio window only.
 */
import { app, ipcMain, utilityProcess, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type MessagePortMain } from "electron";
import { join } from "node:path";
import { ApiError } from "../core/errors";
import type { SadaHttpApi } from "../core/api/sada-api";
import { Backoff } from "../core/kiosk/backoff";
import type { KioskSupervisor } from "../core/kiosk/supervisor";
import { t } from "../core/messages";
import { RecitationPublisher } from "../core/recitation/publisher";
import { isSurahNumber } from "../core/recitation/quran-text";
import { recitationSupported } from "../core/recitation/support";
import { INITIAL_RECITATION_STATUS, type RecitationEvent, type RecitationStatus } from "../core/recitation/types";
import type { IpcResult } from "../shared/ipc";
import { parseRecitationAudioChunk, parseRecitationPosition, RECITATION_INVOKE_CHANNELS } from "./ipc-guards";
import { log as defaultLog } from "./log";
import { quranTextStore } from "./quran-cache";
import type { WorkerInMessage, WorkerOutMessage } from "./recitation-engine";

const MAX_RESTARTS = 5;
const RESTART_BASE_MS = 2_000;
const RESTART_MAX_MS = 60_000;
const STABLE_RESET_MS = 30_000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;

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
  /** Backoff of the retries after a failed load or inference (and of the model prefetch). */
  retryBackoff?: Backoff;
  /** False where the inference runtime has no binary for this computer. */
  supported?: boolean;
}

export class RecitationService {
  private readonly deps: RecitationServiceDeps;
  private readonly log: (message: string) => void;
  private readonly backoff: Backoff;
  private readonly maxRestarts: number;
  private readonly retryBackoff: Backoff;
  private readonly supported: boolean;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The model should be on disk ahead of the first live; `prefetched` once it is. */
  private prefetchWanted = false;
  private prefetched = false;
  private prefetchCrashes = 0;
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
    this.retryBackoff = deps.retryBackoff ?? new Backoff({ baseMs: RETRY_BASE_MS, maxMs: RETRY_MAX_MS, jitter: 0.2 });
    this.supported = deps.supported ?? true;
    if (!this.supported) this.status = { phase: "unsupported", progress: null, error: null };
  }

  /** Tracking is requested right now. */
  get tracking(): boolean {
    return this.wanted;
  }

  getStatus(): RecitationStatus {
    return this.status;
  }

  /** Lazily starts the utility process and begins a free-recitation session. */
  start(): void {
    if (this.disposed || !this.supported) return;
    this.wanted = true;
    this.restarts = 0;
    this.backoff.reset();
    this.retryBackoff.reset();
    this.clearRestartTimer();
    this.clearRetryTimer();
    this.launchAndStart();
  }

  /** Loads the model in the background (downloading it the first time), retried until it succeeds. */
  prefetch(): void {
    if (this.disposed || !this.supported || this.prefetched || this.prefetchWanted) return;
    this.prefetchWanted = true;
    this.prefetchCrashes = 0;
    this.launchPrefetch();
  }

  /** Stops the active session while keeping the utility process and loaded model ready in memory. */
  stop(): void {
    if (!this.supported) return;
    this.wanted = false;
    this.clearRestartTimer();
    this.clearRetryTimer();
    this.clearStableTimer();
    if (this.worker) {
      try {
        this.worker.postMessage({ type: "stop" });
      } catch {
        // ignore if already closing
      }
    }
    this.setStatus({ ...INITIAL_RECITATION_STATUS });
    if (this.prefetchWanted) this.schedulePrefetch();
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
    this.clearRetryTimer();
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

  /** The running worker, spawned if there is none; throws when it cannot be. */
  private ensureWorker(): RecitationWorkerHandle {
    if (this.worker) return this.worker;
    const w = this.deps.spawnWorker();
    this.worker = w;
    w.on("message", (raw) => this.onWorkerMessage(w, raw));
    w.on("exit", (code) => this.onWorkerExit(w, code));
    return w;
  }

  private loadMessage<T extends "start" | "prefetch">(type: T) {
    return { type, cacheDir: this.deps.cacheDir, ...(this.deps.assetBase ? { assetBase: this.deps.assetBase } : {}) };
  }

  private launchAndStart(): void {
    if (this.disposed || !this.wanted) return;
    try {
      this.ensureWorker().postMessage(this.loadMessage("start"));
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      this.log(`Recitation worker start failed: ${detail}`);
      this.setStatus({ phase: "error", progress: null, error: t("recitation.unavailable", { detail }) });
      this.scheduleRetry();
    }
  }

  private launchPrefetch(): void {
    // While tracking, the session itself loads the model; `stop()` comes back here if it never did.
    if (this.disposed || !this.prefetchWanted || this.wanted) return;
    try {
      this.ensureWorker().postMessage(this.loadMessage("prefetch"));
    } catch (e) {
      this.log(`Recitation model prefetch failed: ${e instanceof Error ? e.message : String(e)}`);
      this.schedulePrefetch();
    }
  }

  private scheduleRetry(): void {
    if (this.disposed || !this.wanted || this.retryTimer !== null) return;
    const waitMs = this.retryBackoff.next();
    this.log(`Recitation retrying in ${waitMs} ms.`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.launchAndStart();
    }, waitMs);
    this.retryTimer.unref?.();
  }

  /** Shares the retry timer: it runs only while tracking is not requested. */
  private schedulePrefetch(): void {
    if (this.disposed || this.wanted || !this.prefetchWanted || this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.launchPrefetch();
    }, this.retryBackoff.next());
    this.retryTimer.unref?.();
  }

  private modelReady(): void {
    this.prefetched = true;
    this.prefetchWanted = false;
  }

  private onWorkerMessage(sender: RecitationWorkerHandle, raw: unknown): void {
    if (sender !== this.worker || this.disposed) return;
    const msg = raw as WorkerOutMessage | null;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "log" && typeof msg.message === "string") {
      this.log(msg.message);
      return;
    }
    if (msg.type === "prefetched") {
      if (msg.ok) {
        this.modelReady();
        this.log("Recitation model ready ahead of time.");
        if (!this.wanted) this.clearRetryTimer();
      } else {
        this.schedulePrefetch();
      }
      return;
    }
    if (msg.type === "status" && msg.status) {
      // Ignore stale status updates if stop() was already called.
      if (!this.wanted && msg.status.phase !== "idle") return;
      const { phase, error } = msg.status;
      this.setStatus(phase === "error" ? { ...msg.status, error: t("recitation.unavailable", { detail: error ?? "?" }) } : msg.status);
      if (phase === "listening") {
        this.modelReady();
        this.clearRetryTimer();
        this.scheduleStableReset();
      } else {
        this.clearStableTimer();
        if (phase === "error") this.scheduleRetry();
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
    this.clearRetryTimer();
    if (this.disposed) return;
    if (!this.wanted) {
      if (code !== 0) this.log(`Recitation worker exited while idle (code ${code}).`);
      if (this.prefetchWanted && this.prefetchCrashes++ < this.maxRestarts) this.schedulePrefetch();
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
      this.retryBackoff.reset();
    }, STABLE_RESET_MS);
    this.stableTimer.unref?.();
  }

  private clearStableTimer(): void {
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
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

/** What recitation needs from the paired device: its client and the mosque's setting. */
export interface RecitationKiosk {
  api: Pick<SadaHttpApi, "publishRecitation" | "getQuranSurah">;
  supervisor: Pick<KioskSupervisor, "view" | "subscribe">;
}

/**
 * Registers IPC handlers and the MessagePort audio tap for offline Quran recitation tracking.
 * Only the main Studio window may invoke or send; events go to that window alone.
 */
export function registerRecitation(getMain: () => BrowserWindow | null, kiosk: RecitationKiosk): { dispose(): void } {
  const mainContents = () => {
    const w = getMain();
    return w && !w.isDestroyed() ? w.webContents : null;
  };
  const fromMain = (e: IpcMainInvokeEvent | IpcMainEvent) => mainContents() !== null && e.sender === mainContents();
  const emit = (event: RecitationEvent) => mainContents()?.send("recitation:event", event);

  const cacheDir = join(app.getPath("userData"), "tilawa");
  const assetBase = process.env.SADA_STUDIO_TILAWA_ASSETS?.trim() || undefined;
  const workerScript = join(__dirname, "recitation-worker.js");

  const service = new RecitationService({
    cacheDir,
    assetBase,
    supported: recitationSupported(process.platform, process.arch),
    spawnWorker: () =>
      utilityProcess.fork(workerScript, [], {
        serviceName: "Sada Recitation",
        env: { ...process.env, TILAWA_TELEMETRY: "0" },
      }),
    onEvent: emit,
    log: defaultLog,
  });

  let onScreens = false;
  const announceScreens = (always = false) => {
    if (!always && publisher.publishing === onScreens) return;
    onScreens = publisher.publishing;
    emit({ kind: "screens", active: onScreens });
  };
  const publisher = new RecitationPublisher({
    send: (seq, position) => kiosk.api.publishRecitation(seq, position),
    log: defaultLog,
    onUnsupported: () => announceScreens(),
  });
  const followSetting = () => {
    publisher.setActive(kiosk.supervisor.view.recitationScreens);
    announceScreens();
  };
  const unsubscribe = kiosk.supervisor.subscribe(followSetting);
  followSetting();

  const halt = () => {
    publisher.update(null);
    service.stop();
  };

  let audioPort: MessagePortMain | null = null;
  const closePort = () => {
    if (!audioPort) return;
    const port = audioPort;
    audioPort = null;
    try {
      port.close();
    } catch {
      // ignore
    }
  };

  const handle = <T>(channel: string, fn: (arg: unknown) => Promise<T> | T) =>
    ipcMain.handle(channel, (e, arg: unknown) =>
      run(() => {
        if (!fromMain(e)) throw new ApiError(0, t("ipc.invalidSource"));
        return fn(arg);
      }),
    );

  ipcMain.handle("recitation:status", (e) => (fromMain(e) ? service.getStatus() : { ...INITIAL_RECITATION_STATUS }));
  handle("recitation:start", () => {
    service.start();
    announceScreens(true);
    return null;
  });
  handle("recitation:stop", () => {
    halt();
    return null;
  });
  handle("recitation:prefetch", () => {
    service.prefetch();
    return null;
  });
  const texts = quranTextStore(join(app.getPath("userData"), "quran"), (surah, etag) => kiosk.api.getQuranSurah(surah, etag), defaultLog);
  handle("recitation:surah", (surah) => (isSurahNumber(surah) ? texts.get(surah) : null));

  const onPosition = (e: IpcMainEvent, raw: unknown) => {
    if (!fromMain(e) || !service.tracking) return;
    const position = parseRecitationPosition(raw);
    if (position !== undefined) publisher.update(position);
  };
  ipcMain.on("recitation:position", onPosition);
  const onTapError = (e: IpcMainEvent, detail: unknown) => {
    if (fromMain(e) && typeof detail === "string") defaultLog(`Recitation audio tap failed: ${detail.slice(0, 300)}`);
  };
  ipcMain.on("recitation:tap-error", onTapError);

  const onAudioPort = (e: IpcMainEvent) => {
    if (!fromMain(e) || e.ports.length !== 1) return;
    closePort();
    const port = e.ports[0]!;
    audioPort = port;
    port.on("message", (msg) => {
      const pcm = parseRecitationAudioChunk(msg.data);
      if (pcm) service.pushAudio(pcm);
    });
    // The page that was tracking is gone (reload, crash): stop, and clear the screens.
    port.on("close", () => {
      if (audioPort !== port) return;
      audioPort = null;
      halt();
    });
    port.start();
  };
  ipcMain.on("recitation:audio-port", onAudioPort);

  return {
    dispose() {
      for (const channel of RECITATION_INVOKE_CHANNELS) ipcMain.removeHandler(channel);
      ipcMain.removeListener("recitation:position", onPosition);
      ipcMain.removeListener("recitation:tap-error", onTapError);
      ipcMain.removeListener("recitation:audio-port", onAudioPort);
      unsubscribe();
      publisher.setActive(false); // best effort: one last `null` for the screens
      publisher.dispose();
      closePort();
      service.dispose();
    },
  };
}
