/**
 * The captions of the khutba, written and translated on this computer (no Electron import). It reports to the server
 * for as long as the live is sent and does what the answers ask: load the models, listen, translate. Any trouble ends
 * with a state the server understands, `slow` or `off`, on which it does the work itself; the live never waits.
 */
import { randomBytes } from "node:crypto";
import { Backoff } from "../core/kiosk/backoff";
import {
  IDLE_CAPTIONS,
  MAX_HEARD,
  MAX_TRANSLATED,
  toWire,
  type CaptionsReply,
  type CaptionsReport,
  type CaptionsState,
  type CaptionsStatus,
  type HeardItem,
  type TranslatedItem,
  type TranslationRequest,
} from "../core/captions/protocol";
import { LOOK_MS, SlownessWatch } from "../core/captions/slowness";
import type { CaptionsWorkerIn, CaptionsWorkerOut } from "./captions-engine";
import type { Translator } from "./captions-llama";
import type { FetchOptions } from "./captions-models";

const BEAT_MS = 2_000;
/** The server takes five reports a second at most. */
const MIN_GAP_MS = 250;
/** Not the publishing device yet, or captions switched off. */
const REFUSED_MS = 5_000;
/** A server that predates the captions. */
const UNSUPPORTED_MS = 600_000;
/** No answer for this long: the server has given the work to another. */
const SILENCE_MS = 10_000;
/** Models kept in memory once nothing is asked any more (a pause between two parts, a live started again). */
const KEEP_MS = 60_000;
const MAX_FAILURES = 3;
const RESTART_MS = 2_000;
/** A translation that would come too late to be shown. */
const TOO_LATE_MS = 12_000;
/** Sentences held while the server cannot be reached. */
const MAX_WAITING = 40;
/** The worker says how it is doing every second. */
const QUIET_WORKER_MS = 3_000;

export interface CaptionsWorkerHandle {
  postMessage(message: CaptionsWorkerIn): void;
  on(event: "message", listener: (data: CaptionsWorkerOut) => void): void;
  on(event: "exit", listener: () => void): void;
  kill(): boolean;
}

export interface CaptionsServiceDeps {
  supported: boolean;
  threads: number;
  models: { folder: string; ready(): boolean; fetch(o: FetchOptions): Promise<void> };
  spawn: () => CaptionsWorkerHandle;
  translator: () => Translator;
  send: (body: Record<string, unknown>) => Promise<CaptionsReply>;
  onStatus: (status: CaptionsStatus) => void;
  log: (message: string) => void;
  now?: () => number;
}

/** The worker and the translator, started and stopped together. */
interface Engine {
  worker: CaptionsWorkerHandle;
  translator: Translator;
  heard: boolean;
  translates: boolean;
  running: boolean;
}

export class CaptionsService {
  private readonly now: () => number;
  /** Mosque setting: the captions may be made here. */
  private allowed = false;
  private publishing = false;
  private muted = false;
  private wanted = false;
  private warm = false;
  /** Final for the live: the server took over, and changing hands again would show. */
  private slow = false;
  private failures = 0;
  private disposed = false;

  private engine: Engine | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private unloadTimer: ReturnType<typeof setTimeout> | undefined;

  private fetching: AbortController | null = null;
  private fetchTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly fetchBackoff = new Backoff({ baseMs: 30_000, maxMs: 1_800_000, jitter: 0.2 });
  private progress = 0;

  private run = "";
  private n = 0;
  private lastId = 0;
  private heard: HeardItem[] = [];
  private translated: TranslatedItem[] = [];
  private toTranslate: { request: TranslationRequest; at: number }[] = [];
  private translating: { at: number } | null = null;
  private readonly given = new Set<number>();
  /** Sent, not answered: it goes again as it is. */
  private unanswered: CaptionsReport | null = null;
  private sending = false;
  private beatTimer: ReturnType<typeof setTimeout> | undefined;
  private sentAt = -Infinity;
  private answeredAt = 0;
  private holdUntil = 0;
  private refusedLogged = false;

  private readonly watch = new SlownessWatch();
  private lookTimer: ReturnType<typeof setInterval> | undefined;
  private workerLag = { ms: 0, at: 0 };
  private shown: CaptionsStatus = IDLE_CAPTIONS;

  constructor(private readonly deps: CaptionsServiceDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  get status(): CaptionsStatus {
    return this.shown;
  }

  setAllowed(on: boolean): void {
    if (this.disposed || this.allowed === on) return;
    this.allowed = on;
    if (on && this.publishing) this.open();
    if (!on) this.close();
    this.apply();
  }

  /** The live is being sent. */
  start(): void {
    if (this.disposed || this.publishing) return;
    this.publishing = true;
    this.slow = false;
    this.failures = 0;
    if (this.allowed) this.open();
    this.apply();
  }

  stop(): void {
    if (!this.publishing) return;
    this.publishing = false;
    this.close();
    this.apply();
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) return;
    this.muted = muted;
    this.apply();
    this.beatSoon();
  }

