import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  isDesktopSourceId,
  isResourcePath,
  MAX_RECITATION_CHUNK_SAMPLES,
  parseBrowserSourceUrl,
  parseOverlay,
  parseReceiverActivation,
  parseRecitationAudioChunk,
  parseRecitationPosition,
  parseRegieCommand,
} from "../src/main/ipc-guards";

describe("isResourcePath", () => {
  it.each(["/api/v1/live/studio/whip/sess-1", "/api/v1/studio/setup/whep/abc-123"])("accepts %s", (p) => {
    expect(isResourcePath(p)).toBe(true);
  });
  it.each([
    "/api/v1/studio/unpair",
    "/api/v1/studio/live/overlays/qr",
    "/api/v1/live/",
    "/api/v1/live/../studio/unpair",
    "/api/v1/live/%2e%2e/x",
    "/api/v1/live/x?y=1",
    "//evil.example/api/v1/live/x",
    "https://evil.example/api/v1/live/x",
    "api/v1/live/x",
    "",
    42,
    null,
  ])("refuses %j", (p) => {
    expect(isResourcePath(p)).toBe(false);
  });
});

describe("parseRegieCommand", () => {
  it("accepts the commands the UI sends", () => {
    expect(parseRegieCommand("scene", "priere", "cut")).toEqual({ cmd: "scene", arg: "priere", transition: "cut" });
    expect(parseRegieCommand("janaza", undefined, "fade")).toEqual({ cmd: "janaza", transition: "fade" });
    expect(parseRegieCommand("auto", undefined, undefined)).toEqual({ cmd: "auto" });
  });
  it("refuses unknown commands, a missing scene and bad arguments", () => {
    expect(parseRegieCommand("stop", undefined, undefined)).toBeNull();
    expect(parseRegieCommand("scene", undefined, undefined)).toBeNull();
    expect(parseRegieCommand("scene", "../x", undefined)).toBeNull();
    expect(parseRegieCommand("scene", "a", "wipe")).toBeNull();
    expect(parseRegieCommand({}, "a", "cut")).toBeNull();
  });
});

describe("parseOverlay", () => {
  it("keeps exactly the known fields", () => {
    expect(parseOverlay("logo", { visible: true, extra: 1 })).toEqual({ kind: "logo", payload: { visible: true } });
    expect(parseOverlay("verse", { visible: true, extra: 1 })).toEqual({ kind: "verse", payload: { visible: true } });
    expect(parseOverlay("banner", { visible: true, title: "t", subtitle: "s", x: 1 })?.payload).toEqual({ visible: true, title: "t", subtitle: "s" });
    expect(parseOverlay("qr", { visible: false, url: "https://a.b", label: "l", corner: "br" })?.payload).toEqual({
      visible: false, url: "https://a.b", label: "l", corner: "br",
    });
  });
  it("refuses unknown kinds, bad types and over-long fields", () => {
    expect(parseOverlay("../x", { visible: true })).toBeNull();
    expect(parseOverlay("logo", null)).toBeNull();
    expect(parseOverlay("logo", { visible: "yes" })).toBeNull();
    expect(parseOverlay("verse", { visible: "yes" })).toBeNull();
    expect(parseOverlay("banner", { visible: true, title: "x".repeat(121), subtitle: "" })).toBeNull();
    expect(parseOverlay("qr", { visible: true, url: "u", label: "l", corner: "center" })).toBeNull();
  });
});

describe("parseBrowserSourceUrl", () => {
  it("returns the normalized public address", () => {
    expect(parseBrowserSourceUrl("cagnotte.example/widget")).toBe("https://cagnotte.example/widget");
  });
  it.each(["http://127.0.0.1:8080/", "http://localhost/", "http://192.168.1.1/", "http://169.254.169.254/", "http://[fd00::1]/", "file:///etc/passwd", "", 42, null, { href: "https://a.example" }])(
    "refuses %j",
    (v) => {
      expect(() => parseBrowserSourceUrl(v)).toThrow();
    },
  );
});

describe("isDesktopSourceId", () => {
  it.each(["screen:0:0", "window:1234:0", "screen:1:0"])("accepts %s", (id) => {
    expect(isDesktopSourceId(id)).toBe(true);
  });
  it.each(["", "screen", "file:///x", "window:../../x", "screen:0:0\n", "x".repeat(100), `window:${"1".repeat(80)}`, null, 3, { id: "screen:0:0" }])("refuses %j", (id) => {
    expect(isDesktopSourceId(id)).toBe(false);
  });
});

