import { app, BrowserWindow, dialog, Menu, nativeImage, session, shell, Tray } from "electron";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { backoffDelay } from "../core/kiosk/backoff";
import { quitSystemLabel, t } from "../core/messages";
import { decideStartupMode, type AppMode } from "../core/receiver/mode";
import { registerControl } from "./control";
import { registerLocale } from "./locale";
import { registerProjector } from "./projector";
import { createReceiverRuntime, registerReceiverIpc, type ReceiverRuntime } from "./receiver";
import { ReceiverStore } from "./receiver-store";
import { registerSources } from "./sources";
import { registerRecitation } from "./recitation";
import { registerFace } from "./face";
import { registerLiveEvents } from "./live-events";
import { registerCaptions } from "./captions";
import { registerIpc, type Kiosk } from "./ipc";
import { killFfmpeg, stopFfmpeg } from "./ffmpeg-io";
import { log } from "./log";
import { createQuitSequence } from "./quit";
import { startDiscoveryAdvertiser, type DiscoveryAdvertiser } from "./discovery-advertise";
import { registerScreenApproval } from "./screen-approval";

// Identity first: the name shown in the Dock, the menu bar, the task bar and the About box must be ours, also in development.
// In development, keep the data directory the name used to give (the installed app has its own), so that tests never share
// the paired-device vault with a real installation.
const APP_NAME = "Sada Studio";
const devUserData = app.isPackaged ? null : app.getPath("userData");
app.setName(APP_NAME);
if (devUserData) app.setPath("userData", devUserData);
// Must match `appId` in electron-builder.yml: Windows groups notifications and pinned shortcuts by it.
if (process.platform === "win32") app.setAppUserModelId("com.sada.sadakhutbah");
app.setAboutPanelOptions({
  applicationName: APP_NAME,
  applicationVersion: app.getVersion(),
  copyright: `Copyright © ${new Date().getFullYear()} Sada`,
  credits:
    "Recitation tracking: Tilawa (@tilawa/core, MIT) by yazinsai; acoustic model weights CC BY 4.0 (trained on Tarteel tlog and public Quran datasets); Quran text from Tanzil (tanzil.net); Amiri Quran font (SIL OFL 1.1); French translation by Muhammad Hamidullah, served by Sada; inference by ONNX Runtime (MIT). Face detection: YuNet (MIT). Khutba captions: Arabic speech by NVIDIA FastConformer (CC BY 4.0), Whisper by OpenAI (MIT), translation by Tencent Hy-MT2 (Apache 2.0), run by sherpa-onnx (Apache 2.0) and llama.cpp (MIT).",
  website: "https://sadakhutbah.org",
  iconPath: app.isPackaged ? join(process.resourcesPath, "icon.png") : join(app.getAppPath(), "build/icon.png"),
});

// A device runs a single instance: a second launch brings the first window back.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// Read persisted operating mode early, before `ready`: autoplay without gesture is enabled ONLY in receiver mode.
const receiverStore = new ReceiverStore(app.getPath("userData"));
const startup = decideStartupMode(receiverStore.load());
if (startup.autoplayWithoutGesture) {
  app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
}

// A live must never slow down because the window is hidden or covered.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
// A TV of the mosque's network connects to this computer: Chromium must give it our addresses, not random `.local` names
// that many Android boxes cannot resolve.
app.commandLine.appendSwitch("disable-features", ["WebRtcHideLocalIpsWithMdns", app.commandLine.getSwitchValue("disable-features")].filter(Boolean).join(","));
// Testing without hardware (CI, WSL): simulated camera and microphone, no permission prompt.
if (startup.startStudioPipeline && process.env.SADA_STUDIO_FAKE_MEDIA === "1") {
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
}

const devUrl = process.env.ELECTRON_RENDERER_URL;
/** Testing only (application not installed): prefilled instance and UI script before capture. */
const dev = !app.isPackaged;

