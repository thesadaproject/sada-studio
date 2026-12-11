/**
 * Renderer-side view of the Quran text (no Electron or DOM imports): asks for the surah being recited (and the next
 * one ahead of time) without ever making the live wait.
 */
import { isSurahNumber, type SurahText } from "./quran-text";

/** While the first request runs, nothing is drawn; past this, the compact banner stands in. */
export const TEXT_GRACE_MS = 1_500;
export const TEXT_RETRY_MS = 15_000;

/** `pending`: not there yet, worth waiting for a moment. `null`: not available, draw the compact banner. */
export type SurahLookup = SurahText | "pending" | null;

export interface SurahFollowerDeps {
  load(surah: number): Promise<SurahText | null>;
  /** What `lookup` answers may have changed: ask again. */
  onChange(): void;
  now?: () => number;
}

interface Entry {
  text: SurahText | null;
  loading: boolean;
  requestedAt: number;
  failedAt: number | null;
}

export class SurahFollower {
  private readonly entries = new Map<number, Entry>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly now: () => number;
  private disposed = false;

  constructor(private readonly deps: SurahFollowerDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  lookup(surah: number): SurahLookup {
    const entry = this.request(surah);
    if (isSurahNumber(surah + 1)) this.request(surah + 1);
    if (!entry) return null;
    if (entry.text) return entry.text;
    return entry.loading && entry.failedAt === null && this.now() - entry.requestedAt < TEXT_GRACE_MS ? "pending" : null;
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private request(surah: number): Entry | null {
    if (!isSurahNumber(surah)) return null;
    let entry = this.entries.get(surah);
    if (entry && (entry.text || entry.loading || (entry.failedAt !== null && this.now() - entry.failedAt < TEXT_RETRY_MS))) return entry;
    if (!entry) {
      entry = { text: null, loading: false, requestedAt: this.now(), failedAt: null };
      this.entries.set(surah, entry);
      this.later(TEXT_GRACE_MS);
    }
    this.fetch(surah, entry);
    return entry;
  }

  private fetch(surah: number, entry: Entry): void {
    entry.loading = true;
    void this.deps
      .load(surah)
      .catch(() => null)
      .then((text) => {
        if (this.disposed) return;
        entry.loading = false;
        entry.text = text;
        entry.failedAt = text ? null : this.now();
        // A failure is asked again later, for as long as the surah is looked up.
        if (!text) this.later(TEXT_RETRY_MS);
        this.deps.onChange();
      });
  }

  private later(ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.disposed) this.deps.onChange();
    }, ms);
    this.timers.add(timer);
  }
}
