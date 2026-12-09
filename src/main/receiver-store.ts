import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_RECEIVER_CONFIG, normalizeReceiverConfig, type ReceiverConfig } from "../core/receiver/mode";

/**
 * Persisted operating mode (`studio` or `receiver`) and receiver display target in `userData/app-mode.json`.
 * Contains no secrets: readable synchronously before Electron's `ready` event so `--autoplay-policy` can be set.
 */
export class ReceiverStore {
  private readonly file: string;

  constructor(userData: string) {
    this.file = join(userData, "app-mode.json");
  }

  load(): ReceiverConfig {
    try {
      return normalizeReceiverConfig(JSON.parse(readFileSync(this.file, "utf8")));
    } catch {
      return { ...DEFAULT_RECEIVER_CONFIG };
    }
  }

  save(config: ReceiverConfig): ReceiverConfig {
    const clean = normalizeReceiverConfig(config);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(clean, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      // Disk full or locked: configuration holds in memory for the current run.
    }
    return clean;
  }
}
