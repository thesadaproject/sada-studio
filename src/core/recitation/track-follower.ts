/**
 * Keeps an audio tap bound to the audio track that is on air (no Electron or DOM imports).
 *
 * The programme `MediaStream` object is reused while its tracks are replaced (microphone change, capture restart, mix
 * switched on or off), and a track changed by script fires no event: the current track is therefore asked for again
 * on every `sync()` and the tap is rebuilt when it is another one.
 */
import { Backoff } from "../kiosk/backoff";

export interface FollowedTrack {
  readonly id: string;
  readonly readyState: "live" | "ended";
}

export interface AudioTap {
  setMuted(muted: boolean): void;
  dispose(): void;
}

export interface TapReport {
  ready(): void;
  failed(detail: string): void;
}

export interface TrackFollowerDeps<T extends FollowedTrack> {
  /** The audio track on air now (null: none). */
  track: () => T | null;
  open: (track: T, muted: boolean, report: TapReport) => AudioTap;
  /** A tap could not be built (`detail`), or one works again (null). */
  onError: (detail: string | null) => void;
  now?: () => number;
  backoff?: Backoff;
}

export class TrackFollower<T extends FollowedTrack> {
  private tap: AudioTap | null = null;
  private trackId: string | null = null;
  private retryAtMs = 0;
  private muted = false;
  private disposed = false;
  private readonly backoff: Backoff;
  private readonly now: () => number;

  constructor(private readonly deps: TrackFollowerDeps<T>) {
    this.backoff = deps.backoff ?? new Backoff({ baseMs: 5_000, maxMs: 60_000, jitter: 0 });
    this.now = deps.now ?? (() => Date.now());
  }

  sync(): void {
    if (this.disposed) return;
    const found = this.deps.track();
    const track = found && found.readyState === "live" ? found : null;
    const id = track?.id ?? null;
    if (id !== this.trackId) {
      this.close();
      this.trackId = id;
      this.retryAtMs = 0;
      this.backoff.reset();
    }
    if (!track || this.tap || this.now() < this.retryAtMs) return;

    let current: AudioTap | null = null;
    let failure: string | null = null;
    const report: TapReport = {
      ready: () => {
        if (this.disposed || (current && this.tap !== current)) return;
        this.backoff.reset();
        this.deps.onError(null);
      },
      failed: (detail) => {
        // `open` may fail before it returns; a tap already replaced has nothing left to say.
        if (!current) failure = detail;
        else if (this.tap === current) this.fail(detail);
      },
    };
    try {
      current = this.deps.open(track, this.muted, report);
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e));
      return;
    }
    this.tap = current;
    if (failure !== null) this.fail(failure);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.tap?.setMuted(muted);
  }

  dispose(): void {
    this.disposed = true;
    this.close();
  }

  private fail(detail: string): void {
    this.close();
    this.retryAtMs = this.now() + this.backoff.next();
    this.deps.onError(detail);
  }

  private close(): void {
    const tap = this.tap;
    this.tap = null;
    tap?.dispose();
  }
}
