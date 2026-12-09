import { powerMonitor } from "electron";
import Bonjour from "bonjour-service";
import { networkInterfaces } from "node:os";
import type { DiscoveryIdentity } from "../core/discovery/txt";
import { buildSadaDiscoveryTxt } from "../core/discovery/txt";
import { normalizeBaseUrl } from "../core/api/sada-api";
import type { KioskSupervisor, KioskView } from "../core/kiosk/supervisor";
import { log } from "./log";

const NETWORK_CHECK_MS = 15_000;
const isPaired = (phase: string) => phase === "standby" || phase === "armed" || phase === "onair";

function networkSignature(): string {
  const entries = Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? [])
      .filter((address) => !address.internal)
      .map((address) => `${name}|${address.address}|${address.family}|${address.mac}`),
  );
  return entries.sort().join("\n");
}

/**
 * Announces the public back-office address only while this Studio is paired.
 * Receiver mode can pass an explicit studio-mode guard when it is introduced.
 */
export class DiscoveryAdvertiser {
  private bonjour: Bonjour | null = null;
  private identity: DiscoveryIdentity | null = null;
  private identityKey = "";
  private revision = 0;
  private disposed = false;
  private lastNetworkSignature = networkSignature();
  private readonly interval: ReturnType<typeof setInterval>;
  private readonly unsubscribe: () => void;
  private readonly onResume = () => this.republish();
  private warnedMissingSlug = false;

  constructor(
    private readonly supervisor: KioskSupervisor,
    private readonly options: { isStudioMode?: () => boolean } = {},
  ) {
    this.unsubscribe = supervisor.subscribe((view) => this.updateFromView(view));
    powerMonitor.on("resume", this.onResume);
    this.interval = setInterval(() => {
      const current = networkSignature();
      if (current !== this.lastNetworkSignature) {
        this.lastNetworkSignature = current;
        this.republish();
      }
    }, NETWORK_CHECK_MS);
    this.interval.unref?.();
    this.updateFromView(supervisor.view);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.revision++;
    clearInterval(this.interval);
    powerMonitor.removeListener("resume", this.onResume);
    this.unsubscribe();
    const bonjour = this.bonjour;
    this.bonjour = null;
    if (!bonjour) return;
    await new Promise<void>((resolve) => bonjour.unpublishAll(resolve));
    await new Promise<void>((resolve) => bonjour.destroy(resolve));
  }

  /** Re-evaluates the mode guard after the app switches between Studio and receiver mode. */
  refreshMode(): void {
    this.updateFromView(this.supervisor.view);
  }

  private updateFromView(view: KioskView): void {
    if (!isPaired(view.phase) || this.options.isStudioMode?.() === false) {
      this.setIdentity(null);
      return;
    }
    const mosque = view.mosque;
    if (!mosque?.slug) {
      if (!this.warnedMissingSlug) {
        this.warnedMissingSlug = true;
        log("DNS-SD advertisement skipped: the paired mosque has no slug.");
      }
      this.setIdentity(null);
      return;
    }
    try {
      const identity = {
        baseUrl: normalizeBaseUrl(view.baseUrl),
        slug: mosque.slug,
        mosqueName: mosque.name,
      };
      this.warnedMissingSlug = false;
      this.setIdentity(identity);
    } catch (error) {
      log(`DNS-SD advertisement skipped: ${error instanceof Error ? error.message : String(error)}`);
      this.setIdentity(null);
    }
  }

  private setIdentity(identity: DiscoveryIdentity | null): void {
    const key = identity ? JSON.stringify(identity) : "";
    if (key === this.identityKey) return;
    this.identityKey = key;
    this.identity = identity;
    this.republish();
  }

  private republish(): void {
    if (this.disposed) return;
    const identity = this.identity;
    const revision = ++this.revision;
    let bonjour: Bonjour;
    try {
      if (!this.bonjour && !identity) return;
      bonjour = this.bonjour ?? new Bonjour({}, (error: Error) => log(`DNS-SD error: ${error.message}`));
      this.bonjour = bonjour;
    } catch (error) {
      log(`DNS-SD could not start: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    bonjour.unpublishAll(() => {
      if (this.disposed || revision !== this.revision || this.identity !== identity) return;
      if (!identity) {
        this.bonjour = null;
        bonjour.destroy();
        return;
      }
      try {
        bonjour.publish({
          name: `Sada Studio — ${identity.mosqueName}`,
          type: "sada",
          protocol: "tcp",
          port: 9,
          txt: buildSadaDiscoveryTxt(identity),
        });
      } catch (error) {
        log(`DNS-SD advertisement failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }
}

export function startDiscoveryAdvertiser(
  supervisor: KioskSupervisor,
  options?: { isStudioMode?: () => boolean },
): DiscoveryAdvertiser {
  return new DiscoveryAdvertiser(supervisor, options);
}
