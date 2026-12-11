import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ayahMarker, displayWord, QuranTextStore, TEXT_ERROR_RETRY_MS, TEXT_UNSUPPORTED_RETRY_MS, type CachedSurah, type QuranTextStoreDeps, type SurahText } from "../src/core/recitation/quran-text";
import { SurahFollower, TEXT_GRACE_MS, TEXT_RETRY_MS } from "../src/core/recitation/surah-follower";
import { quranTextStore } from "../src/main/quran-cache";

const surah = (n: number, fr: string | null = "fr"): SurahText => ({ surah: n, nameAr: "ا", nameTranslit: "X", ayahs: [{ words: ["a"], fr }] });
const flush = () => new Promise((r) => setImmediate(r));

function store(over: Partial<QuranTextStoreDeps> = {}) {
  let now = 1_000_000_000;
  const disk = new Map<number, CachedSurah>();
  const fetch = vi.fn<QuranTextStoreDeps["fetch"]>(async (n) => ({ status: "ok", etag: `"${n}"`, maxAgeS: 3600, text: surah(n) }));
  const deps: QuranTextStoreDeps = {
    fetch,
    read: async (n) => disk.get(n) ?? null,
    write: async (n, e) => void disk.set(n, e),
    now: () => now,
    ...over,
  };
  return { store: new QuranTextStore(deps), deps, disk, fetch, later: (ms: number) => (now += ms) };
}

describe("display helpers (as on the screens)", () => {
  it("replaces the open tanween written as tanween + small meem", () => {
    expect(displayWord("ًۭ ٌۭ ٍۢ")).toBe("ࣰ ࣱ ࣲ");
  });

  it("writes the ayah number in Arabic-Indic digits after the ornament", () => {
    expect(ayahMarker(282)).toBe("۝٢٨٢");
  });
});

describe("QuranTextStore", () => {
  it("fetches once, keeps in memory and on disk", async () => {
    const s = store();
    expect(await s.store.get(53)).toEqual(surah(53));
    expect(await s.store.get(53)).toEqual(surah(53));
    expect(s.fetch).toHaveBeenCalledTimes(1);
    expect(s.disk.get(53)).toMatchObject({ etag: '"53"', text: surah(53) });
  });

  it("serves the disk copy without network, and revalidates a stale one with its ETag in the background", async () => {
    const fetch = vi.fn<QuranTextStoreDeps["fetch"]>(async () => {
      throw new Error("offline");
    });
    const s = store({ fetch });
    s.disk.set(53, { etag: '"old"', maxAgeS: 3600, fetchedAt: 0, text: surah(53) });
    expect(await s.store.get(53)).toEqual(surah(53));
    expect(fetch).toHaveBeenCalledWith(53, '"old"');
  });

  it("keeps the copy on 304 and counts it fresh again", async () => {
    const fetch = vi.fn<QuranTextStoreDeps["fetch"]>(async () => ({ status: "unchanged", maxAgeS: 3600 }));
    const s = store({ fetch });
    s.disk.set(53, { etag: '"e"', maxAgeS: 3600, fetchedAt: 0, text: surah(53) });
    await s.store.get(53);
    await flush();
    await s.store.get(53);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops asking for a while after a 404 (older server)", async () => {
    const fetch = vi.fn<QuranTextStoreDeps["fetch"]>(async () => ({ status: "unsupported" }));
    const s = store({ fetch });
    expect(await s.store.get(1)).toBeNull();
    expect(await s.store.get(2)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    s.later(TEXT_UNSUPPORTED_RETRY_MS);
    await s.store.get(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("answers null on a failure, and tries again after a moment", async () => {
    const fetch = vi.fn<QuranTextStoreDeps["fetch"]>(async () => {
      throw new Error("offline");
    });
    const s = store({ fetch });
    expect(await s.store.get(1)).toBeNull();
    expect(await s.store.get(1)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    s.later(TEXT_ERROR_RETRY_MS);
    await s.store.get(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("ignores a damaged disk copy and another surah's answer", async () => {
    const s = store({ read: async () => ({ text: { surah: 1, ayahs: "?" } }), fetch: async () => ({ status: "ok", etag: "", maxAgeS: 0, text: surah(2) }) });
    expect(await s.store.get(1)).toBeNull();
    expect(await s.store.get(115)).toBeNull();
  });

  describe("on disk", () => {
    let dir = "";
    afterEach(() => rm(dir, { recursive: true, force: true }));

    it("is found again by the next run", async () => {
      dir = await mkdtemp(join(tmpdir(), "quran-"));
      const online = quranTextStore(join(dir, "quran"), async (n) => ({ status: "ok", etag: '"v1"', maxAgeS: 86_400, text: surah(n) }));
      await online.get(53);
      expect(await readdir(join(dir, "quran"))).toEqual(["53.json"]);
      const offline = quranTextStore(join(dir, "quran"), async () => {
        throw new Error("offline");
      });
      expect(await offline.get(53)).toEqual(surah(53));
    });
  });
});

describe("SurahFollower", () => {
  afterEach(() => vi.useRealTimers());

  it("asks for the recited surah and the next one, and answers once it is there", async () => {
    const load = vi.fn(async (n: number) => surah(n));
    const changed = vi.fn();
    const f = new SurahFollower({ load, onChange: changed, now: () => 0 });
    expect(f.lookup(53)).toBe("pending");
    expect(load.mock.calls).toEqual([[53], [54]]);
    await flush();
    expect(changed).toHaveBeenCalled();
    expect(f.lookup(53)).toEqual(surah(53));
    expect(load).toHaveBeenCalledTimes(2);
    f.lookup(114);
    expect(load).toHaveBeenCalledTimes(3);
    f.dispose();
  });

  it("gives up waiting after a moment, and asks again later", async () => {
    vi.useFakeTimers();
    let now = 0;
    const load = vi.fn(async (): Promise<SurahText | null> => null);
    const changed = vi.fn();
    const f = new SurahFollower({ load, onChange: changed, now: () => now });
    f.lookup(114);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.lookup(114)).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
    now = TEXT_RETRY_MS;
    f.lookup(114);
    expect(load).toHaveBeenCalledTimes(2);
    f.dispose();
  });

  it("falls back when the first answer is slow", () => {
    vi.useFakeTimers();
    let now = 0;
    const changed = vi.fn();
    const f = new SurahFollower({ load: () => new Promise(() => undefined), onChange: changed, now: () => now });
    expect(f.lookup(2)).toBe("pending");
    now = TEXT_GRACE_MS;
    vi.advanceTimersByTime(TEXT_GRACE_MS);
    expect(changed).toHaveBeenCalled();
    expect(f.lookup(2)).toBeNull();
    f.dispose();
  });
});
