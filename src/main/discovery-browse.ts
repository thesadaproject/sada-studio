import Bonjour, { type Browser, type Service } from "bonjour-service";
import {
  DISCOVERY_TIMEOUT_MS,
  deduplicateStudios,
  parseDiscoveryTxt,
  type DiscoveredStudio,
  type DiscoverySnapshot,
} from "../core/receiver/discovery";
import { log } from "./log";

export interface BrowseOptions {
  timeoutMs?: number;
  onChange: (snapshot: DiscoverySnapshot) => void;
}

export type BonjourFactory = (onError: (err: unknown) => void) => Pick<Bonjour, "find" | "destroy">;

/**
 * Browses `_sada._tcp` on the local network for up to 10 s to discover a paired Sada Studio.
 * Kept in its own module so advertising (`feat/screen-discovery`) never conflicts with receiver browsing.
 */
export class StudioDiscoveryBrowser {
  private bonjour: Pick<Bonjour, "find" | "destroy"> | null = null;
  private browser: Browser | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly byFqdn = new Map<string, DiscoveredStudio>();
  private searching = false;

  constructor(private readonly createBonjour: BonjourFactory = (onError) => new Bonjour(undefined, onError)) {}

  get snapshot(): DiscoverySnapshot {
    return {
      searching: this.searching,
      studios: deduplicateStudios([...this.byFqdn.values()]),
    };
  }

  start(options: BrowseOptions): DiscoverySnapshot {
    this.stop();
    const timeoutMs = options.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
    this.byFqdn.clear();
    this.searching = true;

    const emit = () => options.onChange(this.snapshot);

    try {
      const instance = this.createBonjour((err: unknown) => {
        log(`mDNS browse error: ${err instanceof Error ? err.message : String(err)}`);
      });
      this.bonjour = instance;
      const upsert = (service: Service) => {
        const parsed = parseDiscoveryTxt(service.txt);
        const key = service.fqdn || `${service.name}:${service.host}`;
        if (!parsed) {
          if (this.byFqdn.delete(key)) emit();
          return;
        }
        const prev = this.byFqdn.get(key);
        if (prev && prev.baseUrl === parsed.baseUrl && prev.slug === parsed.slug && prev.mosque === parsed.mosque) {
          return;
        }
        this.byFqdn.set(key, parsed);
        emit();
      };
      const browser = instance.find({ type: "sada", protocol: "tcp" }, upsert);
      browser.on("txt-update", (next: Service) => upsert(next));
      browser.on("down", (gone: Service) => {
        const key = gone.fqdn || `${gone.name}:${gone.host}`;
        if (this.byFqdn.delete(key)) emit();
      });
      this.browser = browser;
    } catch (e) {
      log(`mDNS browse unavailable: ${e instanceof Error ? e.message : String(e)}`);
      this.searching = false;
      this.cleanupSocket();
      return this.snapshot;
    }

    this.timer = setTimeout(() => {
      this.searching = false;
      this.cleanupSocket();
      emit();
    }, timeoutMs);

    return this.snapshot;
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.searching = false;
    this.cleanupSocket();
  }

  private cleanupSocket(): void {
    try {
      this.browser?.stop();
    } catch {
      /* ignore teardown errors */
    }
    this.browser = null;
    try {
      this.bonjour?.destroy();
    } catch {
      /* ignore teardown errors */
    }
    this.bonjour = null;
  }
}
