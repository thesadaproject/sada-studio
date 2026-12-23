import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetFetch, LiveStatus, RegieScene } from "../src/core/api/types";
import { InputAudioMixer } from "../src/core/audio/mixer";
import { onAirProgram } from "../src/core/program/logic";
import type { ProgramIO } from "../src/core/program/program-assets";
import type { ProgramView } from "../src/core/program/types";
import { initialRegieState, regieActions as A, regieReducer, selectProgramView } from "../src/core/regie/state";
import { BroadcastSession } from "../src/core/session/broadcast-session";
import { CompositedSource, StudioSceneCompositor } from "../src/core/sources/compositor";
import { DEFAULT_AUDIO, type MediaSourceStrategy } from "../src/core/sources/types";
import type { Transport } from "../src/core/transport/types";

/** The first pictures of a live: the room must never be seen before a scene that shows the camera. */

// --- a small DOM: each canvas knows what can be seen on it, bottom to top ---------------------------------------
class FakeCanvas {
  width = 300;
  height = 150;
  layers: string[] = [];
  private readonly ctx = new Proxy(
    {
      globalAlpha: 1,
      fillRect: () => (this.layers = ["plain"]),
      clearRect: () => (this.layers = []),
      createLinearGradient: () => ({ addColorStop: () => undefined }),
      measureText: () => ({ width: 10 }),
      drawImage: (src: unknown, dx: number, dy: number) => {
        const name = src instanceof FakeVideo ? "camera" : src instanceof FakeCanvas ? src.layers.at(-1) : (src as { name: string }).name;
        if (!name) return;
        const opaque = (this.ctx.globalAlpha as number) >= 1 && dx === 0 && dy === 0 && !name.startsWith("banner");
        this.layers = opaque ? [name] : [...this.layers, name];
      },
    } as Record<string, unknown>,
    { get: (t, k: string) => (k in t ? t[k] : () => undefined) },
  );
  getContext() {
    return this.ctx;
  }
  captureStream() {
    seenOnOutput = () => this.layers;
    return new FakeStream([{ id: "canvas", kind: "video" }]);
  }
}
class FakeVideo {
  srcObject: unknown = null;
  readyState = 4;
  videoWidth = 1280;
  videoHeight = 720;
  play = async () => undefined;
}
class FakeStream {
  constructor(private tracks: { id: string; kind: string }[]) {}
  getTracks = () => this.tracks;
  getVideoTracks = () => this.tracks.filter((t) => t.kind === "video");
  getAudioTracks = () => this.tracks.filter((t) => t.kind === "audio");
  addTrack = (t: { id: string; kind: string }) => void this.tracks.push(t);
  removeTrack = (t: { id: string }) => void (this.tracks = this.tracks.filter((x) => x.id !== t.id));
}
/** What the canvas that goes out shows now. */
let seenOnOutput: () => string[] = () => [];

