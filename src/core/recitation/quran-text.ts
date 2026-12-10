/**
 * Quran text of the on-air subtitle (no Electron or DOM imports): the model, the two display helpers shared with the
 * mosque's screens, and the cache in front of the server (memory, then disk, then network).
 *
 * The text never changes under a live: what is cached is returned at once, whatever its age, and revalidated in the
 * background (`If-None-Match`). Nothing here throws: without the text the studio draws the compact banner.
 */

export interface QuranAyah {
  /** Uthmani words; `words[n - 1]` is the word `n` of a recitation position. */
  words: string[];
  /** French translation (Hamidullah), `null` when the server has none. */
  fr: string | null;
}

export interface SurahText {
  surah: number;
  nameAr: string;
  nameTranslit: string;
  ayahs: QuranAyah[];
}

/** Answer of the text request: new text, the held copy is still current (304), or a server without the route (404). */
export type SurahTextFetch =
  | { status: "ok"; etag: string; maxAgeS: number; text: SurahText }
  | { status: "unchanged"; maxAgeS: number }
  | { status: "unsupported" };

/** One surah as kept on disk. */
export interface CachedSurah {
  etag: string;
  maxAgeS: number;
  fetchedAt: number;
  text: SurahText;
}

export const SURAH_COUNT = 114;

export const isSurahNumber = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= SURAH_COUNT;

export function isSurahText(v: unknown): v is SurahText {
  if (!v || typeof v !== "object") return false;
  const s = v as Partial<SurahText>;
  return (
    isSurahNumber(s.surah) &&
    typeof s.nameAr === "string" &&
    typeof s.nameTranslit === "string" &&
    Array.isArray(s.ayahs) &&
    s.ayahs.length > 0 &&
    s.ayahs.every(
      (a) =>
        !!a &&
        Array.isArray(a.words) &&
        a.words.length > 0 &&
        a.words.every((w) => typeof w === "string" && w !== "") &&
        (a.fr === null || typeof a.fr === "string"),
    )
  );
}

/**
 * Display only (same fix as `displayWord` of the screens, `web/src/screen/quran.ts`): Tanzil writes the "open" tanween
 * (idgham, ikhfa) as the tanween followed by a small meem, which Amiri Quran draws literally and reads as an iqlab.
 * Unicode has one character for each of the three, drawn as in the mushaf.
 */
export function displayWord(word: string): string {
  return word
    .replaceAll("ًۭ", "ࣰ")
    .replaceAll("ٌۭ", "ࣱ")
    .replaceAll("ٍۢ", "ࣲ");
}

/** U+06DD followed by Arabic-Indic digits: Amiri Quran encloses the number in the ayah ornament. */
export function ayahMarker(ayah: number): string {
  return "۝" + String(ayah).replace(/\d/g, (d) => String.fromCharCode(0x660 + Number(d)));
}

/** A copy is revalidated at most this often, whatever `Cache-Control` says. */
const MIN_FRESH_S = 60;
/** After a 404 (older server), nothing is asked for this long. */
export const TEXT_UNSUPPORTED_RETRY_MS = 10 * 60_000;
/** After a failure, the same surah is not asked again before this. */
export const TEXT_ERROR_RETRY_MS = 10_000;

export interface QuranTextStoreDeps {
  fetch(surah: number, etag: string | null): Promise<SurahTextFetch>;
  /** The disk copy, as parsed JSON; `null` when there is none. */
  read(surah: number): Promise<unknown>;
  write(surah: number, entry: CachedSurah): Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

export class QuranTextStore {
  private readonly memory = new Map<number, CachedSurah>();
  private readonly inflight = new Map<number, Promise<CachedSurah | null>>();
  private readonly failedAt = new Map<number, number>();
  private unsupportedUntil = 0;
  private readonly now: () => number;

  constructor(private readonly deps: QuranTextStoreDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The text of a surah: the cached copy at once, else from the server; `null` when it cannot be had now. */
  async get(surah: number): Promise<SurahText | null> {
    if (!isSurahNumber(surah)) return null;
    const held = this.memory.get(surah) ?? (await this.load(surah));
    if (!held) return (await this.refresh(surah))?.text ?? null;
    if (this.now() - held.fetchedAt >= Math.max(MIN_FRESH_S, held.maxAgeS) * 1000) void this.refresh(surah);
    return held.text;
  }

  private async load(surah: number): Promise<CachedSurah | null> {
    const raw = (await this.deps.read(surah).catch(() => null)) as Partial<CachedSurah> | null;
    if (!raw || !isSurahText(raw.text) || raw.text.surah !== surah) return null;
    const entry: CachedSurah = {
      etag: typeof raw.etag === "string" ? raw.etag : "",
      maxAgeS: Number(raw.maxAgeS) || 0,
      fetchedAt: Number(raw.fetchedAt) || 0,
      text: raw.text,
    };
    this.memory.set(surah, entry);
    return entry;
  }

  /** One request at a time per surah; returns the copy held afterwards. */
  private refresh(surah: number): Promise<CachedSurah | null> {
    const running = this.inflight.get(surah);
    if (running) return running;
    const held = this.memory.get(surah) ?? null;
    const now = this.now();
    const failed = this.failedAt.get(surah);
    if (now < this.unsupportedUntil || (failed !== undefined && now - failed < TEXT_ERROR_RETRY_MS)) return Promise.resolve(held);
    const request = this.request(surah, held).finally(() => this.inflight.delete(surah));
    this.inflight.set(surah, request);
    return request;
  }

  private async request(surah: number, held: CachedSurah | null): Promise<CachedSurah | null> {
    try {
      const r = await this.deps.fetch(surah, held?.etag || null);
      let next: CachedSurah;
      if (r.status === "unsupported") {
        if (this.unsupportedUntil === 0) this.deps.log?.("Quran text: this server has no text route; the compact verse banner is used.");
        this.unsupportedUntil = this.now() + TEXT_UNSUPPORTED_RETRY_MS;
        return held;
      } else if (r.status === "unchanged") {
        if (!held) throw new Error("304 without a cached copy");
        next = { ...held, maxAgeS: r.maxAgeS, fetchedAt: this.now() };
      } else {
        if (!isSurahText(r.text) || r.text.surah !== surah) throw new Error("unusable answer");
        next = { etag: r.etag, maxAgeS: r.maxAgeS, fetchedAt: this.now(), text: r.text };
      }
      this.failedAt.delete(surah);
      this.memory.set(surah, next);
      await this.deps.write(surah, next).catch((e: unknown) => this.deps.log?.(`Quran text of surah ${surah} not saved: ${String(e)}`));
      return next;
    } catch (e) {
      this.failedAt.set(surah, this.now());
      this.deps.log?.(`Quran text of surah ${surah} unavailable: ${e instanceof Error ? e.message : String(e)}`);
      return held;
    }
  }
}