  push(pcm: Float32Array): void {
    if (this.engine?.running) this.engine.worker.postMessage({ type: "audio", pcm });
  }

  dispose(): void {
    this.disposed = true;
    this.publishing = false;
    this.allowed = false;
    this.close();
    this.unload();
    clearTimeout(this.fetchTimer);
    this.fetching?.abort();
  }

  // -- conversation with the server

  private open(): void {
    this.run = randomBytes(8).toString("hex");
    this.n = 0;
    this.lastId = 0;
    this.holdUntil = 0;
    this.refusedLogged = false;
    this.answeredAt = this.now();
    this.watch.reset();
    this.lookTimer = setInterval(() => this.look(), LOOK_MS);
    this.beatSoon();
  }

  private close(): void {
    this.run = "";
    this.wanted = this.warm = false;
    this.heard = [];
    this.translated = [];
    this.toTranslate = [];
    this.given.clear();
    this.unanswered = null;
    clearTimeout(this.beatTimer);
    clearInterval(this.lookTimer);
  }

  private beatSoon(): void {
    this.beatAt(this.sentAt + MIN_GAP_MS);
  }

  private beatAt(at: number): void {
    if (!this.run || this.sending) return;
    clearTimeout(this.beatTimer);
    this.beatTimer = setTimeout(() => void this.beat(), Math.max(0, at - this.now(), this.holdUntil - this.now()));
  }

  private async beat(): Promise<void> {
    if (!this.run || this.sending) return;
    const { run } = this;
    this.unanswered ??= {
      run,
      n: ++this.n,
      state: this.state,
      heard: this.heard.splice(0, MAX_HEARD),
      translated: this.translated.splice(0, MAX_TRANSLATED),
    };
    const report = this.unanswered;
    this.sending = true;
    this.sentAt = this.now();
    const reply = await this.deps.send(toWire(report, this.now())).catch(() => null);
    this.sending = false;
    if (run !== this.run) return this.beatSoon(); // another live has begun meanwhile
    this.answer(reply);
    const more = reply !== null && (this.heard.length > 0 || this.translated.length > 0 || report.state !== this.state);
    this.beatAt(this.sentAt + (more ? MIN_GAP_MS : BEAT_MS));
  }

  private answer(reply: CaptionsReply | null): void {
    const now = this.now();
    if (reply) this.answeredAt = now;
    if (reply && reply.kind !== "busy") this.unanswered = null;
    if (reply?.kind === "ok") {
      this.refusedLogged = false;
      this.wanted = reply.wanted;
      this.warm = reply.warm;
      for (const request of reply.translate) {
        if (this.given.has(request.id)) continue;
        this.given.add(request.id);
        this.toTranslate.push({ request, at: now });
      }
      void this.translate();
    } else if (reply?.kind === "busy") {
      this.holdUntil = now + reply.retryAfterS * 1000;
    } else if (reply) {
      const old = reply.kind === "unsupported";
      this.holdUntil = now + (old ? UNSUPPORTED_MS : REFUSED_MS);
      this.wanted = this.warm = false;
      if (!this.refusedLogged) this.deps.log(`Captions: ${old ? "the server predates them" : `report ${reply.kind}`}.`);
      this.refusedLogged = true;
    } else if (now - this.answeredAt > SILENCE_MS) {
      this.wanted = this.warm = false;
    }
    this.apply();
  }

  // -- what this computer does

  private get state(): CaptionsState {
    if (!this.deps.supported || this.failures >= MAX_FAILURES) return "off";
    if (this.slow) return "slow";
    if (this.fetching) return "downloading";
    if (this.engine?.heard && this.engine.translates) return this.muted ? "paused" : "local";
    // `starting` promises captions within the minute: said only when they are asked for, and can come
    return (this.wanted || this.warm) && this.deps.models.ready() ? "starting" : "off";
  }

  /** Brings the download, the models in memory and the listening in line with what is asked. */
  private apply(): void {
    const able = this.allowed && this.deps.supported && !this.slow && this.failures < MAX_FAILURES;
    if (able) this.fetchModels();
    else if (!this.allowed) this.fetching?.abort();
    if (able && (this.wanted || this.warm)) {
      clearTimeout(this.unloadTimer);
      this.unloadTimer = undefined;
      this.load();
    } else if (this.engine) {
      if (!able) this.unload();
      else this.unloadTimer ??= setTimeout(() => this.unload(), KEEP_MS);
    }
    const e = this.engine;
    const run = able && this.wanted && !this.muted && e !== null && e.heard && e.translates;
    if (e && e.running !== run) {
      e.running = run;
      this.workerLag = { ms: 0, at: this.now() };
      e.worker.postMessage({ type: run ? "run" : "pause" });
    }
    this.show();
  }

  private show(): void {
    const asked = this.publishing && (this.wanted || this.warm);
    const next: CaptionsStatus = {
      state: asked ? this.state : this.fetching ? "downloading" : "idle",
      progress: this.fetching ? this.progress : null,
      listening: this.engine !== null && this.wanted && !this.slow,
    };
    const { state, progress, listening } = this.shown;
    if (next.state === state && next.progress === progress && next.listening === listening) return;
    this.shown = next;
    this.deps.onStatus(next);
  }

