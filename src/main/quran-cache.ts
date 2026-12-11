/** Disk side of the Quran text cache: one JSON file per surah under `userData`, so a live without network keeps it. */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { QuranTextStore, type QuranTextStoreDeps } from "../core/recitation/quran-text";

export function quranTextStore(dir: string, fetch: QuranTextStoreDeps["fetch"], log?: (message: string) => void): QuranTextStore {
  const file = (surah: number) => join(dir, `${surah}.json`);
  return new QuranTextStore({
    fetch,
    log,
    read: async (surah) => JSON.parse(await readFile(file(surah), "utf8")) as unknown,
    write: async (surah, entry) => {
      await mkdir(dir, { recursive: true });
      // Written aside then renamed: a power cut never leaves half a surah.
      await writeFile(`${file(surah)}.tmp`, JSON.stringify(entry), "utf8");
      await rename(`${file(surah)}.tmp`, file(surah));
    },
  });
}