let currentMode: AppMode = startup.mode;
let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let kiosk: Kiosk | null = null;
let sources: { dispose(): void } | null = null;
let recitation: { dispose(): void } | null = null;
let face: { dispose(): void } | null = null;
let liveEvents: { dispose(): void } | null = null;
let captions: { dispose(): void } | null = null;
let control: { dispose(): void } | null = null;
let closeProjector: (() => void) | null = null;
let receiver: ReceiverRuntime | null = null;
let receiverIpc: { dispose(): void } | null = null;
let studioRegistered = false;
let screenApproval: { dispose(): void } | null = null;
let discoveryAdvertiser: DiscoveryAdvertiser | null = null;
let quitting = false;

const iconPath = () => (app.isPackaged ? join(process.resourcesPath, "icon.png") : join(app.getAppPath(), "build/icon.png"));

/** Testing only (application not installed): window size for full-resolution screenshots, e.g. SADA_STUDIO_WINDOW=1920x1400. */
function testWindowSize(): { width: number; height: number } {
  const m = dev ? /^(\d{3,4})x(\d{3,4})$/.exec(process.env.SADA_STUDIO_WINDOW ?? "") : null;
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 1180, height: 800 };
}

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    ...testWindowSize(),
    minWidth: 980,
    minHeight: 680,
    show: false,
    title: "Sada Studio",
    icon: iconPath(),
    backgroundColor: "#f7f3ea",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  w.once("ready-to-show", () => w.show());
  // Closing the window does not quit: the application keeps running in the notification area.
  w.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    w.hide();
  });
  // No link opens inside the application: the system browser handles it.
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  w.webContents.on("will-navigate", (e, url) => {
    if (!devUrl || !url.startsWith(devUrl)) e.preventDefault();
  });
  watchRenderer(w);
  load(w);
  return w;
}

function load(w: BrowserWindow) {
  if (devUrl) void w.loadURL(devUrl);
  else void w.loadFile(join(__dirname, "../renderer/index.html"));
}

/** The renderer crashes or freezes: reload the page. The order comes from the server, so recovery is automatic. */
function watchRenderer(w: BrowserWindow) {
  const crashes: number[] = [];
  let freeze: ReturnType<typeof setTimeout> | undefined;
  const reload = (why: string) => {
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && now - crashes[0] > 10 * 60_000) crashes.shift();
    // Repeated crashes: space out the reloads (1 s, 2 s, 4 s… up to 30 s) instead of looping.
    const wait = backoffDelay(crashes.length, { baseMs: 1_000, maxMs: 30_000 });
    log(`Renderer reloaded (${why}) in ${wait} ms, ${crashes.length} incident(s) in 10 min.`);
    setTimeout(() => {
      if (!w.isDestroyed()) load(w);
    }, wait);
  };
  w.webContents.on("render-process-gone", (_e, d) => reload(`render-process-gone: ${d.reason}`));
  w.webContents.on("did-fail-load", (_e, code, desc, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) reload(`load failed: ${desc}`);
  });
  w.on("unresponsive", () => {
    freeze = setTimeout(() => reload("UI frozen"), 30_000);
  });
  w.on("responsive", () => clearTimeout(freeze));
}

function showWindow() {
  if (currentMode === "receiver") {
    receiver?.focus();
    return;
  }
  if (!win || win.isDestroyed()) win = createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/** Quitting stops the lives: ask for confirmation, more firmly during a live. */
async function requestQuit() {
  const live = kiosk?.supervisor.view.wantLive;
  const { response } = await dialog.showMessageBox({
    type: "warning",
    title: t("quit.title", { app: APP_NAME }),
    message: live ? t("quit.live") : t("quit.idle"),
    detail: t("quit.detail", { os: quitSystemLabel(process.platform) }),
    buttons: [t("quit.stay"), t("quit.quit")],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (response === 1) app.quit();
}

/** macOS: a standard menu whose first entry carries the application name (About, Hide, Quit). */
function createAppMenu() {
  if (currentMode !== "studio" || process.platform !== "darwin") return;
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: "appMenu" },
      { role: "editMenu" },
      { role: "windowMenu" },
    ]),
  );
  // Development runs the stock Electron binary: at least show our icon in the Dock.
  if (!app.isPackaged) app.dock?.setIcon(nativeImage.createFromPath(iconPath()));
}

