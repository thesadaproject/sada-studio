/**
 * Node-side Tilawa inference engine controller (no Electron imports).
 * Runs inside the Electron `utilityProcess` (`recitation-worker.ts`) and can also be driven directly
 * from a headless Node script or test.
 */
process.env.TILAWA_TELEMETRY = "0";

import type { LoadProgress, NodeTilawaOptions, Tilawa } from "@tilawa/core/node";
import type { EngineEvent, TilawaSession } from "@tilawa/core";
import { INITIAL_RECITATION_STATUS, type RecitationPositionEvent, type RecitationStatus } from "../core/recitation/types";
import { RECITATION_SAMPLE_RATE } from "../core/recitation/resampler";

export type WorkerInMessage =
  | { type: "start"; cacheDir: string; assetBase?: string }
  | { type: "prefetch"; cacheDir: string; assetBase?: string }
  | { type: "audio"; pcm: Float32Array | ArrayBuffer | Uint8Array }
  | { type: "stop" }
  | { type: "dispose" };

export type WorkerOutMessage =
  | { type: "status"; status: RecitationStatus }
  | { type: "position"; event: RecitationPositionEvent }
  | { type: "prefetched"; ok: boolean }
  | { type: "log"; message: string };

export interface TilawaModule {
  createTilawa(options?: NodeTilawaOptions): Promise<Tilawa>;
}

/** Upper bound of in-flight audio chunks (~2 s at 100 ms/chunk) before dropping excess to bound latency. */
const MAX_INFLIGHT_CHUNKS = 20;
/** `SADA_STUDIO_RECITATION_DEBUG=1` logs the audio received (every 5 s) and every position event. */
const DEBUG_EVERY_CHUNKS = 50;

const asMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Converts a structured-cloned PCM payload into a Float32Array (null if malformed). */
export function toFloat32Pcm(raw: unknown): Float32Array | null {
  if (raw instanceof Float32Array) return raw.length > 0 ? raw : null;
  if (raw instanceof ArrayBuffer) {
    if (raw.byteLength === 0 || raw.byteLength % 4 !== 0) return null;
    return new Float32Array(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    if (raw.byteLength === 0 || raw.byteLength % 4 !== 0) return null;
    if (raw.byteOffset % 4 === 0) return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    const copy = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    return new Float32Array(copy);
  }
  return null;
}

/** Slims a raw Tilawa `EngineEvent` into our IPC-safe `RecitationPositionEvent`, ignoring non-position events. */
export function slimPositionEvent(event: EngineEvent): RecitationPositionEvent | null {
  if (event.type !== "position") return null;
  const top = event.observed?.[0];
  return {
    timeMs: event.timeMs,
    state: event.state,
    best: top
      ? {
          surah: top.word.surah,
          ayah: top.word.ayah,
          word: top.word.word,
          confidence: top.confidence,
        }
      : null,
  };
}

/**
 * Loads ESM-only `@tilawa/core/node` dynamically so CommonJS-bundled main/worker code works on Node/Electron.
 * `electron-vite` externalizes `@tilawa/core/node`; `import()` loads its ESM export directly.
 */
async function defaultLoadTilawa(): Promise<TilawaModule> {
  return (await import("@tilawa/core/node")) as TilawaModule;
}

export class RecitationWorkerEngine {
  private readonly loadModule: () => Promise<TilawaModule>;
  private readonly emit: (msg: WorkerOutMessage) => void;
  private tilawa: Tilawa | null = null;
  private loading: Promise<Tilawa> | null = null;
  private session: TilawaSession | null = null;
  private unsub: (() => void) | null = null;
  private wanted = false;
  private inflightChunks = 0;
  private receivedChunks = 0;
  private lockLogged = false;
  private readonly debug = process.env.SADA_STUDIO_RECITATION_DEBUG === "1";
  private lastPct = -1;
  private status: RecitationStatus = { ...INITIAL_RECITATION_STATUS };

  constructor(emit: (msg: WorkerOutMessage) => void, loadModule: () => Promise<TilawaModule> = defaultLoadTilawa) {
    this.emit = emit;
    this.loadModule = loadModule;
  }

  handleMessage(msg: WorkerInMessage): void {
    switch (msg.type) {
      case "start":
        void this.start(msg.cacheDir, msg.assetBase);
        break;
      case "prefetch":
        void this.prefetch(msg.cacheDir, msg.assetBase);
        break;
      case "audio":
        this.pushAudio(msg.pcm);
        break;
      case "stop":
        this.stop();
        break;
      case "dispose":
        void this.dispose();
        break;
    }
  }

  async start(cacheDir: string, assetBase?: string): Promise<void> {
    this.wanted = true;
    try {
      const tilawa = await this.ensureTilawa(cacheDir, assetBase);
      if (!this.wanted) return;
      this.openSession(tilawa);
    } catch (e) {
      const detail = asMessage(e);
      this.log(`Recitation load failed: ${detail}`);
      if (this.wanted) this.setStatus({ phase: "error", progress: null, error: detail });
    }
  }

  /** Downloads and loads the model without opening a session. */
  async prefetch(cacheDir: string, assetBase?: string): Promise<void> {
    try {
      await this.ensureTilawa(cacheDir, assetBase);
      this.emit({ type: "prefetched", ok: true });
    } catch (e) {
      this.log(`Recitation model prefetch failed: ${asMessage(e)}`);
      this.emit({ type: "prefetched", ok: false });
    }
  }

  pushAudio(raw: unknown): void {
    const session = this.session;
    if (!this.wanted || !session) return;
    if (this.inflightChunks >= MAX_INFLIGHT_CHUNKS) return;
    const pcm = toFloat32Pcm(raw);
    if (!pcm) return;
    this.receivedChunks++;
    if (this.receivedChunks === 1 || (this.debug && this.receivedChunks % DEBUG_EVERY_CHUNKS === 0)) {
      this.log(`Recitation audio: ${this.receivedChunks} chunk(s) of ${pcm.length} samples received this session.`);
    }

    this.inflightChunks++;
    void session
      .pushAudio(pcm, RECITATION_SAMPLE_RATE)
      .catch((e) => {
        // Ignore expected shutdown race if stop() disposed the session while a chunk was queued.
        if (this.session !== session || !this.wanted) return;
        const detail = asMessage(e);
        this.log(`Recitation inference error: ${detail}`);
        this.closeSession();
        this.setStatus({ phase: "error", progress: null, error: detail });
      })
      .finally(() => {
        this.inflightChunks = Math.max(0, this.inflightChunks - 1);
      });
  }

  /** Stops and frees the active session while keeping the loaded ONNX model in memory. */
  stop(): void {
    this.wanted = false;
    this.closeSession();
    this.setStatus({ ...INITIAL_RECITATION_STATUS });
  }

  async dispose(): Promise<void> {
    this.wanted = false;
    this.closeSession();
    const t = this.tilawa;
    this.tilawa = null;
    this.loading = null;
    if (t) {
      try {
        await t.dispose();
      } catch {
        // Best-effort cleanup on process exit.
      }
    }
  }

  private async ensureTilawa(cacheDir: string, assetBase?: string): Promise<Tilawa> {
    if (this.tilawa) return this.tilawa;
    if (this.loading) {
      if (this.wanted && this.status.phase !== "loading") {
        this.setStatus({ phase: "loading", progress: this.lastPct >= 0 ? this.lastPct : null, error: null });
      }
      return this.loading;
    }

    this.lastPct = -1;
    // A prefetch loads silently: the status only speaks of a requested session.
    if (this.wanted) this.setStatus({ phase: "loading", progress: 0, error: null });
    this.log(`Recitation initializing Tilawa (cacheDir=${cacheDir}${assetBase ? `, assetBase=${assetBase}` : ""}).`);

    const promise = (async () => {
      process.env.TILAWA_TELEMETRY = "0";
      const mod = await this.loadModule();
      const opts: NodeTilawaOptions = {
        telemetry: false,
        cacheDir,
        ...(assetBase ? { assetBase } : {}),
        onProgress: (p: LoadProgress) => this.onLoadProgress(p),
      };
      const instance = await mod.createTilawa(opts);
      this.tilawa = instance;
      this.log(`Recitation model ready: ${instance.model.id} (tier=${instance.model.tier ?? "?"}, backend=${instance.model.backend}).`);
      return instance;
    })();

    this.loading = promise;
    try {
      return await promise;
    } finally {
      if (this.loading === promise) this.loading = null;
    }
  }

  private onLoadProgress(p: LoadProgress): void {
    if (!this.wanted || p.stage !== "model") return;
    const pct = p.total > 0 ? Math.min(100, Math.max(0, Math.round((p.loaded / p.total) * 100))) : null;
    if (pct !== null && pct === this.lastPct) return;
    if (pct !== null) this.lastPct = pct;
    this.setStatus({ phase: "loading", progress: pct, error: null });
  }

  private openSession(tilawa: Tilawa): void {
    this.closeSession();
    const session = tilawa.startFreeRecitation();
    this.session = session;
    this.inflightChunks = 0;
    this.receivedChunks = 0;
    this.lockLogged = false;
    this.unsub = session.subscribe((ev) => {
      if (this.session !== session || !this.wanted) return;
      const slim = slimPositionEvent(ev);
      if (!slim) return;
      this.logPosition(slim);
      this.emit({ type: "position", event: slim });
    });
    this.setStatus({ phase: "listening", progress: null, error: null });
  }

  private logPosition({ state, best }: RecitationPositionEvent): void {
    const first = !this.lockLogged && state === "locked" && best !== null;
    if (first) this.lockLogged = true;
    if (!first && !this.debug) return;
    const at = best ? `${best.surah}:${best.ayah}:${best.word} confidence ${best.confidence.toFixed(2)}` : "-";
    this.log(`Recitation position: ${state} ${at}`);
  }

  private closeSession(): void {
    const unsub = this.unsub;
    const session = this.session;
    this.unsub = null;
    this.session = null;
    this.inflightChunks = 0;
    try {
      unsub?.();
    } catch {
      // ignore
    }
    try {
      session?.dispose();
    } catch {
      // ignore
    }
  }

  private setStatus(next: RecitationStatus): void {
    if (this.status.phase === next.phase && this.status.progress === next.progress && this.status.error === next.error) return;
    this.status = next;
    this.emit({ type: "status", status: next });
  }

  private log(message: string): void {
    this.emit({ type: "log", message });
  }
}
