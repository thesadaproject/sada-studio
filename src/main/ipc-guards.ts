import { FRAME_BYTES } from "../core/face/yunet";
import { MAX_SDP, normalizeBaseUrl } from "../core/api/sada-api";
import type { OverlayCorner, OverlayKind, TransitionMode } from "../core/api/types";
import { ApiError } from "../core/errors";
import { t } from "../core/messages";
import { isValidMosqueSlug, normalizeHttpBaseUrl } from "../core/receiver/discovery";
import { validateBrowserSourceUrl } from "../core/sources/browser-source";
import type { RecitationPosition } from "../core/recitation/types";

/** Validation of what the renderer sends over IPC: the main process holds the device secret, so it trusts nothing. */

/** Path prefixes of the resources a DELETE may target (WHIP/WHEP sessions of the device's instance). */
const RESOURCE_PREFIXES = ["/api/v1/live/", "/api/v1/studio/setup/"] as const;

/** A WHIP/WHEP resource path: under a known prefix, no traversal, no query, no origin. */
export function isResourcePath(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 512 || !v.startsWith("/") || v.startsWith("//")) return false;
  if (!/^[A-Za-z0-9._~\-/]+$/.test(v)) return false; // no `%`, `?`, `#`, `\`, `:`, whitespace
  if (v.split("/").some((seg) => seg === "." || seg === "..")) return false;
  return RESOURCE_PREFIXES.some((p) => v.startsWith(p) && v.length > p.length);
}

/** Régie commands the UI issues. */
export const REGIE_COMMANDS: readonly string[] = ["scene", "janaza", "auto"];

export interface RegieCommand {
  cmd: string;
  arg?: string;
  transition?: TransitionMode;
}

export function parseRegieCommand(cmd: unknown, arg: unknown, transition: unknown): RegieCommand | null {
  if (typeof cmd !== "string" || !REGIE_COMMANDS.includes(cmd)) return null;
  if (arg !== undefined && arg !== null && (typeof arg !== "string" || !/^[\w-]{1,64}$/.test(arg))) return null;
  if (cmd === "scene" && typeof arg !== "string") return null;
  if (transition !== undefined && transition !== null && transition !== "fade" && transition !== "cut") return null;
  return {
    cmd,
    ...(typeof arg === "string" ? { arg } : {}),
    ...(transition === "fade" || transition === "cut" ? { transition } : {}),
  };
}

export const isTransition = (m: unknown): m is TransitionMode => m === "fade" || m === "cut";

/** A scene or screen id as the server names them (`priere`, `dars_fin`, a custom scene's id). */
export function isSceneId(v: unknown): v is string {
  return typeof v === "string" && /^[\w-]{1,64}$/.test(v);
}

/** An ETag the client holds (opaque, bounded), or null. */
export function etagOf(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 && v.length <= 200 && !/[\r\n]/.test(v) ? v : null;
}

/** Largest screen page accepted for local rendering (fonts are inlined: a template is up to ~1 MB). */
export const MAX_SCREEN_HTML = 4 * 1024 * 1024;

/** A screen render request from the UI: bounded page, key and countdown; anything else is refused. */
export function parseScreenRender(v: unknown): { key: string; html: string; transparent: boolean; countdown: string | null } | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  if (typeof r.key !== "string" || r.key.length === 0 || r.key.length > 300) return null;
  if (typeof r.html !== "string" || r.html.length === 0 || r.html.length > MAX_SCREEN_HTML) return null;
  if (typeof r.transparent !== "boolean") return null;
  if (r.countdown !== null && (typeof r.countdown !== "string" || r.countdown.length > 40)) return null;
  return { key: r.key, html: r.html, transparent: r.transparent, countdown: r.countdown as string | null };
}

const CORNERS: readonly OverlayCorner[] = ["tl", "tr", "bl", "br"];
const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

