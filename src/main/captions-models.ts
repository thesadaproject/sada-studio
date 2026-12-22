/**
 * Fetches the files of the captions into the application's data folder (no Electron import). A download is resumed
 * where it stopped, checked against its SHA-256, and takes its name only then: a file that is there is a good one.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync } from "node:fs";
import { appendFile, mkdir, open, rename, rm, stat, statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { LLAMA_FOLDER, MODEL_FILES, nemoDescription, type ModelFile } from "../core/captions/models";

/** While a live is sent, the connection is for it. */
const GENTLE_BYTES_PER_S = 2_000_000;
/** Nothing received for this long: the connection is dead. */
const STALL_MS = 60_000;
/** Left free on the disk, after the download. */
const SPARE_BYTES = 1_000_000_000;
const UNPACKING = ".unpacked";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface FetchOptions {
  onProgress: (percent: number) => void;
  /** A live is being sent: go slowly. */
  gentle: () => boolean;
  signal: AbortSignal;
}

export class CaptionsModels {
  private readonly files: ModelFile[] = Object.values(MODEL_FILES);

  constructor(
    readonly folder: string,
    private readonly archive: ModelFile | null,
    private readonly deps: { fetch?: typeof fetch; files?: ModelFile[] } = {},
  ) {
    if (deps.files) this.files = deps.files;
  }

  private at(file: ModelFile): string {
    return join(this.folder, file.path);
  }

  private missing(): ModelFile[] {
    const files = this.files.filter((f) => !existsSync(this.at(f)));
    return this.archive && !this.server() ? [...files, this.archive] : files;
  }

  ready(): boolean {
    return this.server() !== null && this.missing().length === 0;
  }

  /** llama.cpp's server, wherever it is in its folder: of this build, and not from an unpacking that was cut short. */
  server(): string | null {
    const root = join(this.folder, LLAMA_FOLDER);
    if (!this.archive || !existsSync(root)) return null;
    const build = basename(this.archive.path);
    const names = readdirSync(root, { recursive: true, encoding: "utf8" });
    const name = names.find((n) => /(^|[\\/])llama-server(\.exe)?$/.test(n) && n.includes(build) && !n.includes(UNPACKING));
    return name ? join(root, name) : null;
  }

  async fetch(o: FetchOptions): Promise<void> {
    const missing = this.missing();
    const total = missing.reduce((sum, f) => sum + f.size, 0);
    await mkdir(this.folder, { recursive: true });
    const { bavail, bsize } = await statfs(this.folder);
    if (bavail * bsize < total + SPARE_BYTES) throw new Error(`not enough disk space: ${Math.ceil((total + SPARE_BYTES) / 1e9)} GB needed`);
    let done = 0;
    for (const file of missing) {
      const part = `${this.at(file)}.part`;
      await mkdir(dirname(part), { recursive: true });
      await this.download(file, part, o, (received) => o.onProgress(Math.min(99, Math.floor((100 * (done + received)) / total))));
      if ((await sha256(part)) !== file.sha256) {
        await rm(part, { force: true });
        throw new Error(`${file.path}: unexpected content`);
      }
      await this.finish(file, part);
      done += file.size;
    }
  }

  private async download(file: ModelFile, part: string, o: FetchOptions, received: (bytes: number) => void): Promise<void> {
    let at = await stat(part).then((s) => s.size, () => 0);
    if (at >= file.size) return; // whole already: the checksum decides
    const stalled = new AbortController();
    let timer = setTimeout(() => stalled.abort(), STALL_MS);
    const out = await open(part, "a");
    try {
      const res = await (this.deps.fetch ?? fetch)(file.url, {
        headers: at > 0 ? { Range: `bytes=${at}-` } : {},
        signal: AbortSignal.any([o.signal, stalled.signal]),
      });
      if (!res.ok || !res.body) throw new Error(`${file.path}: HTTP ${res.status}`);
      if (at > 0 && res.status !== 206) {
        await out.truncate(0); // the whole file is sent again
        at = 0;
      }
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(timer);
        await out.write(chunk);
        at += chunk.length;
        if (at > file.size) break; // the checksum will refuse it
        received(at);
        if (o.gentle()) await wait((chunk.length / GENTLE_BYTES_PER_S) * 1000);
        timer = setTimeout(() => stalled.abort(), STALL_MS);
      }
    } finally {
      clearTimeout(timer);
      await out.close();
    }
  }

  private async finish(file: ModelFile, part: string): Promise<void> {
    const target = this.at(file);
    if (file.finish === "archive") {
      const unpacked = `${target}${UNPACKING}`;
      await rm(unpacked, { recursive: true, force: true });
      await mkdir(unpacked, { recursive: true });
      // Windows has had bsdtar since 2018: it opens zip files too
      const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
      await promisify(execFile)(tar, ["-xf", part, "-C", unpacked]);
      await rm(target, { recursive: true, force: true });
      await rename(unpacked, target);
      await rm(part, { force: true });
      return;
    }
    // Another name while it is completed: cut here, it is neither a model nor a download to resume.
    const whole = `${target}.whole`;
    await rename(part, whole);
    if (file.finish === "nemo") await appendFile(whole, nemoDescription());
    await rename(whole, target);
  }
}

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
