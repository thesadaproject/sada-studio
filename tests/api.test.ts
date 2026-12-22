import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SadaHttpApi, normalizeReply, toWireReport } from "../src/core/api/sada-api";
import type { HeartbeatReport } from "../src/core/api/types";
import { startMockSada, type MockSada } from "./helpers";

let mock: MockSada;
beforeEach(async () => {
  mock = await startMockSada();
});
afterEach(() => mock.close());

const report: HeartbeatReport = {
  state: "idle",
  version: "1.2.3",
  camera: true,
  micro: false,
  bitrate: 2500,
  health: {
    checks: [
      { id: "camera", ok: true, detail: "One camera detected." },
      { id: "windows_autologon", ok: false, detail: "Password required." },
      { id: "windows_update_active_hours", ok: true, detail: "" },
      { id: "sleep", ok: true, detail: "" },
      { id: "network", ok: true, detail: "" },
    ],
    last_error: { code: "capture", message: "Camera not found." },
    live_start_failure: null,
  },
};

async function paired() {
  const api = new SadaHttpApi();
  const c = await api.pairing.start(mock.url, "PC-SALLE");
  mock.approve();
  const p = await api.pairing.poll(mock.url, c.deviceCode);
  if (p.status !== "paired") throw new Error("pairing expected");
  api.useDevice({ baseUrl: mock.url, deviceId: p.deviceId, deviceSecret: p.deviceSecret, mosque: p.mosque });
  return api;
}

describe("pairing", () => {
  it("suggests the machine name, waits (pending), then delivers the public id and the device secret", async () => {
    const api = new SadaHttpApi();
    const c = await api.pairing.start(mock.url, "  PC-SALLE  ");
    expect(JSON.parse(mock.requests.at(-1)!.body)).toEqual({ name: "PC-SALLE" });
    expect(c).toMatchObject({ userCode: "K7QM-4TZ2", expiresInS: 600, intervalS: 5 });
    expect(await api.pairing.poll(mock.url, c.deviceCode)).toEqual({ status: "pending" });
    mock.approve("K7QM-4TZ2");
    const p = await api.pairing.poll(mock.url, c.deviceCode);
    expect(p).toMatchObject({ status: "paired", mosque: { name: "Alpha Mosque", slug: "alpha" } });
    if (p.status !== "paired") throw new Error("pairing expected");
    expect(p.deviceId).toMatch(/^sdev_\d+$/);
    expect(p.deviceSecret).toMatch(new RegExp(`^${p.deviceId}\\.\\S+$`));
    expect(JSON.parse(mock.requests.at(-1)!.body)).toEqual({ device_code: c.deviceCode });
  });

  it("without a machine name, the body stays empty", async () => {
    await new SadaHttpApi().pairing.start(mock.url);
    expect(JSON.parse(mock.requests.at(-1)!.body)).toEqual({});
  });

  it("an expired (410), unknown (404) or already claimed (410) code requires a new code; revoked = refused", async () => {
    const short = await (await import("../scripts/mock-sada.mjs")).createMockSada({ codeTtlS: -1 });
    const api = new SadaHttpApi();
    const c = await api.pairing.start(short.url);
    expect(await api.pairing.poll(short.url, c.deviceCode)).toEqual({ status: "expired" });
    expect(await api.pairing.poll(short.url, "inconnu")).toEqual({ status: "expired" });
    await short.close();

    const c2 = await new SadaHttpApi().pairing.start(mock.url);
    mock.approve();
    const first = await new SadaHttpApi().pairing.poll(mock.url, c2.deviceCode);
    expect(first.status).toBe("paired");
    mock.revokeAll();
    expect(await new SadaHttpApi().pairing.poll(mock.url, c2.deviceCode)).toEqual({ status: "denied" });
  });

  it("the device has already spoken: the same code yields nothing more (410 claimed)", async () => {
    const api = new SadaHttpApi();
    const c = await api.pairing.start(mock.url);
    mock.approve();
    const p = await api.pairing.poll(mock.url, c.deviceCode);
    if (p.status !== "paired") throw new Error("pairing expected");
    api.useDevice({ baseUrl: mock.url, deviceId: p.deviceId, deviceSecret: p.deviceSecret, mosque: p.mosque });
    await api.heartbeat(report);
    expect(await api.pairing.poll(mock.url, c.deviceCode)).toEqual({ status: "expired" });
  });

  it("server unreachable: network error (status 0)", async () => {
    await expect(new SadaHttpApi().pairing.start("http://127.0.0.1:1")).rejects.toMatchObject({ status: 0 });
  });
});

