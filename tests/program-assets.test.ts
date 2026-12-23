import { describe, expect, it, vi } from "vitest";
import type { ScreenDescriptor } from "../src/core/api/types";
import { ProgramAssets, SPARE_REFRESH_MS, type ProgramIO } from "../src/core/program/program-assets";
import type { ProgramView } from "../src/core/program/types";
import type { BrowserSourceFrame } from "../src/core/sources/types";

const page: ScreenDescriptor = { source: "gabarit", html: "<p>x</p>", values: {}, countdown: null, transparent: false, png: "" };
const scenes = ["khutba", "avant", "priere", "entracte", "termine", "janaza"].map((id) => ({ id, kind: "slate" as const, label: id, scene_kind: id === "khutba" ? ("camera" as const) : ("full" as const) }));
const viewOf = (scene: string) => ({ scene, sceneKind: scene === "khutba" ? "camera" : "full", scenes, compositing: "studio" }) as unknown as ProgramView;

function setup() {
  const clock = { now: 1_000_000 };
  const rendered: string[] = [];
  let gate: Promise<void> = Promise.resolve();
  const io: ProgramIO = {
    logo: async () => ({ changed: true, etag: "", png: null }),
    sceneImage: vi.fn(async () => ({ changed: true as const, etag: "", png: null })),
    screen: vi.fn(async (id: string) => ({ changed: true as const, etag: `e-${id}`, screen: page })),
    render: async (r) => {
      rendered.push(r.key.split(":")[1]!);
      await gate;
      return {} as BrowserSourceFrame;
    },
  };
  const assets = new ProgramAssets<string, string>({ io, decode: () => Promise.resolve("png"), createSink: () => ({ source: "frame", put: () => undefined, release: () => undefined }), now: () => clock.now });
  return { assets, io, clock, rendered, hold: () => { let open = () => undefined as void; gate = new Promise((r) => (open = () => r())); return open; } };
}

describe("ProgramAssets: every scene ready before it is taken", () => {
  it("prepares the spare scenes one per tick, once the likely ones are there", async () => {
    const s = setup();
    for (let i = 0; i < 8; i++) {
      s.clock.now += 1_000;
      await s.assets.tick(viewOf("khutba"));
    }
    for (const id of ["avant", "priere", "entracte", "termine", "janaza"]) expect(s.assets.settled(id), id).toBe(true);
    expect(s.io.sceneImage).not.toHaveBeenCalled(); // waiting its turn is no failure: the engine is not asked for a picture
    s.assets.dispose();
  });

  it("asks for a spare scene again only rarely", async () => {
    const s = setup();
    for (let i = 0; i < 8; i++) await s.assets.tick(viewOf("khutba"));
    const calls = () => vi.mocked(s.io.screen).mock.calls.filter(([id]) => id === "janaza").length;
    expect(calls()).toBe(1);
    s.clock.now += SPARE_REFRESH_MS / 2;
    await s.assets.tick(viewOf("khutba"));
    expect(calls()).toBe(1);
    s.clock.now += SPARE_REFRESH_MS;
    for (let i = 0; i < 8; i++) await s.assets.tick(viewOf("khutba"));
    expect(calls()).toBe(2);
    s.assets.dispose();
  });

  it("the scene on air is rendered as soon as the page in progress is done, not at the next tick", async () => {
    const s = setup();
    const open = s.hold();
    const first = s.assets.tick(viewOf("khutba"));
    await vi.waitFor(() => expect(s.rendered).toHaveLength(1));
    const busy = s.rendered[0]!;
    const taken = s.assets.tick(viewOf("janaza"));
    open();
    await Promise.all([first, taken]);
    expect(busy).not.toBe("janaza");
    expect(s.rendered).toContain("janaza");
    expect(s.assets.sceneSource("janaza")).toBe("frame");
    s.assets.dispose();
  });
});
