import { isLanHost } from "../net/ip";
import { MUTE_PUSH_TIMEOUT_MS } from "../audio/mute-sync";
import { parseReply, type CaptionsReply } from "../captions/protocol";
import { ApiError, DeviceRevokedError } from "../errors";
import { t } from "../messages";
import type { MinbarReport } from "../face/minbar";
import { isSurahText, type SurahText } from "../recitation/quran-text";
import type { WhipSignaling } from "../transport/whip";
import type {
  AssetFetch,
  CurrentLive,
  DeviceCredentials,
  HealthCheck,
  HeartbeatReply,
  HeartbeatReport,
  LiveEvents,
  LiveEventsReply,
  LiveStatus,
  MuteResponse,
  PendingScreen,
  TransitionResponse,
  OverlayKind,
  OverlayUpdateResponse,
  PairingApi,
  PairingChallenge,
  PairPoll,
  RecitationPosition,
  RecitationPublishResult,
  RegieData,
  RotatedCredentials,
  ScreenDescriptor,
  ScreenFetch,
  SetupOrchestrator,
  SetupState,
  Slot,
  StreamKind,
  StreamMeta,
  StudioApi,
  SurahTextFetch,
  TransitionMode,
} from "./types";

const API = "/api/v1";
const SDP = "application/sdp";
const ICE = "application/trickle-ice-sdpfrag";

/**
 * Normalizes the typed address: no path or trailing slash; http only towards the local network. Without a scheme,
 * http is assumed for a local host and https for any other.
 */
export function normalizeBaseUrl(input: string): string {
  const raw = input.trim();
  if (!raw) throw new ApiError(0, t("api.addressMissing"));
  let url: URL;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) url = new URL(raw);
    else {
      url = new URL(`https://${raw}`);
      if (isLanHost(url.hostname)) url = new URL(`http://${raw}`);
    }
  } catch {
    throw new ApiError(0, t("api.addressInvalid"));
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLanHost(url.hostname))) {
    throw new ApiError(0, t("api.addressScheme"));
  }
  return url.origin;
}

export interface SadaApiOptions {
  fetch?: typeof fetch;
  /** Maximum duration of a call (ms). */
  timeoutMs?: number;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "A live is already running since 12:05": the time comes from the server when it provides one. */
export function conflictMessage(data: Record<string, unknown> | null): string {
  const since = typeof data?.since === "string" ? new Date(data.since) : null;
  if (since && !Number.isNaN(since.getTime())) {
    return t("api.liveActiveSince", { time: `${pad(since.getHours())}:${pad(since.getMinutes())}` });
  }
  const msg = data && (data.message ?? data.error);
  return typeof msg === "string" && msg ? msg : t("api.liveActive");
}

/** HTTP client of the device. Device identity via the `Authorization` header. Runs in Node as well as in a browser. */
export class SadaHttpApi implements StudioApi {
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;
  private device: DeviceCredentials | null = null;
  /** The setup view is open: Régie reads and commands then address the rehearsal programme, never the live. */
  private setupMode = false;
  /** Bumped by every `leave()`: an `enter()` answered after a `leave()` belongs to an older generation and is ignored. */
  private setupGeneration = 0;

