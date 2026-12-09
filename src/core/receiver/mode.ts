import { isValidMosqueSlug, normalizeHttpBaseUrl } from "./discovery";

/**
 * Application operating mode:
 * - `studio` (default): current broadcasting & control-room companion.
 * - `receiver`: unattended full-screen TV receiver loading `<base>/ecran`.
 */
export type AppMode = "studio" | "receiver";

export const APP_MODES: readonly AppMode[] = ["studio", "receiver"];

export const isAppMode = (value: unknown): value is AppMode => value === "studio" || value === "receiver";

export interface ReceiverConfig {
  mode: AppMode;
  /** Normalized `http(s)` server origin, or `""` before the receiver is configured. */
  baseUrl: string;
  /** Optional mosque slug hint from LAN discovery (`[a-z0-9-]+`), or `null`. */
  hint: string | null;
  /** Chosen display id for the full-screen receiver window, or `null` for automatic selection. */
  displayId: number | null;
}

export const DEFAULT_RECEIVER_CONFIG: ReceiverConfig = {
  mode: "studio",
  baseUrl: "",
  hint: null,
  displayId: null,
};

/** Normalizes persisted receiver configuration from disk; unknown or unreadable data defaults safely to `studio`. */
export function normalizeReceiverConfig(raw: unknown): ReceiverConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_RECEIVER_CONFIG };
  const r = raw as Record<string, unknown>;
  const mode: AppMode = r.mode === "receiver" ? "receiver" : "studio";
  const baseUrl = normalizeHttpBaseUrl(r.baseUrl) ?? "";
  const hint = isValidMosqueSlug(r.hint) ? r.hint : null;
  const displayId = typeof r.displayId === "number" && Number.isInteger(r.displayId) ? r.displayId : null;
  return { mode, baseUrl, hint, displayId };
}

/** Builds `<base>/ecran` (or `<base>/ecran?hint=<slug>` when a valid mosque slug hint is present). */
export function receiverScreenUrl(baseUrl: string, hint?: string | null): string {
  const origin = normalizeHttpBaseUrl(baseUrl);
  if (!origin) throw new Error("Invalid receiver base URL");
  return isValidMosqueSlug(hint) ? `${origin}/ecran?hint=${hint}` : `${origin}/ecran`;
}

export type ReceiverTarget =
  | { kind: "setup"; displayId: number | null }
  | { kind: "screen"; url: string; origin: string; displayId: number | null };

export interface StartupDecision {
  mode: AppMode;
  config: ReceiverConfig;
  /** True only in receiver mode: append `--autoplay-policy=no-user-gesture-required` before `app.whenReady()`. */
  autoplayWithoutGesture: boolean;
  /** True only in studio mode: capture, WHIP, heartbeat and local control server stay off in receiver mode. */
  startStudioPipeline: boolean;
  /** What receiver mode opens on launch (`null` in studio mode). */
  receiverTarget: ReceiverTarget | null;
}

/** Pure startup decision read early from the persisted mode store before Electron's `ready` event. */
export function decideStartupMode(rawStore: unknown): StartupDecision {
  const config = normalizeReceiverConfig(rawStore);
  if (config.mode !== "receiver") {
    return {
      mode: "studio",
      config,
      autoplayWithoutGesture: false,
      startStudioPipeline: true,
      receiverTarget: null,
    };
  }
  const receiverTarget: ReceiverTarget = config.baseUrl
    ? {
        kind: "screen",
        url: receiverScreenUrl(config.baseUrl, config.hint),
        origin: config.baseUrl,
        displayId: config.displayId,
      }
    : {
        kind: "setup",
        displayId: config.displayId,
      };
  return {
    mode: "receiver",
    config,
    autoplayWithoutGesture: true,
    startStudioPipeline: false,
    receiverTarget,
  };
}

/** Picks the requested display when connected, else the first external display, else the primary/first display. */
export function pickReceiverDisplay<T extends { id: number; external: boolean }>(
  displays: readonly T[],
  wantedId: number | null,
): T | null {
  if (displays.length === 0) return null;
  if (wantedId !== null) {
    const wanted = displays.find((d) => d.id === wantedId);
    if (wanted) return wanted;
  }
  return displays.find((d) => d.external) ?? displays[0] ?? null;
}

export interface KeyInputLike {
  type?: string;
  key: string;
  control: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

/**
 * Deliberate gesture to leave unattended receiver mode: `Ctrl+Shift+R`
 * (and `Cmd+Shift+R` on macOS), followed by a confirmation dialog.
 */
export function isReceiverExitShortcut(input: KeyInputLike, platform: string): boolean {
  if (input.type !== undefined && input.type !== "keyDown") return false;
  if (!input.shift || input.alt) return false;
  if (typeof input.key !== "string" || input.key.toLowerCase() !== "r") return false;
  const primary = platform === "darwin" ? input.control !== input.meta && (input.control || input.meta) : input.control && !input.meta;
  return primary;
}
