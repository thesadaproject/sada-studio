import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron";
import { ApiError } from "../core/errors";
import { t } from "../core/messages";
import type { IpcResult } from "../shared/ipc";

/** Runs an IPC call and serializes its outcome: an error never crosses the bridge as an exception. */
export async function run<T>(fn: () => Promise<T> | T): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    if (e instanceof ApiError) return { ok: false, status: e.status, message: e.message, ...(e.code ? { code: e.code } : {}) };
    return { ok: false, status: 0, message: e instanceof Error ? e.message : String(e) };
  }
}

export interface WindowIpc {
  /** The window's page, or null when it is closed. */
  contents(): WebContents | null;
  /** Does the message come from that window? Every other sender is refused. */
  isSender(e: IpcMainInvokeEvent | IpcMainEvent): boolean;
  /** `ipcMain.handle` reserved to that window, answering an `IpcResult`. */
  handle<T>(channel: string, fn: (...args: unknown[]) => Promise<T> | T): void;
}

/** IPC channels reserved to one window: the others load the same preload but have no business there. */
export function windowIpc(getWindow: () => BrowserWindow | null): WindowIpc {
  const contents = () => {
    const w = getWindow();
    return w && !w.isDestroyed() ? w.webContents : null;
  };
  const isSender = (e: IpcMainInvokeEvent | IpcMainEvent) => {
    const page = contents();
    return page !== null && e.sender === page;
  };
  return {
    contents,
    isSender,
    handle: (channel, fn) =>
      ipcMain.handle(channel, (e, ...args) =>
        run(() => {
          if (!isSender(e)) throw new ApiError(0, t("ipc.invalidSource"));
          return fn(...args);
        }),
      ),
  };
}