  constructor(options: SadaApiOptions = {}) {
    this.doFetch = options.fetch ?? ((...a) => fetch(...a));
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  useDevice(device: DeviceCredentials | null): void {
    this.device = device;
  }

  readonly pairing: PairingApi = {
    start: async (baseUrl, machineName) => {
      const base = normalizeBaseUrl(baseUrl);
      const name = (machineName ?? "").trim().slice(0, 60);
      const d = await this.json<Record<string, unknown>>("POST", `${API}/studio/pair/start`, { base, json: name ? { name } : {} });
      const challenge: PairingChallenge = {
        deviceCode: String(d.device_code ?? ""),
        userCode: String(d.user_code ?? ""),
        expiresInS: Number(d.expires_in) || 600,
        intervalS: Math.max(2, Number(d.interval) || 5),
      };
      if (!challenge.deviceCode || !challenge.userCode) throw new ApiError(502, t("api.pairingIncomplete"));
      return challenge;
    },
    poll: async (baseUrl, deviceCode) => {
      const base = normalizeBaseUrl(baseUrl);
      const res = await this.raw("POST", `${API}/studio/pair/poll`, {
        base,
        body: JSON.stringify({ device_code: deviceCode }),
        headers: { "Content-Type": "application/json" },
      });
      if (res.status === 429) return { status: "pending" }; // too many requests: simply keep waiting
      const d = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (res.ok && d?.status === "approved" && d.device_id && d.device_secret) {
        const m = (d.mosque ?? {}) as Record<string, unknown>;
        return {
          status: "paired",
          deviceId: String(d.device_id),
          deviceSecret: String(d.device_secret),
          mosque: { name: String(m.name ?? t("api.mosqueDefault")), id: typeof m.id === "number" ? m.id : undefined, slug: typeof m.slug === "string" ? m.slug : undefined },
        } satisfies PairPoll;
      }
      if (res.ok) return { status: "pending" };
      // 404 unknown, 410 expired / already claimed: a new code is needed. 410 "revoked": the device was removed before the end.
      if (res.status === 410 && d?.status === "revoked") return { status: "denied" };
      if (res.status === 404 || res.status === 410) return { status: "expired" };
      throw new ApiError(res.status, String(d?.message ?? d?.error ?? t("api.httpError", { status: res.status })));
    },
  };

  async heartbeat(report: HeartbeatReport): Promise<HeartbeatReply> {
    const d = await this.json<Record<string, unknown>>("POST", `${API}/studio/heartbeat`, { json: toWireReport(report), device: true });
    return normalizeReply(d);
  }

  async startLive(meta: StreamMeta): Promise<void> {
    await this.json("POST", `${API}/studio/live/start`, { json: meta, device: true });
  }

  async stopLive(): Promise<void> {
    await this.json("POST", `${API}/studio/live/stop`, { json: {}, device: true });
  }

  async unpair(): Promise<void> {
    await this.json("POST", `${API}/studio/unpair`, { json: {}, device: true });
  }

  /** Receivers on this mosque's LAN waiting for one-click approval. */
  async getPendingScreens(): Promise<PendingScreen[]> {
    const d = await this.json<Record<string, unknown>>("GET", `${API}/studio/screens/pending`, { device: true });
    if (!Array.isArray(d.pending)) return [];
    return d.pending.flatMap((item): PendingScreen[] => {
      if (!item || typeof item !== "object") return [];
      const screen = item as Record<string, unknown>;
      if (screen.id === undefined || screen.id === null || typeof screen.user_code !== "string") return [];
      return [
        {
          id: String(screen.id),
          userCode: screen.user_code,
          name: typeof screen.name === "string" ? screen.name.trim() : "",
          requestedAt: typeof screen.requested_at === "string" ? screen.requested_at : "",
        },
      ];
    });
  }

  async approveScreen(id: string): Promise<void> {
    await this.json("POST", `${API}/studio/screens/${encodeURIComponent(id)}/approve`, { json: {}, device: true });
  }

  async rejectScreen(id: string): Promise<void> {
    await this.json("POST", `${API}/studio/screens/${encodeURIComponent(id)}/reject`, { json: {}, device: true });
  }

  /** Switches the Régie calls to the rehearsal programme (setup view open) or back to the live. */
  useSetupMode(on: boolean): void {
    this.setupMode = on;
  }

  /** The mark the server needs to keep a setup command off the live (and to refuse it once the lease lapsed). */
  private mark<T extends Record<string, unknown>>(body: T): T | (T & { setup: true }) {
    return this.setupMode ? { ...body, setup: true } : body;
  }

  async getRegie(): Promise<RegieData> {
    return this.json<RegieData>("GET", `${API}/studio/regie${this.setupMode ? "?setup=1" : ""}`, { device: true });
  }

  async getLiveStatus(): Promise<LiveStatus> {
    return this.json<LiveStatus>("GET", `${API}/studio/live/status${this.setupMode ? "?setup=1" : ""}`, { device: true });
  }

  async sendLiveCommand(command: string, arg?: string, transition?: TransitionMode): Promise<LiveStatus> {
    const body: Record<string, unknown> = { command };
    if (arg !== undefined) body.arg = arg;
    if (transition !== undefined) body.transition = transition;
    return this.json<LiveStatus>("POST", `${API}/studio/live/command`, { json: this.mark(body), device: true });
  }

  async setTransition(mode: TransitionMode): Promise<TransitionResponse> {
    return this.json<TransitionResponse>("POST", `${API}/live/regie/transition`, {
      json: this.mark({ mode }),
      device: true,
    });
  }

  async setMute(muted: boolean): Promise<MuteResponse> {
    return this.json<MuteResponse>("POST", `${API}/live/regie/mute`, {
      json: this.mark({ muted }),
      device: true,
      // Shorter than the default: the microphone must not wait on a server that does not answer.
      timeoutMs: MUTE_PUSH_TIMEOUT_MS,
    });
  }

  async setLiveOverlay(kind: OverlayKind, payload: Record<string, unknown>): Promise<OverlayUpdateResponse> {
    return this.json<OverlayUpdateResponse>("PATCH", `${API}/studio/live/overlays/${encodeURIComponent(kind)}`, {
      json: this.mark(payload),
      device: true,
    });
  }

  /**
   * Publishes the live Quran recitation position for Sada Écran TVs (`POST /api/v1/studio/live/recitation`).
   *
   * Wire contract (lives only here):
   * - Request: `POST /api/v1/studio/live/recitation` with device Bearer auth, JSON body
   *   `{"seq": <int, monotonic per app run>, "position": {"surah": n, "ayah": n, "word": n} | null}`.
   * - `204` -> `"ok"`.
   * - `404` -> `"unsupported"` (older server without the route; caller stops sending for this app run).
   * - Any other status / network failure -> throws `ApiError` or `DeviceRevokedError`.
   */
  async publishRecitation(seq: number, position: RecitationPosition | null): Promise<RecitationPublishResult> {
    const body = {
      seq,
      position: position ? { surah: position.surah, ayah: position.ayah, word: position.word } : null,
    };
    const res = await this.raw("POST", `${API}/studio/live/recitation`, {
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
      device: true,
      timeoutMs: 5_000,
    });
    if (res.status === 404) return "unsupported";
    await this.check(res);
    return "ok";
  }

  /**
   * What this studio sees at the minbar (`POST /api/v1/studio/live/face`): two durations, never a picture.
   * Body `{"absence_s": n | null, "settled_s": n}`; `204` -> `"ok"`, `404` -> `"unsupported"` (older server).
   */
  async publishFace(report: MinbarReport): Promise<"ok" | "unsupported"> {
    const round = (s: number) => Math.min(86_400, Math.round(s * 100) / 100);
    const res = await this.raw("POST", `${API}/studio/live/face`, {
      body: JSON.stringify({ absence_s: report.absenceS === null ? null : round(report.absenceS), settled_s: round(report.settledS) }),
      headers: { "Content-Type": "application/json" },
      device: true,
      timeoutMs: 5_000,
    });
    if (res.status === 404) return "unsupported";
    await this.check(res);
    return "ok";
  }

  /**
   * What this studio heard of the khutba and translated (`POST /api/v1/studio/live/captions`, body: `toWire`).
   * `200` answers what to do next; `404`, `409`, `422` and `429` are part of the conversation, anything else throws.
   */
  async publishCaptions(body: Record<string, unknown>): Promise<CaptionsReply> {
    const res = await this.raw("POST", `${API}/studio/live/captions`, {
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
      device: true,
      timeoutMs: 5_000,
    });
    if (res.status === 404) return { kind: "unsupported" };
    if (res.status === 409) return { kind: "refused" };
    if (res.status === 422) return { kind: "invalid" };
    if (res.status === 429) return { kind: "busy", retryAfterS: Math.min(60, Math.max(1, Number(res.headers.get("Retry-After")) || 1)) };
    return parseReply(await this.check(res));
  }

  /**
   * Long poll of the live's events: state changed, screens asking for the picture directly, screens gone.
   * Answers after `waitS` seconds at most.
   */
  async getLiveEvents(rev: number | null, direct: boolean, waitS: number, signal?: AbortSignal): Promise<LiveEventsReply> {
    const query = `rev=${rev ?? 0}&direct=${direct ? 1 : 0}&wait=${waitS}`;
    const res = await this.raw("GET", `${API}/studio/live/events?${query}`, { device: true, signal, timeoutMs: (waitS + 10) * 1000 });
    if (res.status === 404) return "unsupported";
    if (res.status === 409) return "not_publishing";
    return normalizeLiveEvents(await this.check(res));
  }

  /** The WebRTC answer for a screen, or `null` when this studio cannot serve it. */
  async answerScreen(session: string, sdp: string | null): Promise<void> {
    await this.json("POST", `${API}/studio/live/direct/${encodeURIComponent(session)}`, {
      json: sdp === null ? { refused: "full" } : { sdp },
      device: true,
      timeoutMs: 5_000,
    });
  }

  /**
   * The text of a surah for the on-air subtitle (`GET /api/v1/studio/quran/{surah}`).
   *
   * Wire contract (lives only here):
   * - `200` `{"surah", "name_ar", "name_translit", "ayahs": [{"words": [str], "fr": str|null}]}` with a strong `ETag`
   *   and `Cache-Control`; `words[n - 1]` is the word `n` of a recitation position.
   * - `If-None-Match` -> `304`: the held copy is current.
   * - `404`: the server predates the route (`"unsupported"`).
   */
  async getQuranSurah(surah: number, etag: string | null): Promise<SurahTextFetch> {
    const headers: Record<string, string> = {};
    if (etag) headers["If-None-Match"] = etag;
    const res = await this.raw("GET", `${API}/studio/quran/${encodeURIComponent(String(surah))}`, { headers, device: true, timeoutMs: 10_000 });
    const maxAgeS = Number(/(?:^|[,\s])max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1] ?? 0);
    if (res.status === 304) return { status: "unchanged", maxAgeS };
    if (res.status === 404) return { status: "unsupported" };
    const data = await this.check(res);
    const text = res.status === 200 && data ? normalizeSurah(data) : null;
    if (!text || text.surah !== surah) throw new ApiError(res.status, t("api.httpError", { status: res.status }));
    return { status: "ok", etag: res.headers.get("etag") ?? "", maxAgeS, text };
  }

