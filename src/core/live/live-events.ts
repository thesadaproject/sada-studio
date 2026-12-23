import type { LiveEventsReply } from "../api/types";

export interface LiveEventsDeps {
  /** One long poll. Rejects on failure. */
  poll(rev: number | null, direct: boolean): Promise<LiveEventsReply>;
  /** Gives up the poll in flight (it then rejects or answers, both are ignored). */
  cancel(): void;
  /** Last `rev` the Régie store applied. */
  rev(): number | null;
  /** Reads the live state now, through the store's usual call. */
  refresh(): Promise<void>;
  onOffer(session: string, sdp: string): void;
  onClosed(session: string): void;
  /** The server says this device does not feed the live: no screen may show its picture. */
  onNotPublishing(): void;
  now?(): number;
}

/** An older server (404) is asked again this rarely. */
export const UNSUPPORTED_RETRY_MS = 5 * 60_000;
/** Normal for a moment when the live starts or its link comes back. */
export const NOT_PUBLISHING_RETRY_MS = 3_000;
const FAIL_BASE_MS = 1_000;
const FAIL_MAX_MS = 30_000;
/** The status still shows an older `rev` than the one announced: read it again after this, doubled each time. */
const LAG_BASE_MS = 200;
const LAG_MAX_MS = 3_000;
/** A slow status read must not hold the next long poll: a screen waits 6 s at most for its answer. */
const REFRESH_WAIT_MS = 2_000;
/** A server that answers "nothing" at once is not asked more often than this. */
const MIN_IDLE_GAP_MS = 1_000;

/**
 * Long poll of the live's events: the state changed (read it now rather than at the next poll), a screen wants the
 * picture directly, a screen left. It only adds to the normal polling, which goes on whatever happens here.
 */
export class LiveEventsLoop {
  private generation = 0;
  private direct = false;
  private wake: (() => void) | null = null;
  private readonly now: () => number;

  constructor(private readonly d: LiveEventsDeps) {
    this.now = d.now ?? Date.now;
  }

  start(): void {
    void this.run(++this.generation);
  }

  stop(): void {
    this.generation++;
    this.wake?.();
    this.d.cancel();
  }

  /** Whether this studio can serve screens now: told to the server at once, not at the end of the poll in flight. */
  setDirect(direct: boolean): void {
    if (direct === this.direct) return;
    this.direct = direct;
    this.d.cancel();
  }

  private async run(gen: number): Promise<void> {
    let failures = 0;
    let lag = 0;
    while (gen === this.generation) {
      const direct = this.direct;
      const startedAt = this.now();
      let events: LiveEventsReply;
      try {
        events = await this.d.poll(this.d.rev(), direct);
      } catch {
        if (gen !== this.generation) return;
        if (direct !== this.direct) continue; // cancelled to announce the new value
        await this.sleep(Math.min(FAIL_MAX_MS, FAIL_BASE_MS * 2 ** Math.min(failures++, 10)));
        continue;
      }
      if (gen !== this.generation) return;
      failures = 0;
      if (events === "not_publishing") this.d.onNotPublishing();
      if (typeof events === "string") {
        await this.sleep(events === "unsupported" ? UNSUPPORTED_RETRY_MS : NOT_PUBLISHING_RETRY_MS);
        continue;
      }
      for (const session of events.closed) this.d.onClosed(session);
      for (const o of events.offers) this.d.onOffer(o.session, o.sdp);

      if (events.changed && !this.caughtUp(events.rev)) {
        await Promise.race([this.d.refresh().catch(() => undefined), this.sleep(REFRESH_WAIT_MS)]);
        if (gen !== this.generation) return;
        if (this.caughtUp(events.rev)) lag = 0;
        else await this.sleep(Math.min(LAG_MAX_MS, LAG_BASE_MS * 2 ** Math.min(lag++, 10)));
      } else {
        lag = 0;
        const empty = events.offers.length === 0 && events.closed.length === 0;
        if (empty && this.now() - startedAt < MIN_IDLE_GAP_MS) await this.sleep(MIN_IDLE_GAP_MS);
      }
    }
  }

  /** The store already holds the announced state (often our own command): nothing to read. */
  private caughtUp(rev: number | null): boolean {
    const held = this.d.rev();
    return rev !== null && held !== null && held >= rev;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.wake === done) this.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }
}
