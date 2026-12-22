/**
 * LAN auto-discovery (`_sada._tcp`) payload parsing and validation.
 * Pure functions only: mDNS socket browsing lives in `src/main/discovery-browse.ts`.
 */

import { isLanHost } from "../net/ip";

export const DISCOVERY_TIMEOUT_MS = 10_000;

export interface DiscoveredStudio {
  /** Normalized `http://` or `https://` origin of the Sada back office. */
  baseUrl: string;
  /** Mosque slug (`[a-z0-9-]+`), passed as `?hint=<slug>` to `/ecran`. */
  slug: string;
  /** Human-readable mosque name displayed in the proposal UI. */
  mosque: string;
}

export interface DiscoverySnapshot {
  searching: boolean;
  studios: DiscoveredStudio[];
}

const SLUG_RE = /^[a-z0-9-]+$/;
const MAX_SLUG_LENGTH = 64;
const MAX_BASE_URL_LENGTH = 512;
const MAX_MOSQUE_NAME_CHARS = 80;

export function isValidMosqueSlug(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= MAX_SLUG_LENGTH && SLUG_RE.test(value);
}

/**
 * Validates an explicit `https://` base origin, or an `http://` one of the local network (no credentials, path, query or fragment;
 * a trailing `/` on the root is accepted and stripped to `url.origin`).
 */
export function normalizeHttpBaseUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_BASE_URL_LENGTH || !/^https?:\/\//i.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLanHost(url.hostname))) return null;
  if (url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  return url.origin;
}

const decoder = new TextDecoder("utf-8", { fatal: false });

function readTxtString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return decoder.decode(value);
  return undefined;
}

function cleanMosqueName(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) cleaned += ch;
  }
  const trimmed = cleaned.trim().slice(0, MAX_MOSQUE_NAME_CHARS);
  return trimmed || fallback;
}

/**
 * Parses and validates a DNS-SD TXT dictionary from a `_sada._tcp` record:
 * `v=1`, `base=<http(s) origin>`, `slug=<[a-z0-9-]+>`, `mosque=<UTF-8 name>`.
 */
export function parseDiscoveryTxt(txt: unknown): DiscoveredStudio | null {
  if (!txt || typeof txt !== "object" || Array.isArray(txt)) return null;
  const rec = txt as Record<string, unknown>;
  const version = readTxtString(rec.v)?.trim();
  if (version !== undefined && version !== "" && version !== "1") return null;
  const baseUrl = normalizeHttpBaseUrl(readTxtString(rec.base));
  if (!baseUrl) return null;
  const slug = readTxtString(rec.slug)?.trim();
  if (!isValidMosqueSlug(slug)) return null;
  const mosque = cleanMosqueName(readTxtString(rec.mosque), slug);
  return { baseUrl, slug, mosque };
}

/** Deduplicates discovered studios by `(baseUrl, slug)`, keeping the latest mosque label. */
export function deduplicateStudios(list: readonly DiscoveredStudio[]): DiscoveredStudio[] {
  const byKey = new Map<string, DiscoveredStudio>();
  for (const item of list) {
    byKey.set(`${item.baseUrl}|${item.slug}`, item);
  }
  return [...byKey.values()];
}