  /** The mosque logo the studio draws in its logo overlay (the raw square logo; 404: none configured). */
  async getLiveLogo(etag: string | null): Promise<AssetFetch> {
    return this.png(`${API}/studio/live/logo.png`, etag);
  }

  /**
   * A scene as the engine would draw it (1280×720; transparent for a banner, opaque for a full screen): the fallback
   * when the screen has no template or the local rendering failed. `setup`: the rehearsal's (setup view open).
   */
  async getSceneImage(id: string, setup: boolean, etag: string | null): Promise<AssetFetch> {
    return this.png(`${API}/studio/live/scene/${encodeURIComponent(id)}.png${setup ? "?setup=1" : ""}`, etag);
  }

  /** A screen of the mosque's template, to be rendered by the studio (see `ScreenDescriptor`). */
  async getScreen(ecran: string, setup: boolean, etag: string | null): Promise<ScreenFetch> {
    const headers: Record<string, string> = {};
    if (etag) headers["If-None-Match"] = etag;
    const res = await this.raw("GET", `${API}/studio/live/screen/${encodeURIComponent(ecran)}${setup ? "?setup=1" : ""}`, { headers, device: true });
    if (res.status === 304) return { changed: false };
    if (res.status === 404) return { changed: true, etag: "", screen: null };
    const data = await this.check(res);
    if (res.status !== 200 || !data) throw new ApiError(res.status, t("api.httpError", { status: res.status }));
    return { changed: true, etag: res.headers.get("etag") ?? "", screen: normalizeScreen(data) };
  }