/** Exact overlay payload per kind (same fields and limits as the form); anything else is dropped or refused. */
export function parseOverlay(kind: unknown, payload: unknown): { kind: OverlayKind; payload: Record<string, unknown> } | null {
  if (kind !== "qr" && kind !== "banner" && kind !== "logo" && kind !== "verse") return null;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.visible !== "boolean") return null;
  if (kind === "logo" || kind === "verse") return { kind, payload: { visible: p.visible } };
  if (kind === "banner") {
    if (!str(p.title, 120) || !str(p.subtitle, 160)) return null;
    return { kind, payload: { visible: p.visible, title: p.title, subtitle: p.subtitle } };
  }
  if (!str(p.url, 512) || !str(p.label, 60) || !CORNERS.includes(p.corner as OverlayCorner)) return null;
  return { kind, payload: { visible: p.visible, url: p.url, label: p.label, corner: p.corner } };
}

/** Web source address from the UI: a string, valid and public (throws the message the UI shows). */
export function parseBrowserSourceUrl(v: unknown): string {
  if (typeof v !== "string") throw new Error(t("ipc.invalidSource"));
  return validateBrowserSourceUrl(v);
}

/** Id of a screen or window as `desktopCapturer` gives it (`screen:0:0`, `window:1234:0`). */
export function isDesktopSourceId(v: unknown): v is string {
  return typeof v === "string" && /^(screen|window):[\w.:-]{1,60}$/.test(v);
}

/**
 * Validates a receiver activation payload from the local UI.
 * Manual entry reuses `normalizeBaseUrl` (same rules and error messages as Studio pairing);
 * entries chosen from LAN `_sada._tcp` discovery must be a full origin, under the same http rule.
 */
export function parseReceiverActivation(v: unknown): { baseUrl: string; hint: string | null; displayId: number | null } {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ApiError(0, t("ipc.invalidReceiver"));
  const r = v as Record<string, unknown>;
  if (typeof r.baseUrl !== "string") throw new ApiError(0, t("api.addressMissing"));
  let baseUrl: string;
  if (r.discovered === true) {
    const parsed = normalizeHttpBaseUrl(r.baseUrl);
    if (!parsed) throw new ApiError(0, t("api.addressInvalid"));
    baseUrl = parsed;
  } else {
    baseUrl = normalizeBaseUrl(r.baseUrl);
  }
  if (r.hint !== undefined && r.hint !== null && r.hint !== "" && !isValidMosqueSlug(r.hint)) {
    throw new ApiError(0, t("ipc.invalidReceiver"));
  }
  const hint = isValidMosqueSlug(r.hint) ? r.hint : null;
  if (r.displayId !== undefined && r.displayId !== null && (typeof r.displayId !== "number" || !Number.isInteger(r.displayId))) {
    throw new ApiError(0, t("ipc.invalidReceiver"));
  }
  const displayId = typeof r.displayId === "number" ? r.displayId : null;
  return { baseUrl, hint, displayId };
}

/** Channels of receiver mode configuration and LAN `_sada._tcp` discovery. */
export const RECEIVER_INVOKE_CHANNELS = [
  "receiver:get",
  "receiver:displays",
  "receiver:activate",
  "receiver:switch-to-studio",
  "receiver:discover-start",
  "receiver:discover-stop",
] as const;
export const RECEIVER_EVENT_CHANNELS = ["receiver:discovery"] as const;

/** Channels of the shortcuts and the local control API: the settings view, and the window answering the requests. */
export const CONTROL_INVOKE_CHANNELS = ["control:get", "control:set-shortcut", "control:set-api", "control:regenerate-token", "control:copy-token"] as const;
export const CONTROL_SEND_CHANNELS = ["control:response"] as const;
export const CONTROL_EVENT_CHANNELS = ["control:request"] as const;

