import { normalizeHttpBaseUrl } from "./discovery";

export interface NavigationCheckOptions {
  /** Whether the navigation targets the top-level frame (`true` by default). */
  isMainFrame?: boolean;
}

/**
 * Locks receiver window navigation strictly to `baseOrigin` (same scheme, host and port, no embedded credentials).
 * Child iframes (such as the idle prayer-times iframe on `baseOrigin`) may also clear to `about:blank`.
 */
export function isAllowedReceiverNavigation(
  targetUrl: string,
  baseOrigin: string,
  options: NavigationCheckOptions = {},
): boolean {
  const origin = normalizeHttpBaseUrl(baseOrigin);
  if (!origin || typeof targetUrl !== "string") return false;
  const isMainFrame = options.isMainFrame ?? true;
  if (!isMainFrame && targetUrl === "about:blank") return true;
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  return parsed.origin === origin;
}

/** HTTP 5xx main-frame responses should never show a raw reverse-proxy error page on a TV: show offline + retry. */
export function isServerErrorStatus(statusCode: number): boolean {
  return Number.isInteger(statusCode) && statusCode >= 500 && statusCode < 600;
}