  /** A PNG revalidated by ETag: 304 → unchanged, 404 → none, anything but a PNG → error. */
  private async png(path: string, etag: string | null): Promise<AssetFetch> {
    const headers: Record<string, string> = { Accept: "image/png" };
    if (etag) headers["If-None-Match"] = etag;
    const res = await this.raw("GET", path, { headers, device: true });
    if (res.status === 304) return { changed: false };
    if (res.status === 404) return { changed: true, etag: "", png: null };
    if (!res.ok) await this.check(res);
    const type = res.headers.get("content-type") ?? "";
    if (res.status !== 200 || !type.startsWith("image/png")) throw new ApiError(res.status, t("api.httpError", { status: res.status }));
    return { changed: true, etag: res.headers.get("etag") ?? "", png: new Uint8Array(await res.arrayBuffer()) };
  }

  /**
   * Setup mode: takes or renews the lease (wakes the orchestrator when it sleeps) and says where things stand.
   * The Régie calls follow the mode only once the server accepted it.
   */
  readonly setup = {
    enter: async (): Promise<SetupState> => {
      const generation = this.setupGeneration;
      const d = await this.json<Record<string, unknown>>("POST", `${API}/studio/setup`, { json: { on: true }, device: true });
      if (generation !== this.setupGeneration) {
        // `leave()` ran while this call was in flight: never switch back to the rehearsal (any lease left server-side lapses by itself).
        throw new ApiError(0, t("setup.lapsed"), "setup_stale");
      }
      this.setupMode = true;
      return normalizeSetup(d);
    },
    leave: async (): Promise<void> => {
      this.setupGeneration++;
      this.setupMode = false; // the live is addressed again whatever the server answers
      await this.json("POST", `${API}/studio/setup`, { json: { on: false }, device: true });
    },
    /** WHEP: reads the programme of the device's mosque. 404: the programme is not published (yet). */
    whepOffer: async (sdp: string): Promise<{ answer: string; resource: string }> => {
      const res = await this.raw("POST", `${API}/studio/setup/whep`, { body: sdp, headers: { "Content-Type": SDP }, device: true });
      await this.check(res);
      const location = res.headers.get("location");
      if (res.status !== 201 || !location) throw new ApiError(res.status, t("api.whipUnexpected", { status: res.status }));
      return { answer: await res.text(), resource: this.sameOriginPath(location) };
    },
    whepClose: async (resource: string): Promise<void> => {
      await this.raw("DELETE", resource, { device: true });
    },
  };

