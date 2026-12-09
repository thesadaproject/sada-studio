import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  powerSaveBlocker,
  screen,
  session,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import { join } from "node:path";
import { ApiError } from "../core/errors";
import { Backoff } from "../core/kiosk/backoff";
import { getLocale, t } from "../core/messages";
import {
  decideStartupMode,
  isReceiverExitShortcut,
  pickReceiverDisplay,
  type ReceiverConfig,
} from "../core/receiver/mode";
import { isAllowedReceiverNavigation, isServerErrorStatus } from "../core/receiver/navigation";
import type { IpcResult } from "../shared/ipc";
import { StudioDiscoveryBrowser } from "./discovery-browse";
import { parseReceiverActivation } from "./ipc-guards";
import { log } from "./log";
import { listDisplays } from "./projector";
import type { ReceiverStore } from "./receiver-store";
import { startUpdater } from "./updater";

const FREEZE_TIMEOUT_MS = 15_000;
const RELOAD_BACKOFF = { baseMs: 2_000, maxMs: 30_000, jitter: 0.2 };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

/** Local dark offline page shown while `<base>/ecran` is unreachable or recovering from a crash/hang. */
export function receiverOfflineDataUrl(): string {
  const lang = escapeHtml(getLocale());
  const title = escapeHtml(t("receiver.offlineTitle"));
  const detail = escapeHtml(t("receiver.offlineDetail"));
  const html = `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<title>Sadā</title>
<style>
  html, body {
    margin: 0;
    height: 100%;
    background: #0b0d0c;
    color: #f4efe4;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    cursor: none;
    user-select: none;
    overflow: hidden;
  }
  main {
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 2rem;
    box-sizing: border-box;
  }
  .brand {
    font-family: Georgia, "Times New Roman", serif;
    font-size: 3rem;
    letter-spacing: 0.04em;
    color: #e2c27a;
    margin: 0 0 1.25rem;
  }
  .status {
    display: inline-flex;
    align-items: center;
    gap: 0.7rem;
    font-size: 1.25rem;
    font-weight: 600;
    margin: 0 0 0.5rem;
  }
  .dot {
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 999px;
    background: #e2c27a;
    animation: pulse 1.8s ease-in-out infinite;
  }
  .detail {
    margin: 0;
    font-size: 0.98rem;
    color: rgba(244, 239, 228, 0.62);
  }
  @keyframes pulse {
    0%, 100% { opacity: 0.3; }
    50% { opacity: 1; }
  }
</style>
</head>
<body>
  <main role="status">
    <p class="brand">Sadā</p>
    <p class="status"><span class="dot" aria-hidden="true"></span>${title}</p>
    <p class="detail">${detail}</p>
  </main>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export interface ReceiverRuntimeOptions {
  store: ReceiverStore;
  devUrl: string | undefined;
  iconPath: () => string;
  onSwitchToStudio: () => void;
}

export interface ReceiverRuntime {
  start(): BrowserWindow;
  openSetup(): BrowserWindow;
  applyConfig(config: ReceiverConfig): void;
  focus(): void;
  dispose(): void;
  /** Trusted local setup window (with preload), or null when the remote `/ecran` window is active. */
  setupWindow(): BrowserWindow | null;
  activeWindow(): BrowserWindow | null;
  readonly switchingWindows: boolean;
}

/** Strict permissions for receiver mode: read-only playback and wake lock only, never camera or microphone capture. */
export function lockDownReceiverSession(devUrl: string | undefined): void {
  const ses = session.defaultSession;
  const allowed = (permission: string) => permission === "screen-wake-lock" || permission === "fullscreen";
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed(permission));
  if (!devUrl) {
    ses.webRequest.onHeadersReceived((details, cb) =>
      cb(
        details.url.startsWith("file://")
          ? {
              responseHeaders: {
                ...details.responseHeaders,
                "Content-Security-Policy": [
                  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; connect-src 'self'",
                ],
              },
            }
          : {},
      ),
    );
  }
}

export function createReceiverRuntime(opts: ReceiverRuntimeOptions): ReceiverRuntime {
  let screenWin: BrowserWindow | null = null;
  let setupWin: BrowserWindow | null = null;
  let displayBlocker: number | null = null;
  let updaterStarted = false;
  let switching = false;
  let confirmOpen = false;
  let displayCleanup: (() => void) | null = null;

  const ensureBlockerAndMenu = () => {
    Menu.setApplicationMenu(null);
    if (displayBlocker === null) {
      displayBlocker = powerSaveBlocker.start("prevent-display-sleep");
    }
    if (!updaterStarted) {
      updaterStarted = true;
      startUpdater(() => ({ sessionActive: false, wantLive: false, nextSlotAt: null, slotRunning: false }), log);
    }
  };

  const closeWindows = () => {
    displayCleanup?.();
    displayCleanup = null;
    const prevScreen = screenWin;
    const prevSetup = setupWin;
    screenWin = null;
    setupWin = null;
    if (prevScreen && !prevScreen.isDestroyed()) prevScreen.close();
    if (prevSetup && !prevSetup.isDestroyed()) prevSetup.close();
  };

  const attachExitGesture = (w: BrowserWindow, allowConfigure: boolean) => {
    w.webContents.on("before-input-event", (event, input) => {
      if (app.isPackaged) {
        const key = input.key.toLowerCase();
        const devToolsKey =
          key === "f12" ||
          ((input.control || input.meta) && input.shift && (key === "i" || key === "j" || key === "c")) ||
          (process.platform === "darwin" && input.meta && input.alt && key === "i");
        if (devToolsKey) {
          event.preventDefault();
          return;
        }
      }
      if (!isReceiverExitShortcut(input, process.platform)) return;
      event.preventDefault();
      if (confirmOpen || w.isDestroyed()) return;
      confirmOpen = true;
      const buttons = allowConfigure
        ? [t("receiver.stay"), t("receiver.configure"), t("receiver.switchStudio")]
        : [t("receiver.stay"), t("receiver.switchStudio")];
      void dialog
        .showMessageBox(w, {
          type: "question",
          title: t("receiver.leaveTitle"),
          message: t("receiver.leaveMessage"),
          detail: t("receiver.leaveDetail"),
          buttons,
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        })
        .then(({ response }) => {
          confirmOpen = false;
          if (w.isDestroyed()) return;
          if (allowConfigure && response === 1) {
            openSetup();
          } else if ((allowConfigure && response === 2) || (!allowConfigure && response === 1)) {
            opts.store.save({ ...opts.store.load(), mode: "studio" });
            opts.onSwitchToStudio();
          }
        })
        .catch(() => {
          confirmOpen = false;
        });
    });
  };

  const openSetup = (): BrowserWindow => {
    ensureBlockerAndMenu();
    switching = true;
    closeWindows();
    const w = new BrowserWindow({
      width: 720,
      height: 680,
      minWidth: 560,
      minHeight: 540,
      show: false,
      title: "Sadā",
      icon: opts.iconPath(),
      backgroundColor: "#f7f3ea",
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, "../preload/index.js"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        devTools: !app.isPackaged,
      },
    });
    w.removeMenu();
    setupWin = w;
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (details) => {
      if (!opts.devUrl || !details.url.startsWith(opts.devUrl)) details.preventDefault();
    });
    attachExitGesture(w, false);
    w.on("closed", () => {
      if (setupWin === w) setupWin = null;
    });
    w.once("ready-to-show", () => {
      w.show();
      w.focus();
    });
    if (opts.devUrl) void w.loadURL(`${opts.devUrl}#receiver-setup`);
    else void w.loadFile(join(__dirname, "../renderer/index.html"), { hash: "receiver-setup" });
    switching = false;
    return w;
  };

  const resolveDisplay = (wantedId: number | null) => {
    const all = screen.getAllDisplays();
    const primaryId = screen.getPrimaryDisplay().id;
    const tagged = all.map((d) => ({ id: d.id, external: d.id !== primaryId, display: d }));
    return pickReceiverDisplay(tagged, wantedId)?.display ?? screen.getPrimaryDisplay();
  };

  const openScreen = (targetUrl: string, origin: string, displayId: number | null): BrowserWindow => {
    ensureBlockerAndMenu();
    switching = true;
    closeWindows();
    const chosen = resolveDisplay(displayId);
    const w = new BrowserWindow({
      x: chosen.bounds.x,
      y: chosen.bounds.y,
      width: chosen.bounds.width,
      height: chosen.bounds.height,
      frame: false,
      fullscreen: true,
      show: false,
      title: "Sadā",
      icon: opts.iconPath(),
      backgroundColor: "#000000",
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        devTools: !app.isPackaged,
      },
    });
    w.removeMenu();
    screenWin = w;

    const realignDisplay = () => {
      if (w.isDestroyed()) return;
      const d = resolveDisplay(displayId);
      w.setBounds(d.bounds);
      w.setFullScreen(true);
    };
    screen.on("display-added", realignDisplay);
    screen.on("display-removed", realignDisplay);
    screen.on("display-metrics-changed", realignDisplay);
    displayCleanup = () => {
      screen.off("display-added", realignDisplay);
      screen.off("display-removed", realignDisplay);
      screen.off("display-metrics-changed", realignDisplay);
    };

    const backoff = new Backoff(RELOAD_BACKOFF);
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let freezeTimer: ReturnType<typeof setTimeout> | undefined;
    let lastHttpStatus = 0;

    const loadTarget = () => {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      lastHttpStatus = 0;
      if (!w.isDestroyed()) void w.loadURL(targetUrl);
    };

    const scheduleReload = (why: string) => {
      if (w.isDestroyed()) return;
      clearTimeout(freezeTimer);
      freezeTimer = undefined;
      clearTimeout(retryTimer);
      const wait = backoff.next();
      log(`Receiver reload (${why}) in ${wait} ms (attempt ${backoff.attempts}).`);
      void w.loadURL(receiverOfflineDataUrl());
      retryTimer = setTimeout(loadTarget, wait);
    };

    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (details) => {
      if (!isAllowedReceiverNavigation(details.url, origin, { isMainFrame: true })) {
        details.preventDefault();
      }
    });
    w.webContents.on("will-frame-navigate", (details) => {
      if (!isAllowedReceiverNavigation(details.url, origin, { isMainFrame: details.isMainFrame })) {
        details.preventDefault();
      }
    });
    w.webContents.on("will-redirect", (details) => {
      if (!isAllowedReceiverNavigation(details.url, origin, { isMainFrame: details.isMainFrame })) {
        details.preventDefault();
        if (details.isMainFrame) scheduleReload("blocked external redirect");
      }
    });
    w.webContents.on("did-navigate", (_e, url, httpResponseCode) => {
      if (url.startsWith("data:")) return;
      lastHttpStatus = httpResponseCode;
      if (isServerErrorStatus(httpResponseCode)) {
        scheduleReload(`HTTP ${httpResponseCode}`);
      }
    });
    w.webContents.on("did-finish-load", () => {
      if (w.isDestroyed()) return;
      const current = w.webContents.getURL();
      if (isAllowedReceiverNavigation(current, origin, { isMainFrame: true }) && !isServerErrorStatus(lastHttpStatus)) {
        backoff.reset();
      }
    });
    w.webContents.on("did-fail-load", (_e, code, desc, validatedUrl, isMainFrame) => {
      if (!isMainFrame || code === -3 || validatedUrl.startsWith("data:")) return;
      scheduleReload(`load failed (${code}: ${desc})`);
    });
    w.webContents.on("render-process-gone", (_e, details) => {
      scheduleReload(`render-process-gone: ${details.reason}`);
    });
    w.on("unresponsive", () => {
      clearTimeout(freezeTimer);
      freezeTimer = setTimeout(() => {
        if (w.isDestroyed()) return;
        log("Receiver renderer unresponsive: forcing recovery.");
        try {
          w.webContents.forcefullyCrashRenderer();
        } catch {
          scheduleReload("unresponsive");
        }
      }, FREEZE_TIMEOUT_MS);
    });
    w.on("responsive", () => {
      clearTimeout(freezeTimer);
      freezeTimer = undefined;
    });

    attachExitGesture(w, true);

    w.on("closed", () => {
      clearTimeout(retryTimer);
      clearTimeout(freezeTimer);
      displayCleanup?.();
      displayCleanup = null;
      if (screenWin === w) screenWin = null;
    });
    w.once("ready-to-show", () => {
      if (w.isDestroyed()) return;
      w.setFullScreen(true);
      w.show();
      w.focus();
    });

    loadTarget();
    switching = false;
    return w;
  };

  const start = (): BrowserWindow => {
    lockDownReceiverSession(opts.devUrl);
    const plan = decideStartupMode(opts.store.load());
    if (plan.receiverTarget?.kind === "screen") {
      return openScreen(plan.receiverTarget.url, plan.receiverTarget.origin, plan.receiverTarget.displayId);
    }
    return openSetup();
  };

  const applyConfig = (config: ReceiverConfig) => {
    const plan = decideStartupMode(config);
    if (plan.receiverTarget?.kind === "screen") {
      openScreen(plan.receiverTarget.url, plan.receiverTarget.origin, plan.receiverTarget.displayId);
    } else {
      openSetup();
    }
  };

  const focus = () => {
    const active = screenWin ?? setupWin;
    if (!active || active.isDestroyed()) {
      start();
      return;
    }
    if (active.isMinimized()) active.restore();
    active.show();
    active.focus();
  };

  const dispose = () => {
    switching = true;
    closeWindows();
    switching = false;
    if (displayBlocker !== null && powerSaveBlocker.isStarted(displayBlocker)) {
      powerSaveBlocker.stop(displayBlocker);
    }
    displayBlocker = null;
  };

  return {
    start,
    openSetup,
    applyConfig,
    focus,
    dispose,
    setupWindow: () => (setupWin && !setupWin.isDestroyed() ? setupWin : null),
    activeWindow: () => {
      if (screenWin && !screenWin.isDestroyed()) return screenWin;
      if (setupWin && !setupWin.isDestroyed()) return setupWin;
      return null;
    },
    get switchingWindows() {
      return switching;
    },
  };
}

