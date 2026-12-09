import { ipcMain } from "electron";
import type { PendingScreen } from "../core/api/types";
import { ApiError, DeviceRevokedError } from "../core/errors";
import type { KioskSupervisor } from "../core/kiosk/supervisor";
import type { Kiosk } from "./ipc";
import { log } from "./log";

const POLL_INTERVAL_MS = 5_000;
const isPaired = (phase: string) => phase === "standby" || phase === "armed" || phase === "onair";
const isScreenId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(id);

function isHttpError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

class PendingScreenPoller {
  private enabled = false;
  private pausedForAuth = false;
  private disposed = false;
  private inFlight = false;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: PendingScreen[] = [];
  private readonly unsubscribe: () => void;

  constructor(
    supervisor: KioskSupervisor,
    private readonly getPending: () => Promise<PendingScreen[]>,
    private readonly publish: (pending: PendingScreen[]) => void,
  ) {
    this.unsubscribe = supervisor.subscribe((view) => this.setEnabled(isPaired(view.phase)));
    this.setEnabled(isPaired(supervisor.view.phase));
  }

  snapshot(): PendingScreen[] {
    return this.pending;
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    clearTimeout(this.timer);
    this.unsubscribe();
  }

  pauseForUnauthorized(): void {
    this.pausedForAuth = true;
    clearTimeout(this.timer);
    this.update([]);
  }

  private setEnabled(enabled: boolean): void {
    if (this.disposed || enabled === this.enabled) return;
    this.enabled = enabled;
    this.generation++;
    clearTimeout(this.timer);
    if (!enabled) {
      this.pausedForAuth = false;
      this.update([]);
      return;
    }
    this.pausedForAuth = false;
    void this.poll(this.generation);
  }

  private update(pending: PendingScreen[]): void {
    this.pending = pending;
    this.publish(pending);
  }

  private async poll(generation: number): Promise<void> {
    if (this.disposed || !this.enabled || this.pausedForAuth || this.inFlight) return;
    this.inFlight = true;
    try {
      const pending = await this.getPending();
      if (generation === this.generation && this.enabled && !this.pausedForAuth) this.update(pending);
    } catch (error) {
      if (error instanceof DeviceRevokedError) {
        this.pauseForUnauthorized();
      } else {
        log(`Screen approval polling failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      this.inFlight = false;
      if (!this.disposed && this.enabled && !this.pausedForAuth) {
        const delay = generation === this.generation ? POLL_INTERVAL_MS : 0;
        const nextGeneration = this.generation;
        this.timer = setTimeout(() => void this.poll(nextGeneration), delay);
        this.timer.unref?.();
      }
    }
  }
}

function ipcFailure(error: unknown) {
  if (isHttpError(error)) return { ok: false as const, status: error.status, message: error.message, ...(error.code ? { code: error.code } : {}) };
  return { ok: false as const, status: 0, message: error instanceof Error ? error.message : String(error) };
}

/** Keeps the studio credential in the main process and exposes only screen metadata and one-click actions. */
export function registerScreenApproval(kiosk: Kiosk, sendAll: (channel: string, value: unknown) => void): { dispose(): void } {
  const poller = new PendingScreenPoller(kiosk.supervisor, () => kiosk.api.getPendingScreens(), (pending) => sendAll("screen-approval:pending", pending));
  ipcMain.handle("screen-approval:get", () => ({ ok: true, value: poller.snapshot() }));
  ipcMain.handle("screen-approval:approve", async (_event, id: unknown) => {
    if (!isScreenId(id)) return { ok: false, status: 0, message: "Invalid screen id." };
    try {
      await kiosk.api.approveScreen(id);
      return { ok: true, value: null };
    } catch (error) {
      if (error instanceof DeviceRevokedError) poller.pauseForUnauthorized();
      return ipcFailure(error);
    }
  });
  ipcMain.handle("screen-approval:reject", async (_event, id: unknown) => {
    if (!isScreenId(id)) return { ok: false, status: 0, message: "Invalid screen id." };
    try {
      await kiosk.api.rejectScreen(id);
      return { ok: true, value: null };
    } catch (error) {
      if (error instanceof DeviceRevokedError) poller.pauseForUnauthorized();
      return ipcFailure(error);
    }
  });
  return { dispose: () => poller.dispose() };
}