  readonly whip: WhipSignaling = this.whipAt(`${API}/live/studio/whip`);

  /** The control room's preview: same protocol, its own endpoint (a preview token, the preview path only). */
  readonly previewWhip: WhipSignaling = this.whipAt(`${API}/live/studio/preview/whip`);

  private whipAt(endpoint: string): WhipSignaling {
    return {
    offer: async (sdp) => {
      const res = await this.raw("POST", endpoint, { body: sdp, headers: { "Content-Type": SDP }, device: true });
      await this.check(res);
      const location = res.headers.get("location");
      if (res.status !== 201 || !location) throw new ApiError(res.status, t("api.whipUnexpected", { status: res.status }));
      return { answer: await res.text(), resource: this.sameOriginPath(location) };
    },
    patchIce: async (resource, fragment) => {
      await this.raw("PATCH", resource, { body: fragment, headers: { "Content-Type": ICE }, device: true });
    },
    close: async (resource) => {
      await this.raw("DELETE", resource, { device: true });
    },
    };
  }

  /** Only a path on the same instance is followed: a foreign Location never receives the device secret. */
  private sameOriginPath(location: string): string {
    const base = this.requireDevice().baseUrl;
    const u = new URL(location, base);
    if (u.origin !== base) throw new ApiError(502, t("api.whipForeign"));
    return u.pathname;
  }

  private requireDevice(): DeviceCredentials {
    if (!this.device) throw new DeviceRevokedError(t("api.notPaired"));
    return this.device;
  }

  private async json<T>(
    method: string,
    path: string,
    o: { base?: string; json?: unknown; device?: boolean; timeoutMs?: number },
  ): Promise<T> {
    const res = await this.raw(method, path, {
      base: o.base,
      timeoutMs: o.timeoutMs,
      device: o.device,
      body: o.json === undefined ? undefined : JSON.stringify(o.json),
      headers: o.json === undefined ? {} : { "Content-Type": "application/json" },
    });
    const data = await this.check(res);
    return data as T;
  }

  /** Throws ApiError for any error status; 401/403 on a device call = device revoked. */
  private async check(res: Response): Promise<Record<string, unknown> | null> {
    const isJson = (res.headers.get("content-type") ?? "").includes("json");
    const data = isJson ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
    if (res.ok) return data;
    if (res.status === 409 && data?.code === "setup_off") throw new ApiError(409, t("setup.lapsed"), "setup_off");
    if (res.status === 409) throw new ApiError(409, conflictMessage(data));
    const message = (data && (data.message || data.error)) || t("api.httpError", { status: res.status });
    throw new ApiError(res.status, String(message));
  }