beforeEach(() => {
  vi.useFakeTimers();
  seenOnOutput = () => [];
  vi.stubGlobal("document", { createElement: (tag: string) => (tag === "video" ? new FakeVideo() : new FakeCanvas()) });
  vi.stubGlobal("MediaStream", FakeStream);
  vi.stubGlobal("createImageBitmap", async (b: Blob) => ({ name: await b.text(), width: 1280, height: 720, close: () => undefined }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// --- the programme ------------------------------------------------------------------------------------------------
const SCENES: RegieScene[] = [
  { id: "khutba", kind: "camera", label: "Live", scene_kind: "banner" },
  { id: "avant", kind: "slate", label: "Before", scene_kind: "full" },
  { id: "priere", kind: "slate", label: "Prayer", scene_kind: "full" },
  { id: "room", kind: "camera", label: "Room", scene_kind: "camera" },
];
const NONE: ProgramView = {
  scene: "",
  sceneKind: "camera",
  scenes: [],
  overlays: { qr: { visible: false, url: "", label: "", corner: "tr" }, banner: { visible: false, title: "", subtitle: "" }, logo: { visible: false } },
  micMuted: false,
  compositing: "server",
  confirmed: false,
};
const scene = (id: string, over: Partial<ProgramView> = {}): ProgramView => ({
  ...NONE,
  scene: id,
  sceneKind: SCENES.find((s) => s.id === id)?.scene_kind ?? "camera",
  scenes: SCENES,
  compositing: "studio",
  confirmed: true,
  ...over,
});
const png = (name: string): AssetFetch => ({ changed: true, etag: name, png: new TextEncoder().encode(name) }) as AssetFetch;
const slates = async (id: string) => png(`${id === "khutba" ? "banner" : "slate"}:${id}`);
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function studio(sceneImage: (id: string) => Promise<AssetFetch> = slates) {
  const mic = { id: "mic", kind: "audio", enabled: true };
  const raw = new FakeStream([{ id: "cam", kind: "video" }, mic]) as unknown as MediaStream;
  const inner: MediaSourceStrategy = { id: "inner", acquire: async () => raw, release: () => undefined, onEnded: () => () => undefined };
  const io: ProgramIO = {
    logo: async () => ({ changed: true, etag: "", png: null }) as AssetFetch,
    sceneImage,
    screen: async () => ({ changed: true, etag: "", screen: null }),
    render: () => Promise.reject(new Error("no template")),
  };
  const compositor = new StudioSceneCompositor({ io });
  const source = new CompositedSource(inner, compositor, { canvasAvailable: true });
  const mixer = new InputAudioMixer();
  source.onRawChange((s) => mixer.mix([s]));
  compositor.onMicHeldChange((held) => mixer.setHeld(held));
  /** What the server receives, one entry per different picture. */
  const trail: string[] = [];
  let sent: MediaStream | null = null;
  const look = () => {
    if (!sent) return;
    const picture = sent.getVideoTracks()[0]!.id === "cam" ? "camera" : seenOnOutput().join("+");
    if (trail.at(-1) !== picture) trail.push(picture);
  };
  const transport: Transport = {
    kind: "fake",
    connect: async (s) => ((sent = s), look()),
    replaceTracks: async (s) => ((sent = s), look()),
    onLost: () => undefined,
    getStats: async () => ({ bytesSent: 0 }),
    close: async () => void (sent = null),
  };
  const session = new BroadcastSession({ source, transportFactory: () => transport });
  const run = async (ms: number) => {
    for (let t = 0; t < ms; t += 50) {
      await vi.advanceTimersByTimeAsync(50);
      look();
    }
  };
  const roomSeen = () => trail.some((p) => p.includes("camera"));
  return { compositor, source, mixer, session, mic, trail, run, roomSeen, start: () => session.start({ audio: DEFAULT_AUDIO }) };
}

describe("first pictures of a live", () => {
  it("shows a neutral screen, then the waiting slate, never the room", async () => {
    const s = studio();
    s.compositor.setProgram(NONE);
    await s.source.acquire({ audio: DEFAULT_AUDIO }); // the preview was open, with the raw camera
    expect(s.source.outputMode).toBe("raw");
    await s.start();
    expect(s.trail).toEqual(["plain"]);
    expect(s.mic.enabled).toBe(false);
    await s.run(1_000);
    s.compositor.setProgram(scene("avant"));
    await s.run(3_000);
    expect(s.roomSeen()).toBe(false);
    expect(s.trail.at(-1)).toBe("slate:avant");
    expect(s.mic.enabled).toBe(true);
    await s.session.stop();
    expect(s.source.outputMode).toBe("canvas"); // off air, `compositing: "studio"` draws the scene as before
  });

  it("covers the camera before the server says that the studio composes", async () => {
    const s = studio();
    s.compositor.setProgram(scene("avant", { compositing: "server" }));
    await s.source.acquire({ audio: DEFAULT_AUDIO });
    expect(s.source.outputMode).toBe("raw");
    await s.start();
    await s.run(4_000);
    s.compositor.setProgram(scene("avant"));
    await s.run(1_000);
    expect(s.trail).toEqual(["plain", "slate:avant"]);
  });

  it("does not send an old picture left on the canvas", async () => {
    const s = studio();
    s.source.setDemand({ browserVisible: true, screenActive: false });
    await s.source.acquire({ audio: DEFAULT_AUDIO });
    s.source.setDemand({ browserVisible: false, screenActive: false });
    expect(seenOnOutput()).toEqual(["camera"]);
    await s.start();
    expect(s.trail).toEqual(["plain"]);
  });

  it("keeps the neutral screen and the microphone closed while the slate is slow", async () => {
    const s = studio(async (id) => (await wait(6_000), slates(id)));
    s.compositor.setProgram(NONE);
    await s.start();
    s.compositor.setProgram(scene("avant"));
    await s.run(5_000);
    expect(new Set(s.trail.flatMap((p) => p.split("+")))).toEqual(new Set(["plain"]));
    expect(s.mic.enabled).toBe(false);
    await s.run(2_000);
    expect(s.trail.at(-1)).toBe("slate:avant");
    expect(s.mic.enabled).toBe(true);
    expect(s.roomSeen()).toBe(false);
  });

  it("keeps a plain screen when the slate cannot be loaded, and still lets the sound through", async () => {
    const s = studio(async () => Promise.reject(new Error("500")));
    await s.start();
    s.compositor.setProgram(scene("priere"));
    await s.run(4_000);
    expect(s.roomSeen()).toBe(false);
    expect(s.trail.at(-1)).toBe("plain");
    expect(s.mic.enabled).toBe(true); // the prayer is heard even without its picture
  });

  it("hides the camera and closes the microphone for a scene of an unknown kind", async () => {
    const s = studio(async () => Promise.reject(new Error("404")));
    await s.start();
    s.compositor.setProgram(scene("something-new"));
    await s.run(3_000);
    expect(s.roomSeen()).toBe(false);
    expect(s.mic.enabled).toBe(false);
  });
});

describe("a scene that shows the camera", () => {
  it.each(["khutba", "room"])("comes back quickly when the studio starts again during it (%s)", async (id) => {
    const s = studio(async (x) => (await wait(6_000), slates(x))); // even with a slow banner
    s.compositor.setProgram(NONE);
    await s.start();
    await s.run(500);
    expect(s.roomSeen()).toBe(false);
    s.compositor.setProgram(scene(id));
    expect(s.mic.enabled).toBe(true);
    await s.run(100);
    expect(s.roomSeen()).toBe(true);
    await s.run(800);
    expect(s.trail.at(-1)).toBe("camera");
  });

  it("stays on air when the server state is lost, even if it is reset", async () => {
    const s = studio();
    await s.start();
    s.compositor.setProgram(scene("khutba"));
    await s.run(3_000);
    expect(s.trail.at(-1)).toBe("camera+banner:khutba");
    const before = s.trail.length;
    s.compositor.setProgram(scene("khutba", { confirmed: false, compositing: "server" })); // server unreachable
    await s.run(1_000);
    s.compositor.setProgram(NONE); // the panel was mounted again
    await s.run(1_000);
    expect(s.trail.length).toBe(before);
    expect(s.mic.enabled).toBe(true);
    s.compositor.setProgram(scene("priere"));
    await s.run(3_000);
    expect(s.trail.at(-1)).toBe("slate:priere");
  });

  it("is not carried over to the next live", async () => {
    const s = studio();
    await s.start();
    s.compositor.setProgram(scene("khutba"));
    await s.run(2_000);
    await s.session.stop();
    s.compositor.setProgram(NONE);
    s.trail.length = 0;
    await s.start();
    await s.run(1_000);
    expect(s.trail).toEqual(["plain"]);
  });

  it("keeps the neutral screen when the scene changes while the first slate is awaited", async () => {
    const s = studio(async (x) => (await wait(1_000), slates(x)));
    await s.start();
    s.compositor.setProgram(scene("avant"));
    await s.run(200);
    s.compositor.setProgram(scene("priere"));
    await s.run(4_000);
    expect(s.roomSeen()).toBe(false);
    expect(s.trail.at(-1)).toBe("slate:priere");
  });
});

describe("the microphone held by the programme", () => {
  it("does not change the operator's mute", () => {
    const mic = { id: "mic", kind: "audio", enabled: true };
    const m = new InputAudioMixer();
    m.mix([new FakeStream([mic]) as unknown as MediaStream]);
    m.setHeld(true);
    expect([mic.enabled, m.isMuted()]).toEqual([false, false]);
    m.setMuted(true);
    m.setHeld(false);
    expect(mic.enabled).toBe(false);
    m.setMuted(false);
    expect(mic.enabled).toBe(true);
  });
});

describe("onAirProgram", () => {
  it("knows the server's scenes that are not in the list", () => {
    const kind = (id: string) => {
      const p = onAirProgram(scene(id), null);
      return [p.view.sceneKind, p.known];
    };
    expect(kind("janaza")).toEqual(["full", true]);
    expect(kind("tarawih")).toEqual(["full", true]);
    expect(kind("custom:notice")).toEqual(["full", true]);
    expect(kind("tarawih_video")).toEqual(["banner", true]);
    expect(kind("something-new")).toEqual(["full", false]);
  });
});

describe("which scene is the live's own", () => {
  const view = (...statuses: LiveStatus[]) => {
    let regie = initialRegieState(SCENES);
    for (const status of statuses) regie = regieReducer(regie, A.polled({ epoch: 0, status, fresh: true }));
    return selectProgramView({ regie });
  };

  it("does not trust a scene picked off air, nor the one of a live that has ended", () => {
    expect(view().confirmed).toBe(false);
    expect(view({ reachable: true, scene: "khutba", preview_scene: "khutba", rev: 1 }).confirmed).toBe(false);
    expect(view({ reachable: true, scene: "khutba", preview_scene: null, rev: 1 })).toMatchObject({ scene: "khutba", confirmed: true });
    expect(view({ reachable: true, scene: "khutba", rev: 1 }, { reachable: true, scene: null, rev: 2 }).scene).toBe("");
  });

  it("keeps the scene, unconfirmed, while the server is unreachable", () => {
    expect(view({ reachable: true, scene: "khutba", rev: 1 }, { reachable: false, scene: null })).toMatchObject({ scene: "khutba", confirmed: false });
  });
});