describe("heartbeat and manual live", () => {
  it("sends the contract body (camera, microphone, bitrate_kbps, health with three keys)", () => {
    expect(toWireReport(report)).toEqual({
      state: "standby",
      version: "1.2.3",
      camera: true,
      microphone: false,
      bitrate_kbps: 2500,
      health: { auto_login: false, update_hours: true, sleep_disabled: true },
    });
    expect(toWireReport({ ...report, state: "reconnecting", health: { ...report.health, checks: [] } })).toMatchObject({ state: "live", health: {} });
    expect(toWireReport({ ...report, state: "error" }).state).toBe("error");
    // no check yet: neither camera nor microphone is claimed absent (no false alert at startup)
    const first = toWireReport({ ...report, camera: false, micro: false, health: { ...report.health, checks: [] } });
    expect(first).not.toHaveProperty("camera");
    expect(first).not.toHaveProperty("microphone");
  });

  it("reads current.slot_id, starts_at/ends_at, next and slots from the contract", async () => {
    const api = await paired();
    const t = Date.now();
    mock.schedule = [
      { slot_id: "jumua-0@1", type: "khutba", title: "Khutba", starts_at: new Date(t + 3600_000).toISOString(), ends_at: new Date(t + 7200_000).toISOString() },
      { slot_id: "dars-1@2", type: "dars", title: "Dars", starts_at: new Date(t + 9000_000).toISOString(), ends_at: new Date(t + 12000_000).toISOString() },
    ];
    mock.setLive({ type: "dars", title: "Cours", source: "manual" });
    const reply = await api.heartbeat(report);
    expect(JSON.parse(mock.requests.at(-1)!.body)).toEqual(toWireReport(report));
    expect(mock.requests.at(-1)!.headers.authorization).toMatch(/^Bearer sdev_\d+\./);
    expect(reply.command).toBe("live");
    expect(reply.current).toEqual({ type: "dars", title: "Cours", source: "manual", slotId: undefined });
    expect(reply.schedule.map((s) => s.id)).toEqual(["jumua-0@1", "dars-1@2"]);
    expect(reply.schedule[0]).toMatchObject({ type: "khutba", startsAt: Date.parse(mock.schedule[0].starts_at as string), endsAt: Date.parse(mock.schedule[0].ends_at as string) });
    expect(reply.config.heartbeat_interval).toBe(30);
  });

  it("a running slot carries its slot_id, only once in the list", async () => {
    const api = await paired();
    mock.setLive({ type: "khutba", title: "Jumua", source: "schedule" });
    const reply = await api.heartbeat(report);
    expect(reply.current).toMatchObject({ source: "schedule", type: "khutba", title: "Jumua" });
    expect(reply.current?.slotId).toMatch(/^forced@/);
    expect(reply.schedule.filter((s) => s.id === reply.current?.slotId)).toHaveLength(1);
  });

  it("revoked (401): the heartbeat throws DeviceRevokedError, like an unknown credential", async () => {
    const api = await paired();
    mock.revokeAll();
    await expect(api.heartbeat(report)).rejects.toMatchObject({ name: "DeviceRevokedError" });
    api.useDevice({ baseUrl: mock.url, deviceId: "sdev_9", deviceSecret: "sdev_9.inconnu", mosque: { name: "M" } });
    await expect(api.heartbeat(report)).rejects.toMatchObject({ name: "DeviceRevokedError" });
  });

  it("live/start, 409 with the ISO time of another source, then live/stop", async () => {
    const api = await paired();
    await api.startLive({ type: "conference", title: "Evening" });
    expect(JSON.parse(mock.requests.at(-1)!.body)).toEqual({ type: "conference", title: "Evening" });
    expect(mock.current).toMatchObject({ source: "manual", type: "conference" });
    await api.stopLive();
    expect(mock.command).toBe("standby");
    mock.otherPublisher = true;
    await expect(api.startLive({ type: "dars", title: "Other" })).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/^A live is already running since \d\d:\d\d\.$/),
    });
  });

  it("a rotation requested by the console brings a new secret", async () => {
    const api = await paired();
    mock.rotateAll();
    const reply = await api.heartbeat(report);
    expect(reply.credentials).toMatchObject({ deviceId: expect.stringMatching(/^sdev_/), deviceSecret: expect.stringMatching(/^sdev_\d+\./) });
    expect(normalizeReply({ credentials: { device_id: "sdev_1" } }).credentials).toBeUndefined();
  });

  it("unpairing: the server revokes the device, which is refused afterwards", async () => {
    const api = await paired();
    await api.unpair();
    expect(mock.requests.at(-1)).toMatchObject({ method: "POST", url: "/api/v1/studio/unpair" });
    await expect(api.heartbeat(report)).rejects.toMatchObject({ name: "DeviceRevokedError" });
  });

  it("a partial response does not break the loop", () => {
    expect(normalizeReply({}).schedule).toEqual([]);
    expect(normalizeReply({})).toMatchObject({ command: "idle", current: null, recitationScreens: false });
    expect(normalizeReply({ slots: [{ title: "sans heure" }, null] }).schedule).toEqual([]);
    expect(normalizeReply({ config: { recitation_screens: true } }).recitationScreens).toBe(true);
    expect(normalizeReply({ config: { recitation_screens: false } }).recitationScreens).toBe(false);
    expect(normalizeReply({ config: { recitation_screens: "yes" } }).recitationScreens).toBe(false);
  });

  it("makes the khutba's captions only for a server that asks, and reports them as this device", async () => {
    const api = await paired();
    expect((await api.heartbeat(report)).captionsLocal).toBe(false);
    expect(await api.publishCaptions({ heard: [] })).toEqual({ kind: "unsupported" });
    mock.captionsLocal = true;
    expect((await api.heartbeat(report)).captionsLocal).toBe(true);
    expect(await api.publishCaptions({ heard: [] })).toEqual({ kind: "refused" });
    mock.setLive();
    const heard = [{ id: 1, text: "نص", lang: "ar", sure: true }];
    expect(await api.publishCaptions({ heard })).toMatchObject({ kind: "ok", wanted: true, translate: [{ id: 1, text: "نص" }] });
  });

  it("reads config.recitation_screens from heartbeat and publishes live recitation positions", async () => {
    const api = await paired();
    expect((await api.heartbeat(report)).recitationScreens).toBe(false);
    mock.recitationScreens = true;
    expect((await api.heartbeat(report)).recitationScreens).toBe(true);

    // 204 -> ok with device Bearer auth and exact JSON contract
    expect(await api.publishRecitation(1, { surah: 53, ayah: 2, word: 4 })).toBe("ok");
    const req1 = mock.requests.at(-1)!;
    expect(req1).toMatchObject({ method: "POST", url: "/api/v1/studio/live/recitation" });
    expect(req1.headers.authorization).toMatch(/^Bearer sdev_\d+\./);
    expect(JSON.parse(req1.body)).toEqual({ seq: 1, position: { surah: 53, ayah: 2, word: 4 } });

    // null position clears screens
    expect(await api.publishRecitation(2, null)).toBe("ok");
    expect(JSON.parse(mock.requests.at(-1)!.body)).toEqual({ seq: 2, position: null });

    // 404 -> unsupported (old server)
    mock.recitationStatus = 404;
    expect(await api.publishRecitation(3, { surah: 1, ayah: 1, word: 1 })).toBe("unsupported");

    // 500 -> throws ApiError
    mock.recitationStatus = 500;
    await expect(api.publishRecitation(4, null)).rejects.toMatchObject({ status: 500 });

    // 401 -> throws DeviceRevokedError
    mock.recitationStatus = 204;
    mock.revokeAll();
    await expect(api.publishRecitation(5, null)).rejects.toMatchObject({ name: "DeviceRevokedError" });
  });
});