  /** Ahead of any live when possible: the setting is known from the pairing on. */
  private fetchModels(): void {
    if (this.fetching || this.fetchTimer || this.deps.models.ready()) return;
    const fetching = new AbortController();
    this.fetching = fetching;
    this.progress = 0;
    const onProgress = (percent: number) => {
      this.progress = percent;
      this.show();
    };
    this.deps.log("Captions: downloading the models.");
    this.deps.models
      .fetch({ onProgress, gentle: () => this.publishing, signal: fetching.signal })
      .then(
        () => {
          this.fetchBackoff.reset();
          this.deps.log("Captions: models ready.");
        },
        (e: unknown) => {
          if (fetching.signal.aborted) return;
          const waitMs = this.fetchBackoff.next();
          this.deps.log(`Captions: models not downloaded (${message(e)}); next try in ${Math.round(waitMs / 1000)} s.`);
          this.fetchTimer = setTimeout(() => {
            this.fetchTimer = undefined;
            this.apply();
          }, waitMs);
        },
      )
      .finally(() => {
        this.fetching = null;
        if (this.disposed) return;
        this.apply();
        this.beatSoon();
      });
  }

  private load(): void {
    if (this.engine || this.restartTimer || !this.deps.models.ready()) return;
    try {
      const engine: Engine = { worker: this.deps.spawn(), translator: this.deps.translator(), heard: false, translates: false, running: false };
      this.engine = engine;
      const failed = (why: string) => engine === this.engine && this.fail(why);
      engine.worker.on("message", (m) => engine === this.engine && this.onWorker(engine, m));
      engine.worker.on("exit", () => failed("worker gone"));
      engine.translator.ready.then(
        () => {
          engine.translates = true;
          if (engine === this.engine) this.loaded();
        },
        (e: unknown) => failed(message(e)),
      );
      engine.worker.postMessage({ type: "load", folder: this.deps.models.folder, threads: this.deps.threads });
    } catch (e) {
      this.fail(message(e));
    }
  }

  private loaded(): void {
    if (!this.engine?.heard || !this.engine.translates) return;
    this.apply();
    this.beatSoon();
    void this.translate();
  }

  private unload(): void {
    clearTimeout(this.unloadTimer);
    clearTimeout(this.restartTimer);
    this.unloadTimer = this.restartTimer = undefined;
    const e = this.engine;
    this.engine = null;
    if (!e) return;
    try {
      e.worker.kill();
    } catch {
      // already gone
    }
    e.translator.close();
    this.show();
  }

  private fail(why: string): void {
    this.failures++;
    const over = this.failures >= MAX_FAILURES;
    this.deps.log(`Captions: ${why}; ${over ? "left to the server for this live" : "starting again"}.`);
    this.unload();
    if (!over) {
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        this.apply();
      }, RESTART_MS);
    }
    this.apply();
    this.beatSoon();
  }

  private onWorker(engine: Engine, m: CaptionsWorkerOut): void {
    if (m.type === "ready") {
      engine.heard = true;
      this.loaded();
    } else if (m.type === "lag") {
      this.workerLag = { ms: m.ms, at: this.now() };
    } else if (m.type === "error") {
      this.fail(m.message);
    } else if (engine.running && this.run) {
      this.heard.push({ ...m.heard, id: ++this.lastId, endedAt: this.now() - m.ageMs, durationMs: m.durationMs, levels: m.levels });
      if (this.heard.length > MAX_WAITING) this.heard.shift();
      this.beatSoon();
    }
  }

  private async translate(): Promise<void> {
    while (!this.translating && this.engine?.translates && this.toTranslate.length > 0) {
      const { engine, run } = this;
      const { request, at } = this.toTranslate.shift()!;
      this.translating = { at };
      let text = "";
      try {
        if (this.now() - at < TOO_LATE_MS) text = await engine.translator.translate(request.prompt);
      } catch (e) {
        if (engine === this.engine) this.fail(message(e));
      } finally {
        this.translating = null;
      }
      if (run !== this.run) continue;
      this.translated.push({ id: request.id, text }); // "" too: the server stops waiting for it
      this.beatSoon();
    }
  }

  /** How long the oldest unfinished sentence has been waiting, here or in the worker. */
  private get lagMs(): number {
    const now = this.now();
    const since = now - this.workerLag.at;
    const listening = this.workerLag.ms > 0 ? this.workerLag.ms + since : since > QUIET_WORKER_MS ? since : 0;
    const translating = this.translating ?? this.toTranslate[0];
    return Math.max(listening, translating ? now - translating.at : 0);
  }

  private look(): void {
    if (!this.engine?.running || !this.watch.look(this.lagMs, this.now())) return;
    this.slow = true;
    this.deps.log("Captions: this computer cannot keep up, left to the server for this live.");
    this.toTranslate = [];
    this.apply();
    this.beatSoon();
  }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