  private async raw(
    method: string,
    path: string,
    o: { base?: string; body?: BodyInit; headers?: Record<string, string>; device?: boolean; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json", ...o.headers };
    let base = o.base ?? "";
    if (o.device) {
      const d = this.requireDevice();
      base = d.baseUrl;
      headers.Authorization = `Bearer ${d.deviceSecret}`;
    }
    if (!base) throw new ApiError(0, t("api.addressMissing"));
    let res: Response;
    const timeout = AbortSignal.timeout(o.timeoutMs ?? this.timeoutMs);
    try {
      res = await this.doFetch(base + path, { method, headers, body: o.body, redirect: "manual", signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout });
    } catch {
      throw new ApiError(0, t("api.unreachable"));
    }
    if (o.device && res.status === 401) {
      // The device secret is rejected (code "invalid" or "revoked"): it is no longer paired.
      throw new DeviceRevokedError();
    }
    return res;
  }
}

function toMs(v: unknown): number | null {
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

const kind = (v: unknown): StreamKind => (v === "dars" ? "dars" : v === "conference" ? "conference" : "khutba");

/** A slot as the server describes it: `slot_id`, `type`, `title`, `starts_at`, `ends_at` (ISO UTC). */
function normalizeSlot(raw: unknown): Slot | null {
  const s = raw as Record<string, unknown> | null;
  if (!s) return null;
  const startsAt = toMs(s.starts_at);
  if (startsAt === null) return null;
  return {
    id: s.slot_id === undefined || s.slot_id === null ? undefined : String(s.slot_id),
    type: kind(s.type),
    title: String(s.title ?? ""),
    startsAt,
    endsAt: toMs(s.ends_at),
  };
}

/** Is the workstation check `id` explicitly bad or good? `undefined` when it has not run (never a false problem). */
const flag = (checks: HealthCheck[], id: string): boolean | undefined => checks.find((c) => c.id === id)?.ok;

/** Heartbeat body as the contract describes it (`docs/studio-devices.md` of the sada repository). */
export function toWireReport(r: HeartbeatReport): Record<string, unknown> {
  const checks = r.health.checks;
  const health: Record<string, boolean> = {};
  const auto = flag(checks, "windows_autologon");
  const hours = flag(checks, "windows_update_active_hours");
  const sleep = flag(checks, "sleep");
  if (auto !== undefined) health.auto_login = auto;
  if (hours !== undefined) health.update_hours = hours;
  if (sleep !== undefined) health.sleep_disabled = sleep;
  const state = r.state === "live" || r.state === "connecting" || r.state === "reconnecting" ? "live" : r.state === "error" ? "error" : "standby";
  // Before the first workstation check (none reported), camera and microphone are unknown: we do not claim them absent.
  const known = checks.length > 0 ? { camera: r.camera, microphone: r.micro } : {};
  return { state, version: r.version, ...known, bitrate_kbps: r.bitrate, health };
}

const ORCHESTRATOR_STATES: readonly SetupOrchestrator[] = ["waking", "ready", "unreachable"];

/** Lenient, like the heartbeat: an unknown orchestrator state is read as `waking`, never as a failure. */
export function normalizeSetup(d: Record<string, unknown> | null): SetupState {
  const o = d?.orchestrator;
  return {
    active: d?.active === true,
    expiresIn: Number(d?.expires_in) || 0,
    orchestrator: ORCHESTRATOR_STATES.includes(o as SetupOrchestrator) ? (o as SetupOrchestrator) : "waking",
    live: d?.live === true,
    rehearsing: d?.rehearsing === true,
    available: d?.available !== false,
    program: typeof d?.program === "boolean" ? d.program : null,
  };
}

/** Lenient: a partial response must never break the heartbeat loop. */
export function normalizeReply(d: Record<string, unknown>): HeartbeatReply {
  const c = d.current as Record<string, unknown> | null | undefined;
  const current: CurrentLive | null = c
    ? {
        type: kind(c.type),
        title: String(c.title ?? ""),
        source: c.source === "manual" ? "manual" : "schedule",
        slotId: c.slot_id === undefined || c.slot_id === null ? undefined : String(c.slot_id),
      }
    : null;
  // The current slot, the next one, then the five after: a single sorted list, no duplicates.
  const raw = [c?.source === "schedule" ? c : null, d.next, ...(Array.isArray(d.slots) ? d.slots : [])];
  const schedule: Slot[] = [];
  for (const r of raw) {
    const slot = normalizeSlot(r);
    if (slot && !schedule.some((x) => (x.id && slot.id ? x.id === slot.id : x.startsAt === slot.startsAt && x.title === slot.title))) schedule.push(slot);
  }
  schedule.sort((a, b) => a.startsAt - b.startsAt);
  const cfg = { ...(d.config as Record<string, unknown> | undefined) };
  if (cfg.heartbeat_interval === undefined) cfg.heartbeat_interval = cfg.heartbeat_interval_s;
  const cr = d.credentials as Record<string, unknown> | null | undefined;
  const credentials: RotatedCredentials | undefined =
    cr && typeof cr.device_secret === "string" && cr.device_secret ? { deviceId: String(cr.device_id ?? ""), deviceSecret: cr.device_secret } : undefined;
  const reply: HeartbeatReply = { config: cfg, schedule, command: d.command === "live" ? "live" : "idle", current };
  if (credentials) reply.credentials = credentials;
  const pv = d.preview as Record<string, unknown> | null | undefined;
  reply.preview = Boolean(pv && typeof pv === "object" && pv.on === true);
  reply.recitationScreens = cfg.recitation_screens === true;
  reply.captionsLocal = cfg.captions_local === true;
  reply.recitationTranslation = cfg.recitation_translation === "ar" ? "ar" : "ar_fr";
  return reply;
}

/** Largest SDP exchanged with a screen (same bound as the server). */
export const MAX_SDP = 64 * 1024;

/** Lenient: an unusable entry is dropped, the rest of the answer still counts. */
export function normalizeLiveEvents(d: Record<string, unknown> | null): LiveEvents {
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;
  return {
    rev: typeof d?.rev === "number" ? d.rev : null,
    changed: d?.changed === true,
    offers: list(d?.offers).flatMap((o) => {
      const { session, sdp } = (o ?? {}) as Record<string, unknown>;
      return id(session) && typeof sdp === "string" && sdp && sdp.length <= MAX_SDP ? [{ session, sdp }] : [];
    }),
    closed: list(d?.closed).filter(id),
  };
}

/** Wire surah -> application model; `null` when anything is unusable (a verse shown wrong is worse than none). */
function normalizeSurah(d: Record<string, unknown>): SurahText | null {
  if (!Array.isArray(d.ayahs)) return null;
  const text = {
    surah: d.surah,
    nameAr: d.name_ar,
    nameTranslit: d.name_translit,
    ayahs: d.ayahs.map((a: unknown) => {
      const ayah = (a ?? {}) as Record<string, unknown>;
      return { words: ayah.words, fr: typeof ayah.fr === "string" && ayah.fr.trim() ? ayah.fr.trim() : null };
    }),
  };
  return isSurahText(text) ? text : null;
}

/** Lenient reading of a screen description: anything unusable falls back to the engine's picture. */
export function normalizeScreen(d: Record<string, unknown>): ScreenDescriptor {
  const values: Record<string, string> = {};
  if (d.values && typeof d.values === "object") {
    for (const [k, v] of Object.entries(d.values as Record<string, unknown>)) {
      if (/^[A-Za-z0-9_]{1,40}$/.test(k) && (typeof v === "string" || typeof v === "number")) values[k] = String(v);
    }
  }
  const c = d.countdown as Record<string, unknown> | null | undefined;
  const countdown =
    c && typeof c.variable === "string" && /^[A-Za-z0-9_]{1,40}$/.test(c.variable) && typeof c.target === "string" ? { variable: c.variable, target: c.target } : null;
  const html = typeof d.html === "string" && d.html ? d.html : null;
  return {
    source: d.source === "gabarit" && html ? "gabarit" : "engine",
    html,
    values,
    countdown,
    transparent: d.transparent === true,
    png: typeof d.png === "string" ? d.png : "",
  };
}