export interface RegisterReceiverIpcOptions {
  store: ReceiverStore;
  getTrustedWindow: () => BrowserWindow | null;
  isStudioLive: () => boolean;
  onActivateReceiver: (config: ReceiverConfig) => void;
  onSwitchToStudio: (config: ReceiverConfig) => void;
}

/**
 * Receiver mode IPC channels: configuration, display list, and `_sada._tcp` LAN discovery.
 * Restricted strictly to the trusted local UI window (Studio window or `#receiver-setup` window).
 */
export function registerReceiverIpc(opts: RegisterReceiverIpcOptions): { dispose(): void } {
  const discovery = new StudioDiscoveryBrowser();

  const mainContents = () => {
    const w = opts.getTrustedWindow();
    return w && !w.isDestroyed() ? w.webContents : null;
  };
  const fromMain = (e: IpcMainInvokeEvent | IpcMainEvent) => mainContents() !== null && e.sender === mainContents();

  const handle = <T>(channel: string, fn: (...args: unknown[]) => Promise<T> | T) =>
    ipcMain.handle(channel, async (e, ...args): Promise<IpcResult<T>> => {
      try {
        if (!fromMain(e)) throw new ApiError(0, t("ipc.invalidSource"));
        return { ok: true, value: await fn(...args) };
      } catch (err) {
        if (err instanceof ApiError) {
          return { ok: false, status: err.status, message: err.message, ...(err.code ? { code: err.code } : {}) };
        }
        return { ok: false, status: 0, message: err instanceof Error ? err.message : String(err) };
      }
    });

  ipcMain.handle("receiver:get", (e): ReceiverConfig => {
    if (!fromMain(e)) throw new ApiError(0, t("ipc.invalidSource"));
    return opts.store.load();
  });

  ipcMain.handle("receiver:displays", (e) => {
    if (!fromMain(e)) throw new ApiError(0, t("ipc.invalidSource"));
    return listDisplays();
  });

  handle("receiver:activate", (raw) => {
    if (opts.isStudioLive()) throw new ApiError(409, t("receiver.liveLocked"));
    const parsed = parseReceiverActivation(raw);
    discovery.stop();
    const saved = opts.store.save({
      mode: "receiver",
      baseUrl: parsed.baseUrl,
      hint: parsed.hint,
      displayId: parsed.displayId,
    });
    setImmediate(() => opts.onActivateReceiver(saved));
    return saved;
  });

  handle("receiver:switch-to-studio", () => {
    discovery.stop();
    const saved = opts.store.save({ ...opts.store.load(), mode: "studio" });
    setImmediate(() => opts.onSwitchToStudio(saved));
    return saved;
  });

  handle("receiver:discover-start", () =>
    discovery.start({
      onChange: (snap) => {
        const wc = mainContents();
        if (wc) wc.send("receiver:discovery", snap);
      },
    }),
  );

  handle("receiver:discover-stop", () => {
    discovery.stop();
    return null;
  });

  return {
    dispose: () => discovery.stop(),
  };
}