describe("parseReceiverActivation", () => {
  it("normalizes manual addresses with pairing rules and allows LAN http origins for discovered studios", () => {
    expect(parseReceiverActivation({ baseUrl: "console.sadakhutbah.org/extra", displayId: 2 })).toEqual({
      baseUrl: "https://console.sadakhutbah.org",
      hint: null,
      displayId: 2,
    });
    expect(parseReceiverActivation({ baseUrl: "http://127.0.0.1:8090", hint: "dev" })).toEqual({
      baseUrl: "http://127.0.0.1:8090",
      hint: "dev",
      displayId: null,
    });
    expect(
      parseReceiverActivation({
        baseUrl: "http://192.168.1.30:8090/",
        hint: "mosquee-1",
        displayId: null,
        discovered: true,
      }),
    ).toEqual({
      baseUrl: "http://192.168.1.30:8090",
      hint: "mosquee-1",
      displayId: null,
    });
  });

  it.each([
    null,
    42,
    [],
    {},
    { baseUrl: "" },
    { baseUrl: "http://remote.example.org" },
    { baseUrl: "ftp://192.168.1.1", discovered: true },
    { baseUrl: "https://console.sadakhutbah.org", hint: "Bad Slug" },
    { baseUrl: "https://console.sadakhutbah.org", displayId: 1.5 },
  ])("refuses %j", (v) => {
    expect(() => parseReceiverActivation(v)).toThrow();
  });
});

describe("parseRecitationAudioChunk", () => {
  it("accepts bounded Float32Array, ArrayBuffer and aligned typed views", () => {
    const f = new Float32Array([0.25, -0.5, 0.75]);
    expect(parseRecitationAudioChunk(f)).toBe(f);
    const fromBuf = parseRecitationAudioChunk(f.buffer);
    expect(fromBuf).toBeInstanceOf(Float32Array);
    expect([...fromBuf!]).toEqual([0.25, -0.5, 0.75]);
    const fromU8 = parseRecitationAudioChunk(new Uint8Array(f.buffer));
    expect(fromU8).toBeInstanceOf(Float32Array);
    expect([...fromU8!]).toEqual([0.25, -0.5, 0.75]);
  });

  it("accepts the shape the preload posts: a structured-cloned Float32Array, not a transferred buffer", () => {
    const cloned: unknown = structuredClone(new Float32Array([0.25, -0.5]));
    expect([...parseRecitationAudioChunk(cloned)!]).toEqual([0.25, -0.5]);
    // `MessagePortMain` receives a transferred ArrayBuffer as null: the preload must never use a transfer list.
    const preload = readFileSync(new URL("../src/preload/index.ts", import.meta.url), "utf8");
    expect(preload).toContain("recitationPort.postMessage(new Float32Array(pcm));");
    expect(preload).not.toMatch(/recitationPort\.postMessage\([^)]*\[/);
  });

  it("refuses empty, misaligned, oversized, or non-buffer payloads", () => {
    expect(parseRecitationAudioChunk(new Float32Array(0))).toBeNull();
    expect(parseRecitationAudioChunk(new Float32Array(MAX_RECITATION_CHUNK_SAMPLES + 1))).toBeNull();
    expect(parseRecitationAudioChunk(new ArrayBuffer(3))).toBeNull();
    expect(parseRecitationAudioChunk(new Uint8Array(5))).toBeNull();
    expect(parseRecitationAudioChunk(null)).toBeNull();
    expect(parseRecitationAudioChunk("pcm")).toBeNull();
    expect(parseRecitationAudioChunk([0.1, 0.2])).toBeNull();
  });
});

describe("parseRecitationPosition", () => {
  it("keeps only the three numbers of a word position, and null for a hidden verse", () => {
    expect(parseRecitationPosition(null)).toBeNull();
    expect(parseRecitationPosition({ surah: 114, ayah: 6, word: 1, extra: "x" })).toEqual({ surah: 114, ayah: 6, word: 1 });
  });

  it.each([undefined, "67:1", {}, { surah: 0, ayah: 1, word: 1 }, { surah: 115, ayah: 1, word: 1 }, { surah: 1, ayah: 1.5, word: 1 }, { surah: 1, ayah: 1, word: "2" }])(
    "refuses %j",
    (v) => expect(parseRecitationPosition(v)).toBeUndefined(),
  );
});