/** Channels of the local sources (web source, screen share): the only ones the UI may use for them. */
export const SOURCE_INVOKE_CHANNELS = [
  "sources:browser-status",
  "sources:browser-start",
  "sources:browser-reload",
  "sources:browser-set-visible",
  "sources:browser-stop",
  "sources:screen-access",
  "sources:screen-list",
  "sources:screen-select",
  "sources:screen-open-settings",
  "sources:screen-audio-support",
  "sources:browser-audio-arm",
  "sources:scene-render",
] as const;
/** One-way UI -> main. */
export const SOURCE_SEND_CHANNELS = ["sources:browser-frame-ack"] as const;
/** Main -> UI. */
export const SOURCE_EVENT_CHANNELS = ["sources:browser-frame", "sources:browser-status-changed"] as const;

/** Largest 16 kHz mono PCM chunk accepted from the renderer (~512 ms = 8192 Float32 samples). */
export const MAX_RECITATION_CHUNK_SAMPLES = 8_192;

/** Validates a 16 kHz mono Float32 PCM audio chunk received over the recitation MessagePort. */
export function parseRecitationAudioChunk(v: unknown): Float32Array | null {
  let samples: Float32Array;
  if (v instanceof Float32Array) {
    samples = v;
  } else if (v instanceof ArrayBuffer) {
    if (v.byteLength === 0 || v.byteLength % 4 !== 0) return null;
    samples = new Float32Array(v);
  } else if (ArrayBuffer.isView(v)) {
    if (v.byteLength === 0 || v.byteLength % 4 !== 0) return null;
    const copy = v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
    samples = new Float32Array(copy);
  } else {
    return null;
  }
  if (samples.length === 0 || samples.length > MAX_RECITATION_CHUNK_SAMPLES) return null;
  return samples;
}

/** A word position sent by the renderer for the screens: `null` (hidden), or `undefined` when malformed. */
export function parseRecitationPosition(v: unknown): RecitationPosition | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object") return undefined;
  const p = v as Record<string, unknown>;
  const within = (n: unknown, max: number): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= max;
  if (!within(p.surah, 114) || !within(p.ayah, 286) || !within(p.word, 1000)) return undefined;
  return { surah: p.surah, ayah: p.ayah, word: p.word };
}

/** Channels of offline recitation tracking: narrow commands + MessagePort audio + events to the studio window. */
export const RECITATION_INVOKE_CHANNELS = ["recitation:status", "recitation:start", "recitation:stop", "recitation:prefetch", "recitation:surah"] as const;
export const RECITATION_SEND_CHANNELS = ["recitation:position", "recitation:tap-error"] as const;
export const RECITATION_PORT_CHANNELS = ["recitation:audio-port"] as const;
export const RECITATION_EVENT_CHANNELS = ["recitation:event"] as const;

/** A picture for the face detection: exactly one 640x360 RGBA frame, or null. */
export function parseFaceFrame(v: unknown): Uint8Array | null {
  return v instanceof Uint8Array && v.byteLength === FRAME_BYTES ? v : null;
}

export const FACE_INVOKE_CHANNELS = ["face:look"] as const;

/** Events of the live and answers to the screens asking for the picture directly: the studio window only. */
export const LIVE_INVOKE_CHANNELS = ["live:events", "live:events-cancel", "live:direct-answer"] as const;

/** Opaque id of a screen's direct session, as the server gave it. */
export const isDirectSession = (v: unknown): v is string => typeof v === "string" && v !== "." && v !== ".." && v.length > 0 && v.length <= 200;

/** An SDP for a screen, or null (refused); `undefined` when malformed. */
export function parseDirectAnswer(v: unknown): string | null | undefined {
  if (v === null) return null;
  return typeof v === "string" && v.startsWith("v=0") && v.length <= MAX_SDP ? v : undefined;
}

/** Captions of the khutba: the studio window tells whether a live is sent, and shows how they go. */
export const CAPTIONS_INVOKE_CHANNELS = ["captions:status", "captions:live"] as const;
export const CAPTIONS_EVENT_CHANNELS = ["captions:status-changed"] as const;
