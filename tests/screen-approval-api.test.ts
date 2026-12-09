import { describe, expect, it, vi } from "vitest";
import { SadaHttpApi } from "../src/core/api/sada-api";

const BASE = "https://sada.example";

function client(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const queue = [...responses];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: String(init?.method),
      headers: init?.headers as Record<string, string>,
      body: init?.body as string | undefined,
    });
    const next = queue.shift() ?? { body: {} };
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  });
  const api = new SadaHttpApi({ fetch: fetchFn as typeof fetch });
  api.useDevice({
    baseUrl: BASE,
    deviceId: "sdev_7",
    deviceSecret: "sdev_7.secret",
    mosque: { name: "Mosquée Al Noor", slug: "al-noor" },
  });
  return { api, calls };
}

describe("pending screen approval API", () => {
  it("polls with the Studio bearer credential and normalizes pending screens", async () => {
    const { api, calls } = client([
      {
        body: {
          pending: [
            { id: 12, user_code: "ABCD-2345", name: "Salle des femmes", requested_at: "2026-12-09T12:00:00Z" },
            { id: "13", user_code: "EFGH-6789" },
            { user_code: "invalid" },
          ],
        },
      },
    ]);

    expect(await api.getPendingScreens()).toEqual([
      { id: "12", userCode: "ABCD-2345", name: "Salle des femmes", requestedAt: "2026-12-09T12:00:00Z" },
      { id: "13", userCode: "EFGH-6789", name: "", requestedAt: "" },
    ]);
    expect(calls[0]).toMatchObject({
      url: `${BASE}/api/v1/studio/screens/pending`,
      method: "GET",
      headers: { Authorization: "Bearer sdev_7.secret" },
    });
  });

  it("approves and rejects only the requested screen using the Studio credential", async () => {
    const { api, calls } = client([{ body: { screen: { id: 12 } } }, { body: {} }]);

    await api.approveScreen("12");
    await api.rejectScreen("screen-13");

    expect(calls.map(({ method, url, body, headers }) => ({ method, url, body, authorization: headers.Authorization }))).toEqual([
      {
        method: "POST",
        url: `${BASE}/api/v1/studio/screens/12/approve`,
        body: "{}",
        authorization: "Bearer sdev_7.secret",
      },
      {
        method: "POST",
        url: `${BASE}/api/v1/studio/screens/screen-13/reject`,
        body: "{}",
        authorization: "Bearer sdev_7.secret",
      },
    ]);
  });

  it("encodes screen ids and preserves terminal HTTP statuses for the card reducer", async () => {
    const { api, calls } = client([{ status: 410, body: { error: "Expired", code: "expired" } }]);

    await expect(api.approveScreen("bad/id")).rejects.toMatchObject({ status: 410 });
    expect(calls[0]?.url).toBe(`${BASE}/api/v1/studio/screens/bad%2Fid/approve`);
  });

  it("pauses on a revoked device credential through the existing 401 handling", async () => {
    const { api } = client([{ status: 401, body: { error: "Revoked", code: "revoked" } }]);

    await expect(api.getPendingScreens()).rejects.toMatchObject({ name: "DeviceRevokedError", status: 401 });
  });
});
