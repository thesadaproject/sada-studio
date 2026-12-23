import { contextBridge, ipcRenderer } from "electron";
import type { CaptionsStatus } from "../core/captions/protocol";
import type { CaptureView } from "../core/capture/settings";
import type { BrowserSourceFrame, BrowserSourceStatus } from "../core/sources/types";
import type { ControlRequest, ControlResult } from "../core/control/actions";
import type { LocaleView } from "../core/locale";
import type { DiscoverySnapshot } from "../core/receiver/discovery";
import type { RecitationEvent } from "../core/recitation/types";
import type { CaptureMedia, KioskSnapshot, StudioBridge } from "../shared/ipc";

const MAX_RECITATION_SAMPLES = 8_192;
let recitationPort: MessagePort | null = null;

function ensureRecitationPort(): MessagePort {
  if (recitationPort) return recitationPort;
  const { port1, port2 } = new MessageChannel();
  ipcRenderer.postMessage("recitation:audio-port", null, [port2]);
  recitationPort = port1;
  return port1;
}

const bridge: StudioBridge = {
  locale: {
    get: () => ipcRenderer.invoke("locale:get"),
    set: (choice) => ipcRenderer.invoke("locale:set", choice),
    onChange: (cb) => {
      const listener = (_e: unknown, v: LocaleView) => cb(v);
      ipcRenderer.on("locale:changed", listener);
      return () => void ipcRenderer.removeListener("locale:changed", listener);
    },
  },
  receiver: {
    get: () => ipcRenderer.invoke("receiver:get"),
    displays: () => ipcRenderer.invoke("receiver:displays"),
    activate: (input) => ipcRenderer.invoke("receiver:activate", input),
    switchToStudio: () => ipcRenderer.invoke("receiver:switch-to-studio"),
    startDiscovery: () => ipcRenderer.invoke("receiver:discover-start"),
    stopDiscovery: () => ipcRenderer.invoke("receiver:discover-stop"),
    onDiscovery: (cb) => {
      const listener = (_e: unknown, s: DiscoverySnapshot) => cb(s);
      ipcRenderer.on("receiver:discovery", listener);
      return () => void ipcRenderer.removeListener("receiver:discovery", listener);
    },
  },
  recitation: {
    status: () => ipcRenderer.invoke("recitation:status"),
    start: () => {
      ensureRecitationPort();
      return ipcRenderer.invoke("recitation:start");
    },
    stop: () => ipcRenderer.invoke("recitation:stop"),
    prefetch: () => ipcRenderer.invoke("recitation:prefetch"),
    surah: (surah) => ipcRenderer.invoke("recitation:surah", surah),
    publishPosition: (position) => ipcRenderer.send("recitation:position", position),
    reportTapError: (detail) => ipcRenderer.send("recitation:tap-error", String(detail).slice(0, 300)),
    pushAudio: (pcm) => {
      if (!recitationPort || !(pcm instanceof Float32Array) || pcm.length === 0 || pcm.length > MAX_RECITATION_SAMPLES) return;
      // Copied, never transferred: a transferred ArrayBuffer reaches the main process (`MessagePortMain`) as null.
      recitationPort.postMessage(new Float32Array(pcm));
    },
    onEvent: (cb) => {
      const listener = (_e: unknown, e: RecitationEvent) => cb(e);
      ipcRenderer.on("recitation:event", listener);
      return () => void ipcRenderer.removeListener("recitation:event", listener);
    },
  },
  live: {
    events: (rev, direct) => ipcRenderer.invoke("live:events", rev, direct),
    cancelEvents: () => ipcRenderer.invoke("live:events-cancel"),
    answerScreen: (session, sdp) => ipcRenderer.invoke("live:direct-answer", session, sdp),
  },
  face: {
    look: (rgba) => ipcRenderer.invoke("face:look", rgba),
  },
  captions: {
    status: () => ipcRenderer.invoke("captions:status"),
    live: (live, muted) => {
      if (live) ensureRecitationPort();
      return ipcRenderer.invoke("captions:live", live, muted);
    },
    onStatus: (cb) => {
      const listener = (_e: unknown, s: CaptionsStatus) => cb(s);
      ipcRenderer.on("captions:status-changed", listener);
      return () => void ipcRenderer.removeListener("captions:status-changed", listener);
    },
  },
  control: {
    get: () => ipcRenderer.invoke("control:get"),
    setShortcut: (action, accelerator) => ipcRenderer.invoke("control:set-shortcut", action, accelerator),
    setApi: (enabled, port) => ipcRenderer.invoke("control:set-api", enabled, port),
    regenerateToken: () => ipcRenderer.invoke("control:regenerate-token"),
    copyToken: () => ipcRenderer.invoke("control:copy-token"),
    onRequest: (handler) => {
      const listener = (_e: unknown, id: number, request: ControlRequest) => {
        void (async () => {
          let result: ControlResult;
          try {
            result = await handler(request);
          } catch (e) {
            result = { ok: false, code: "failed", message: e instanceof Error ? e.message : String(e) };
          }
          ipcRenderer.send("control:response", id, result);
        })();
      };
      ipcRenderer.on("control:request", listener);
      return () => void ipcRenderer.removeListener("control:request", listener);
    },
  },
  capture: {
    get: () => ipcRenderer.invoke("capture:get"),
    onChange: (cb) => {
      const listener = (_e: unknown, v: CaptureView) => cb(v);
      ipcRenderer.on("capture:changed", listener);
      return () => void ipcRenderer.removeListener("capture:changed", listener);
    },
    onMedia: (cb) => {
      const listener = (_e: unknown, m: CaptureMedia) => cb(m);
      ipcRenderer.on("capture:media", listener);
      return () => void ipcRenderer.removeListener("capture:media", listener);
    },
    setSettings: (s) => ipcRenderer.invoke("capture:set-settings", s),
    acquire: () => ipcRenderer.invoke("capture:acquire"),
    release: () => ipcRenderer.invoke("capture:release"),
    devices: () => ipcRenderer.invoke("capture:devices"),
    setDelay: (ms) => ipcRenderer.invoke("capture:set-delay", ms),
    calibrate: () => ipcRenderer.invoke("capture:calibrate"),
  },
  sources: {
    browser: {
      status: () => ipcRenderer.invoke("sources:browser-status"),
      onStatus: (cb) => {
        const listener = (_e: unknown, v: BrowserSourceStatus) => cb(v);
        ipcRenderer.on("sources:browser-status-changed", listener);
        return () => void ipcRenderer.removeListener("sources:browser-status-changed", listener);
      },
      onFrame: (cb) => {
        const listener = (_e: unknown, f: BrowserSourceFrame) => cb(f);
        ipcRenderer.on("sources:browser-frame", listener);
        return () => void ipcRenderer.removeListener("sources:browser-frame", listener);
      },
      ackFrame: () => ipcRenderer.send("sources:browser-frame-ack"),
      start: (url) => ipcRenderer.invoke("sources:browser-start", url),
      reload: () => ipcRenderer.invoke("sources:browser-reload"),
      setVisible: (visible) => ipcRenderer.invoke("sources:browser-set-visible", visible),
      stop: () => ipcRenderer.invoke("sources:browser-stop"),
      armAudio: () => ipcRenderer.invoke("sources:browser-audio-arm"),
    },
    screen: {
      access: () => ipcRenderer.invoke("sources:screen-access"),
      list: () => ipcRenderer.invoke("sources:screen-list"),
      select: (sourceId) => ipcRenderer.invoke("sources:screen-select", sourceId),
      openSettings: () => ipcRenderer.invoke("sources:screen-open-settings"),
      audioSupport: () => ipcRenderer.invoke("sources:screen-audio-support"),
    },
    scene: {
      render: (req) => ipcRenderer.invoke("sources:scene-render", req),
    },
  },
  media: {
    access: () => ipcRenderer.invoke("media:access"),
    openSettings: (kind) => ipcRenderer.invoke("media:open-settings", kind),
  },
  projector: {
    displays: () => ipcRenderer.invoke("projector:displays"),
    isOpen: () => ipcRenderer.invoke("projector:is-open"),
    open: (id) => ipcRenderer.invoke("projector:open", id),
    close: () => ipcRenderer.invoke("projector:close"),
    onState: (cb) => {
      const listener = (_e: unknown, v: boolean) => cb(v);
      ipcRenderer.on("projector:state", listener);
      return () => void ipcRenderer.removeListener("projector:state", listener);
    },
    signal: (m) => ipcRenderer.send("projector:signal", m),
    onSignal: (cb) => {
      const listener = (_e: unknown, m: Parameters<typeof cb>[0]) => cb(m);
      ipcRenderer.on("projector:signal", listener);
      return () => void ipcRenderer.removeListener("projector:signal", listener);
    },
  },
  kiosk: {
    get: () => ipcRenderer.invoke("kiosk:get"),
    onChange: (cb) => {
      const listener = (_e: unknown, s: KioskSnapshot) => cb(s);
      ipcRenderer.on("kiosk:changed", listener);
      return () => void ipcRenderer.removeListener("kiosk:changed", listener);
    },
    startPairing: (baseUrl) => ipcRenderer.invoke("kiosk:start-pairing", baseUrl),
    cancelPairing: () => ipcRenderer.invoke("kiosk:cancel-pairing"),
    unpair: () => ipcRenderer.invoke("kiosk:unpair"),
    startManual: (meta) => ipcRenderer.invoke("kiosk:start-manual", meta),
    stopLive: () => ipcRenderer.invoke("kiosk:stop-live"),
    dismissConflict: () => ipcRenderer.invoke("kiosk:dismiss-conflict"),
    report: (r) => ipcRenderer.send("kiosk:report", r),
    windowsFacts: () => ipcRenderer.invoke("kiosk:windows-facts"),
  },
  screenApproval: {
    get: () => ipcRenderer.invoke("screen-approval:get"),
    onPending: (cb) => {
      const listener = (_e: unknown, pending: Parameters<typeof cb>[0]) => cb(pending);
      ipcRenderer.on("screen-approval:pending", listener);
      return () => void ipcRenderer.removeListener("screen-approval:pending", listener);
    },
    approve: (id) => ipcRenderer.invoke("screen-approval:approve", id),
    reject: (id) => ipcRenderer.invoke("screen-approval:reject", id),
  },
  whipOffer: (sdp) => ipcRenderer.invoke("studio:whip-offer", sdp),
  whipPatch: (resource, fragment) => ipcRenderer.invoke("studio:whip-patch", resource, fragment),
  whipClose: (resource) => ipcRenderer.invoke("studio:whip-close", resource),
  previewWhipOffer: (sdp) => ipcRenderer.invoke("studio:preview-whip-offer", sdp),
  previewWhipPatch: (resource, fragment) => ipcRenderer.invoke("studio:preview-whip-patch", resource, fragment),
  previewWhipClose: (resource) => ipcRenderer.invoke("studio:preview-whip-close", resource),
  setup: {
    enter: () => ipcRenderer.invoke("setup:enter"),
    leave: () => ipcRenderer.invoke("setup:leave"),
    whepOffer: (sdp) => ipcRenderer.invoke("setup:whep-offer", sdp),
    whepClose: (resource) => ipcRenderer.invoke("setup:whep-close", resource),
  },
  regie: {
    get: () => ipcRenderer.invoke("regie:get"),
    status: () => ipcRenderer.invoke("regie:status"),
    command: (cmd, arg, transition) => ipcRenderer.invoke("regie:command", cmd, arg, transition),
    setTransition: (mode) => ipcRenderer.invoke("regie:set-transition", mode),
    setMute: (muted) => ipcRenderer.invoke("regie:set-mute", muted),
    setOverlay: (kind, payload) => ipcRenderer.invoke("regie:set-overlay", kind, payload),
    logo: (etag) => ipcRenderer.invoke("regie:logo", etag),
    sceneImage: (id, setup, etag) => ipcRenderer.invoke("regie:scene-image", id, setup, etag),
    screen: (id, setup, etag) => ipcRenderer.invoke("regie:screen", id, setup, etag),
  },
};

contextBridge.exposeInMainWorld("studio", bridge);
