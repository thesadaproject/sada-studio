/**
 * Rate-limited publisher of the live recitation position for the mosque's screens (no Electron or DOM imports).
 * The position itself comes from `RecitationSmoother.position`.
 *
 * Sending policy:
 * - Send immediately on any change of surah/ayah/word, at most 4 requests/s (250 ms min interval),
 *   coalescing intermediate changes so the latest value wins.
 * - While active with a non-null position, resend a keep-alive every 5 s.
 * - Send a single `null` when the position becomes hidden or when tracking stops.
 * - `seq` increases on every send for the lifetime of the app run.
 * - `404` ("unsupported") disables sending for the rest of the app run and logs once; other errors are ignored
 *   without throwing or blocking.
 */
import type { RecitationPosition, RecitationPublishResult } from "./types";

/** Minimum delay between two HTTP posts (250 ms -> at most 4 requests per second). */
export const RECITATION_PUBLISH_MIN_INTERVAL_MS = 250;
/** Keep-alive interval for resending the current non-null position while active. */
export const RECITATION_PUBLISH_KEEPALIVE_MS = 5_000;

export function sameRecitationPosition(a: RecitationPosition | null, b: RecitationPosition | null): boolean {
  return a === b || (a !== null && b !== null && a.surah === b.surah && a.ayah === b.ayah && a.word === b.word);
}

export interface RecitationPublisherDeps {
  send: (seq: number, position: RecitationPosition | null) => Promise<RecitationPublishResult>;
  log?: (message: string) => void;
  /** The server turned out not to have the route: `publishing` became false. */
  onUnsupported?: () => void;
  now?: () => number;
  minIntervalMs?: number;
  keepAliveMs?: number;
}

const defaultNow = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof (timer as { unref: unknown }).unref === "function") {
    (timer as { unref(): void }).unref();
  }
}

/** Pure rate-limited scheduler that publishes smoothed word-level positions to the Sadā server. */
export class RecitationPublisher {
  private readonly deps: RecitationPublisherDeps;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly minIntervalMs: number;
  private readonly keepAliveMs: number;
  private seq = 0;
  private unsupported = false;
  private active = false;
  private disposed = false;
  private current: RecitationPosition | null = null;
  private lastSent: RecitationPosition | null = null;
  private lastSendAtMs: number | null = null;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private keepAliveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: RecitationPublisherDeps) {
    this.deps = deps;
    this.log = deps.log ?? (() => undefined);
    this.now = deps.now ?? defaultNow;
    this.minIntervalMs = deps.minIntervalMs ?? RECITATION_PUBLISH_MIN_INTERVAL_MS;
    this.keepAliveMs = deps.keepAliveMs ?? RECITATION_PUBLISH_KEEPALIVE_MS;
  }

  /** Positions are being sent to the server (active, and the server has the route). */
  get publishing(): boolean {
    return this.active && !this.unsupported && !this.disposed;
  }

  get isUnsupported(): boolean {
    return this.unsupported;
  }

  get sequence(): number {
    return this.seq;
  }

  /** Follows the mosque's "show the text on screens" setting. Turning off after a non-null send emits one `null`. */
  setActive(next: boolean): void {
    if (this.disposed || this.active === next) return;
    this.active = next;
    if (this.unsupported) return;

    if (next) {
      if (this.current !== null && !sameRecitationPosition(this.current, this.lastSent)) {
        this.scheduleSend();
      } else if (this.current !== null) {
        this.clearThrottle();
        this.armKeepAlive();
      }
    } else {
      this.clearKeepAlive();
      if (this.lastSent !== null) {
        this.scheduleSend();
      } else {
        this.clearThrottle();
      }
    }
  }

  /** Updates the latest derived position (`null` when hidden or when tracking stops). */
  update(position: RecitationPosition | null): void {
    if (this.disposed) return;
    const next = position ? { surah: position.surah, ayah: position.ayah, word: position.word } : null;
    if (sameRecitationPosition(this.current, next)) return;
    this.current = next;
    if (!this.active || this.unsupported) return;

    if (next === null) {
      this.clearKeepAlive();
      if (this.lastSent === null) {
        this.clearThrottle();
        return;
      }
    }
    this.scheduleSend();
  }

  /** Permanently stops all timers (called on shutdown). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
    this.clearThrottle();
    this.clearKeepAlive();
  }

  private desiredTarget(): RecitationPosition | null {
    return this.active ? this.current : null;
  }

  private scheduleSend(): void {
    if (this.disposed || this.unsupported) return;
    const target = this.desiredTarget();
    if (sameRecitationPosition(target, this.lastSent)) {
      this.clearThrottle();
      if (target !== null && this.active) this.armKeepAlive();
      return;
    }

    const now = this.now();
    const elapsed = this.lastSendAtMs === null ? Infinity : now - this.lastSendAtMs;
    if (elapsed >= this.minIntervalMs) {
      this.clearThrottle();
      this.dispatch(target, now);
    } else if (this.throttleTimer === null) {
      const wait = Math.min(this.minIntervalMs, Math.max(0, this.minIntervalMs - elapsed));
      this.throttleTimer = setTimeout(() => {
        this.throttleTimer = null;
        this.flushThrottled();
      }, wait);
      unrefTimer(this.throttleTimer);
    }
  }

  private flushThrottled(): void {
    if (this.disposed || this.unsupported) return;
    const target = this.desiredTarget();
    if (sameRecitationPosition(target, this.lastSent)) {
      if (target !== null && this.active) this.armKeepAlive();
      return;
    }
    this.dispatch(target, this.now());
  }

  private dispatch(target: RecitationPosition | null, now: number): void {
    const seq = ++this.seq;
    const payload = target ? { surah: target.surah, ayah: target.ayah, word: target.word } : null;
    this.lastSendAtMs = now;
    this.lastSent = payload;

    if (payload !== null && this.active) {
      this.armKeepAlive();
    } else {
      this.clearKeepAlive();
    }

    try {
      Promise.resolve(this.deps.send(seq, payload))
        .then((result) => {
          if (result === "unsupported") this.markUnsupported();
        })
        .catch(() => {
          // Other errors are ignored; next change or keep-alive retries without disturbing the live.
        });
    } catch {
      // Defensive: never throw synchronously into the live.
    }
  }

  private armKeepAlive(): void {
    this.clearKeepAlive();
    if (this.disposed || this.unsupported || !this.active || this.current === null) return;
    this.keepAliveTimer = setTimeout(() => {
      this.keepAliveTimer = null;
      if (this.disposed || this.unsupported || !this.active || this.current === null) return;
      if (this.throttleTimer !== null) return;
      this.dispatch(this.current, this.now());
    }, this.keepAliveMs);
    unrefTimer(this.keepAliveTimer);
  }

  private markUnsupported(): void {
    if (this.unsupported) return;
    this.unsupported = true;
    this.clearThrottle();
    this.clearKeepAlive();
    this.log("Recitation screen endpoint unavailable (404); disabling screen recitation updates for this session.");
    this.deps.onUnsupported?.();
  }

  private clearThrottle(): void {
    if (this.throttleTimer !== null) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
  }

  private clearKeepAlive(): void {
    if (this.keepAliveTimer !== null) {
      clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }
}