describe("Quran text of the on-air subtitle", () => {
  const wire = { surah: 53, name_ar: "النجم", name_translit: "An-Najm", ayahs: [{ words: ["a", "b"], fr: "Par l'étoile" }, { words: ["c"], fr: null }] };
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const api = (res: () => Response) => {
    const a = new SadaHttpApi({
      fetch: async (url, init) => {
        calls.push({ url: String(url), headers: init!.headers as Record<string, string> });
        return res();
      },
    });
    a.useDevice({ baseUrl: "https://sada.example", deviceId: "d", deviceSecret: "s", mosque: { name: "M" } });
    return a;
  };
  beforeEach(() => void (calls.length = 0));

  it("reads the surah with the device credential, its ETag and max-age", async () => {
    const a = api(() => new Response(JSON.stringify(wire), { headers: { "content-type": "application/json", etag: '"v1"', "cache-control": "private, max-age=86400" } }));
    expect(await a.getQuranSurah(53, null)).toEqual({
      status: "ok",
      etag: '"v1"',
      maxAgeS: 86400,
      text: { surah: 53, nameAr: "النجم", nameTranslit: "An-Najm", ayahs: [{ words: ["a", "b"], fr: "Par l'étoile" }, { words: ["c"], fr: null }] },
    });
    expect(calls[0]).toMatchObject({ url: "https://sada.example/api/v1/studio/quran/53", headers: { Authorization: "Bearer s" } });
    expect(calls[0]!.headers["If-None-Match"]).toBeUndefined();
  });

  it("revalidates with If-None-Match (304) and reports an older server (404)", async () => {
    expect(await api(() => new Response(null, { status: 304 })).getQuranSurah(53, '"v1"')).toEqual({ status: "unchanged", maxAgeS: 0 });
    expect(calls[0]!.headers["If-None-Match"]).toBe('"v1"');
    expect(await api(() => new Response("", { status: 404 })).getQuranSurah(53, null)).toEqual({ status: "unsupported" });
  });

  it("refuses an unusable body, another surah and server errors", async () => {
    const json = (body: unknown, status = 200) => api(() => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
    await expect(json({ ...wire, ayahs: [{ words: [] }] }).getQuranSurah(53, null)).rejects.toThrow();
    await expect(json(wire).getQuranSurah(54, null)).rejects.toThrow();
    await expect(json({ error: "x" }, 500).getQuranSurah(53, null)).rejects.toMatchObject({ status: 500 });
  });

  it("reads the mosque's subtitle language from the heartbeat (missing = Arabic and French)", () => {
    expect(normalizeReply({}).recitationTranslation).toBe("ar_fr");
    expect(normalizeReply({ config: { recitation_translation: "ar" } }).recitationTranslation).toBe("ar");
    expect(normalizeReply({ config: { recitation_translation: "ar_fr" } }).recitationTranslation).toBe("ar_fr");
    expect(normalizeReply({ config: { recitation_translation: "en" } }).recitationTranslation).toBe("ar_fr");
  });
});