/** The tray menu is built from the messages of the current language: rebuilt when it changes. */
function trayMenu() {
  return Menu.buildFromTemplate([
    { label: t("tray.open"), click: showWindow },
    { type: "separator" },
    { label: t("quit.quit"), click: () => void requestQuit() },
  ]);
}

function createTray() {
  if (tray) return;
  const img = nativeImage.createFromPath(iconPath());
  tray = new Tray(img.isEmpty() ? img : img.resize({ width: 16, height: 16 }));
  tray.setToolTip("Sada Studio");
  tray.setContextMenu(trayMenu());
  tray.on("click", showWindow);
}

function lockDownPermissions() {
  const ses = session.defaultSession;
  // Camera, microphone and screen capture only, and only for the UI itself. The web source runs in its own
  // session (partition "browser-source", see browser-source.ts) which grants nothing.
  const allowed = (permission: string) => permission === "media" || permission === "display-capture";
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(allowed(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed(permission));
  if (!devUrl) {
    // The CSP is the application's own: it applies to its pages (file://), never to an external page.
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

/** Testing aid: optional UI script, window capture, then quit (SADA_STUDIO_CAPTURE=/path.png). */
function captureAndQuit(w: BrowserWindow, path: string) {
  w.webContents.once("did-finish-load", () => {
    const script = process.env.SADA_STUDIO_CAPTURE_SCRIPT;
    const delay = Number(process.env.SADA_STUDIO_CAPTURE_DELAY ?? 5000);
    const shoot = async () => {
      writeFileSync(path, (await w.webContents.capturePage()).toPNG());
      // Visible text and whatever the UI script left in `window.__out`, next to the picture (no way to read pixels in a test).
      const dom = await w.webContents.executeJavaScript("JSON.stringify({text:document.body.innerText,out:window.__out??null})").catch(() => "");
      writeFileSync(`${path}.json`, String(dom));
      quitting = true;
      app.quit();
    };
    if (script) setTimeout(() => void w.webContents.executeJavaScript(script).catch(() => undefined), Number(process.env.SADA_STUDIO_CAPTURE_SCRIPT_DELAY ?? 4000));
    setTimeout(() => void shoot(), delay + (script ? 2500 : 0));
  });
}

function startStudioRuntime() {
  currentMode = "studio";
  lockDownPermissions();
  if (!studioRegistered) {
    studioRegistered = true;
    kiosk = registerIpc(app.getVersion());
    closeProjector = registerProjector(devUrl, () => win);
    sources = registerSources(() => win);
    const listened = registerRecitation(() => win, kiosk);
    recitation = listened;
    captions = registerCaptions(() => win, kiosk, listened);
    face = registerFace(() => win, kiosk);
    liveEvents = registerLiveEvents(() => win, kiosk);
    control = registerControl(() => win, () => kiosk, app.getPath("userData"));
    screenApproval = registerScreenApproval(kiosk, (channel, payload) => {
      for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, payload);
    });
    // Only a studio announces itself on the LAN: a receiver must never be offered to other screens.
    discoveryAdvertiser = startDiscoveryAdvertiser(kiosk.supervisor, { isStudioMode: () => currentMode === "studio" });
  } else {
    kiosk?.supervisor.boot();
    discoveryAdvertiser?.refreshMode();
  }
  createAppMenu();
  createTray();
  win = createWindow();
  if (dev && process.env.SADA_STUDIO_INSTANCE && kiosk?.supervisor.view.phase === "unpaired") {
    void kiosk.supervisor.startPairing(process.env.SADA_STUDIO_INSTANCE).catch((e: Error) => log(`Pairing: ${e.message}`));
  }
  if (dev && process.env.SADA_STUDIO_CAPTURE) captureAndQuit(win, process.env.SADA_STUDIO_CAPTURE);
}

function teardownStudioRuntimeForDevSwitch() {
  kiosk?.supervisor.dispose();
  void kiosk?.capture.dispose();
  closeProjector?.();
  sources?.dispose();
  recitation?.dispose();
  face?.dispose();
  liveEvents?.dispose();
  captions?.dispose();
  control?.dispose();
  tray?.destroy();
  tray = null;
  const prevWin = win;
  win = null;
  if (prevWin && !prevWin.isDestroyed()) {
    prevWin.removeAllListeners("close");
    prevWin.close();
  }
}

/**
 * Relaunches into a fresh process so command-line flags (`--autoplay-policy`) and pipeline isolation match the saved mode.
 * Under `electron-vite dev` (`devUrl` set), switches in-process so the parent Vite dev server stays alive.
 */
function relaunchIntoMode(target: AppMode) {
  if (!devUrl) {
    app.relaunch();
    quitting = true;
    app.quit();
    return;
  }
  if (target === "receiver") {
    teardownStudioRuntimeForDevSwitch();
    currentMode = "receiver";
    discoveryAdvertiser?.refreshMode();
    receiver?.start();
  } else {
    receiver?.dispose();
    startStudioRuntime();
  }
}

app.on("second-instance", showWindow);
const holdQuit = createQuitSequence({
  steps: [
    {
      name: "capture",
      run: () => {
        void kiosk?.capture.dispose();
        return stopFfmpeg();
      },
    },
    { name: "sources", run: () => sources?.dispose() },
    { name: "recitation", run: () => recitation?.dispose() },
    { name: "face", run: () => face?.dispose() },
    { name: "live events", run: () => liveEvents?.dispose() },
    { name: "captions", run: () => captions?.dispose() },
    { name: "control", run: () => control?.dispose() },
    { name: "receiver discovery", run: () => receiverIpc?.dispose() },
    { name: "receiver", run: () => receiver?.dispose() },
    { name: "screen approval", run: () => screenApproval?.dispose() },
    { name: "network discovery", run: () => discoveryAdvertiser?.dispose() },
  ],
  quit: () => app.quit(),
  forceExit: () => app.exit(0),
  log,
});
app.on("before-quit", (event) => {
  quitting = true;
  holdQuit(event);
});
// ffmpeg must not outlive the application, even one started while it was stopping.
app.on("quit", killFfmpeg);
// Windows shutdown or sign-out: never block it.
app.on("session-end" as never, () => {
  quitting = true;
});
// Studio lives in the notification area when hidden; receiver mode quits cleanly when its window is closed.
app.on("window-all-closed", () => {
  if (currentMode === "receiver" && !receiver?.switchingWindows) {
    app.quit();
  }
});

void app.whenReady().then(() => {
  // Start with the Windows (and macOS) session; no effect on Linux and in development.
  if (app.isPackaged && (process.platform === "win32" || process.platform === "darwin")) {
    app.setLoginItemSettings({ openAtLogin: true, args: ["--autostart"] });
  }
  // First: every message produced below speaks the chosen language (saved choice, else the system's).
  registerLocale(app.getPath("userData"), () => {
    tray?.setContextMenu(trayMenu());
    createAppMenu();
  });

  receiver = createReceiverRuntime({
    store: receiverStore,
    devUrl,
    iconPath,
    onSwitchToStudio: () => relaunchIntoMode("studio"),
  });

  receiverIpc = registerReceiverIpc({
    store: receiverStore,
    getTrustedWindow: () => (currentMode === "studio" ? win : receiver?.setupWindow() ?? null),
    isStudioLive: () => {
      if (currentMode !== "studio" || !kiosk) return false;
      const v = kiosk.supervisor.view;
      return v.wantLive || ["connecting", "live", "reconnecting"].includes(v.reportedState);
    },
    onActivateReceiver: (cfg) => {
      if (currentMode === "receiver") receiver?.applyConfig(cfg);
      else relaunchIntoMode("receiver");
    },
    onSwitchToStudio: () => {
      if (currentMode !== "studio") relaunchIntoMode("studio");
    },
  });

  if (startup.startStudioPipeline) {
    startStudioRuntime();
  } else {
    currentMode = "receiver";
    const rw = receiver.start();
    if (dev && process.env.SADA_STUDIO_CAPTURE) captureAndQuit(rw, process.env.SADA_STUDIO_CAPTURE);
  }

  app.on("activate", showWindow);
});
