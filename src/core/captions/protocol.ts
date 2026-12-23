/** What the studio and the server tell each other about the captions (`POST /api/v1/studio/live/captions`). */
import type { Heard } from "./heard";

export type CaptionsState = "starting" | "downloading" | "local" | "paused" | "slow" | "off";

export interface HeardItem extends Heard {
  id: number;
  /** When it ended, on this computer's clock (ms). */
  endedAt: number;
  durationMs: number;
  levels: number[];
}
export interface TranslatedItem {
  id: number;
  text: string;
}
export interface TranslationRequest {
  id: number;
  text: string;
  /** Complete prompt of the translation model: the religious terms are the server's business. */
  prompt: string;
}

export interface CaptionsReport {
  /** Hexadecimal, one per live. */
  run: string;
  /** From 1. A report sent again (no answer) keeps its number: it counts once and gets the same sentences. */
  n: number;
  state: CaptionsState;
  heard: HeardItem[];
  translated: TranslatedItem[];
}

export type CaptionsReply =
  | { kind: "ok"; wanted: boolean; warm: boolean; translate: TranslationRequest[] }
  /** 409: nothing to do now, for this mosque or this live. */
  | { kind: "refused" }
  /** 422: this message will never be accepted. */
  | { kind: "invalid" }
  | { kind: "busy"; retryAfterS: number }
  /** 404: the server predates the captions. */
  | { kind: "unsupported" };

export function toWire(r: CaptionsReport, now: number): Record<string, unknown> {
  const round = (v: number, digits: number) => Number(v.toFixed(digits));
  return {
    run: r.run,
    n: r.n,
    state: r.state,
    heard: r.heard.map((h) => ({
      id: h.id,
      text: h.text,
      lang: h.lang,
      sure: h.sure,
      age_ms: Math.max(0, Math.round(now - h.endedAt)),
      duration_ms: Math.round(h.durationMs),
      levels: h.levels,
      words: h.words.filter(([w]) => w.length <= MAX_WORD).slice(0, MAX_WORDS).map(([w, s, e]) => [w, round(s, 2), round(e, 2)]),
      model: h.model,
      confidence: h.confidence === null ? null : round(h.confidence, 3),
    })),
    translated: r.translated.map(({ id, text }) => ({ id, text })),
  };
}

/** Lenient: an item that cannot be used is left out, never a failure. */
export function parseReply(raw: unknown): Extract<CaptionsReply, { kind: "ok" }> {
  const d = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const items = Array.isArray(d.translate) ? (d.translate as unknown[]) : [];
  const translate = items.flatMap((item): TranslationRequest[] => {
    const i = (item ?? {}) as Record<string, unknown>;
    const usable = Number.isInteger(i.id) && typeof i.prompt === "string" && i.prompt !== "";
    return usable ? [{ id: i.id as number, text: typeof i.text === "string" ? i.text : "", prompt: i.prompt as string }] : [];
  });
  return { kind: "ok", wanted: d.wanted === true, warm: d.warm === true, translate };
}

/** Most the server takes in one report. */
export const MAX_HEARD = 4;
export const MAX_TRANSLATED = 12;
const MAX_WORDS = 200;
const MAX_WORD = 60;

/** What the window shows. */
export interface CaptionsStatus {
  /** `idle`: the server asks for nothing. */
  state: CaptionsState | "idle";
  /** Download, in percent. */
  progress: number | null;
  /** The sound of the microphone is needed. */
  listening: boolean;
}
export const IDLE_CAPTIONS: CaptionsStatus = { state: "idle", progress: null, listening: false };
