import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DISCOVERY_TIMEOUT_MS, type DiscoverySnapshot } from "../src/core/receiver/discovery";
import { StudioDiscoveryBrowser } from "../src/main/discovery-browse";
import { ReceiverStore } from "../src/main/receiver-store";
import {
  deduplicateStudios,
  isValidMosqueSlug,
  normalizeHttpBaseUrl,
  parseDiscoveryTxt,
} from "../src/core/receiver/discovery";
import {
  DEFAULT_RECEIVER_CONFIG,
  decideStartupMode,
  isAppMode,
  isReceiverExitShortcut,
  normalizeReceiverConfig,
  pickReceiverDisplay,
  receiverScreenUrl,
} from "../src/core/receiver/mode";
import { isAllowedReceiverNavigation, isServerErrorStatus } from "../src/core/receiver/navigation";

describe("receiver mode decision", () => {
  it("defaults to studio mode with autoplay off and studio pipeline on when store is missing or invalid", () => {
    for (const raw of [undefined, null, "", "receiver", 42, [], { mode: "unknown" }]) {
      const plan = decideStartupMode(raw);
      expect(plan.mode).toBe("studio");
      expect(plan.config).toEqual(DEFAULT_RECEIVER_CONFIG);
      expect(plan.autoplayWithoutGesture).toBe(false);
      expect(plan.startStudioPipeline).toBe(true);
      expect(plan.receiverTarget).toBeNull();
    }
    expect(isAppMode("studio")).toBe(true);
    expect(isAppMode("receiver")).toBe(true);
    expect(isAppMode("kiosk")).toBe(false);
  });

  it("activates receiver mode without studio pipeline and opens setup when baseUrl is not set yet", () => {
    const plan = decideStartupMode({ mode: "receiver", baseUrl: "", displayId: 7 });
    expect(plan.mode).toBe("receiver");
    expect(plan.autoplayWithoutGesture).toBe(true);
    expect(plan.startStudioPipeline).toBe(false);
    expect(plan.receiverTarget).toEqual({ kind: "setup", displayId: 7 });
  });

  it("opens <base>/ecran (with optional ?hint=<slug>) when receiver mode has a valid baseUrl", () => {
    const plain = decideStartupMode({
      mode: "receiver",
      baseUrl: "https://console.sadakhutbah.org/",
      displayId: 2,
    });
    expect(plain.autoplayWithoutGesture).toBe(true);
    expect(plain.startStudioPipeline).toBe(false);
    expect(plain.receiverTarget).toEqual({
      kind: "screen",
      url: "https://console.sadakhutbah.org/ecran",
      origin: "https://console.sadakhutbah.org",
      displayId: 2,
    });

    const hinted = decideStartupMode({
      mode: "receiver",
      baseUrl: "http://127.0.0.1:8090",
      hint: "mosquee-en-nour",
      displayId: null,
    });
    expect(hinted.receiverTarget).toEqual({
      kind: "screen",
      url: "http://127.0.0.1:8090/ecran?hint=mosquee-en-nour",
      origin: "http://127.0.0.1:8090",
      displayId: null,
    });
  });

  it("drops malformed baseUrl, invalid slug hint or non-integer displayId in stored config", () => {
    const cfg = normalizeReceiverConfig({
      mode: "receiver",
      baseUrl: "javascript:alert(1)",
      hint: "Bad Slug!",
      displayId: 1.5,
    });
    expect(cfg).toEqual({ mode: "receiver", baseUrl: "", hint: null, displayId: null });
    expect(receiverScreenUrl("https://sada.example.org", "INVALID_SLUG")).toBe("https://sada.example.org/ecran");
    expect(() => receiverScreenUrl("not-a-url")).toThrow();
  });

  it("picks the chosen display when connected, else external, else primary", () => {
    const primary = { id: 1, external: false };
    const tv = { id: 2, external: true };
    expect(pickReceiverDisplay([primary, tv], 1)).toBe(primary);
    expect(pickReceiverDisplay([primary, tv], 2)).toBe(tv);
    expect(pickReceiverDisplay([primary, tv], 99)).toBe(tv);
    expect(pickReceiverDisplay([primary], 99)).toBe(primary);
    expect(pickReceiverDisplay([], 1)).toBeNull();
  });

  it("recognizes the deliberate Ctrl+Shift+R gesture (and Cmd+Shift+R on macOS only)", () => {
    const base = { type: "keyDown", key: "R", control: true, shift: true, alt: false, meta: false };
    expect(isReceiverExitShortcut(base, "win32")).toBe(true);
    expect(isReceiverExitShortcut({ ...base, key: "r" }, "linux")).toBe(true);
    expect(isReceiverExitShortcut(base, "darwin")).toBe(true);
    expect(isReceiverExitShortcut({ ...base, control: false, meta: true }, "darwin")).toBe(true);
    expect(isReceiverExitShortcut({ ...base, control: false, meta: true }, "win32")).toBe(false);
    expect(isReceiverExitShortcut({ ...base, shift: false }, "win32")).toBe(false);
    expect(isReceiverExitShortcut({ ...base, alt: true }, "win32")).toBe(false);
    expect(isReceiverExitShortcut({ ...base, type: "keyUp" }, "win32")).toBe(false);
    expect(isReceiverExitShortcut({ ...base, key: "I" }, "win32")).toBe(false);
  });
});

describe("receiver navigation guard", () => {
  const origin = "https://console.sadakhutbah.org";

  it("allows /ecran, query hints, credential fragments and same-origin prayer-time iframes", () => {
    expect(isAllowedReceiverNavigation("https://console.sadakhutbah.org/ecran", origin)).toBe(true);
    expect(isAllowedReceiverNavigation("https://console.sadakhutbah.org/ecran?hint=dev", origin)).toBe(true);
    expect(isAllowedReceiverNavigation("https://console.sadakhutbah.org/ecran#cred=sscr_1.abc", origin)).toBe(true);
    expect(
      isAllowedReceiverNavigation("https://console.sadakhutbah.org/api/v1/public/mosques/dev/prayer-times/page", origin, {
        isMainFrame: false,
      }),
    ).toBe(true);
    expect(isAllowedReceiverNavigation("about:blank", origin, { isMainFrame: false })).toBe(true);
  });

  it("blocks foreign hosts, scheme downgrades, different ports, embedded credentials and non-http(s) URLs", () => {
    expect(isAllowedReceiverNavigation("https://evil.example/ecran", origin)).toBe(false);
    expect(isAllowedReceiverNavigation("https://console.sadakhutbah.org.evil.example/ecran", origin)).toBe(false);
    expect(isAllowedReceiverNavigation("http://console.sadakhutbah.org/ecran", origin)).toBe(false);
    expect(isAllowedReceiverNavigation("https://console.sadakhutbah.org:8443/ecran", origin)).toBe(false);
    expect(isAllowedReceiverNavigation("https://user:pass@console.sadakhutbah.org/ecran", origin)).toBe(false);
    expect(isAllowedReceiverNavigation("http://192.168.1.1/captive-portal", origin)).toBe(false);
    expect(isAllowedReceiverNavigation("file:///etc/passwd", origin)).toBe(false);
    expect(isAllowedReceiverNavigation("data:text/html,<h1>hi</h1>", origin)).toBe(false);
    expect(isAllowedReceiverNavigation("javascript:alert(1)", origin)).toBe(false);
    expect(isAllowedReceiverNavigation("about:blank", origin, { isMainFrame: true })).toBe(false);
    expect(isAllowedReceiverNavigation("https://console.sadakhutbah.org/ecran", "")).toBe(false);
  });

  it("flags 5xx HTTP responses as server errors", () => {
    expect(isServerErrorStatus(200)).toBe(false);
    expect(isServerErrorStatus(404)).toBe(false);
    expect(isServerErrorStatus(500)).toBe(true);
    expect(isServerErrorStatus(502)).toBe(true);
    expect(isServerErrorStatus(503)).toBe(true);
  });
});

describe("receiver LAN discovery TXT validation", () => {
  it("parses valid _sada._tcp TXT records (strings and UTF-8 byte buffers)", () => {
    expect(
      parseDiscoveryTxt({
        v: "1",
        base: "https://console.sadakhutbah.org/",
        slug: "mosquee-en-nour-75",
        mosque: "  Mosquée En-Nour  ",
      }),
    ).toEqual({
      baseUrl: "https://console.sadakhutbah.org",
      slug: "mosquee-en-nour-75",
      mosque: "Mosquée En-Nour",
    });

    const enc = new TextEncoder();
    expect(
      parseDiscoveryTxt({
        v: enc.encode("1"),
        base: enc.encode("http://192.168.1.40:8090"),
        slug: enc.encode("dev"),
        mosque: enc.encode("مسجد النور"),
      }),
    ).toEqual({
      baseUrl: "http://192.168.1.40:8090",
      slug: "dev",
      mosque: "مسجد النور",
    });
  });

  it("falls back to slug when mosque name is missing or blank", () => {
    expect(parseDiscoveryTxt({ v: "1", base: "http://127.0.0.1:8090", slug: "salam", mosque: "   " })).toEqual({
      baseUrl: "http://127.0.0.1:8090",
      slug: "salam",
      mosque: "salam",
    });
  });

  it("rejects non-http(s) bases, paths/queries/credentials, invalid slugs and unknown protocol versions", () => {
    expect(normalizeHttpBaseUrl("ftp://sada.example.org")).toBeNull();
    expect(normalizeHttpBaseUrl("http://sada.example.org")).toBeNull(); // http: local network only
    expect(normalizeHttpBaseUrl("console.sadakhutbah.org")).toBeNull();
    expect(normalizeHttpBaseUrl("https://sada.example.org/subpath")).toBeNull();
    expect(normalizeHttpBaseUrl("https://sada.example.org?x=1")).toBeNull();
    expect(normalizeHttpBaseUrl("https://u:p@sada.example.org")).toBeNull();

    expect(isValidMosqueSlug("mosquee-1")).toBe(true);
    expect(isValidMosqueSlug("Mosquee")).toBe(false);
    expect(isValidMosqueSlug("mosquee_1")).toBe(false);
    expect(isValidMosqueSlug("mosquee/../../x")).toBe(false);
    expect(isValidMosqueSlug("")).toBe(false);

    expect(parseDiscoveryTxt(null)).toBeNull();
    expect(parseDiscoveryTxt({ v: "2", base: "https://sada.example.org", slug: "dev", mosque: "Dev" })).toBeNull();
    expect(parseDiscoveryTxt({ v: "1", base: "ftp://sada.example.org", slug: "dev", mosque: "Dev" })).toBeNull();
    expect(parseDiscoveryTxt({ v: "1", base: "https://sada.example.org", slug: "DEV", mosque: "Dev" })).toBeNull();
    expect(parseDiscoveryTxt({ v: "1", base: "https://sada.example.org", slug: "a?b=1", mosque: "Dev" })).toBeNull();
  });

  it("deduplicates repeated announcements of the same (baseUrl, slug)", () => {
    const list = deduplicateStudios([
      { baseUrl: "https://a.org", slug: "m1", mosque: "Mosquée 1" },
      { baseUrl: "https://a.org", slug: "m2", mosque: "Mosquée 2" },
      { baseUrl: "https://a.org", slug: "m1", mosque: "Mosquée 1 (mise à jour)" },
    ]);
    expect(list).toEqual([
      { baseUrl: "https://a.org", slug: "m1", mosque: "Mosquée 1 (mise à jour)" },
      { baseUrl: "https://a.org", slug: "m2", mosque: "Mosquée 2" },
    ]);
  });
});

describe("ReceiverStore persistence", () => {
  it("defaults to studio mode when missing or corrupted, and persists receiver settings atomically", () => {
    const dir = mkdtempSync(join(tmpdir(), "sada-receiver-store-"));
    try {
      const store = new ReceiverStore(dir);
      expect(store.load()).toEqual(DEFAULT_RECEIVER_CONFIG);

      store.save({ mode: "receiver", baseUrl: "https://console.sadakhutbah.org/", hint: "nour", displayId: 3 });
      expect(store.load()).toEqual({
        mode: "receiver",
        baseUrl: "https://console.sadakhutbah.org",
        hint: "nour",
        displayId: 3,
      });

      writeFileSync(join(dir, "app-mode.json"), "{not-valid-json");
      expect(store.load()).toEqual(DEFAULT_RECEIVER_CONFIG);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("StudioDiscoveryBrowser (_sada._tcp)", () => {
  it("browses _sada._tcp, filters/deduplicates TXT announcements, and stops after 10 s", () => {
    vi.useFakeTimers();
    try {
      const emitter = new EventEmitter();
      const stopSpy = vi.fn();
      const destroySpy = vi.fn();
      let findOpts: unknown = null;

      const browser = new StudioDiscoveryBrowser(() => ({
        find(opts, onUp) {
          findOpts = opts;
          if (onUp) emitter.on("up", onUp);
          return Object.assign(emitter, { stop: stopSpy }) as never;
        },
        destroy: destroySpy,
      }));

      const updates: DiscoverySnapshot[] = [];
      const initial = browser.start({ onChange: (s) => updates.push(s) });
      expect(findOpts).toEqual({ type: "sada", protocol: "tcp" });
      expect(initial).toEqual({ searching: true, studios: [] });

      // Invalid service ignored
      emitter.emit("up", { fqdn: "bad._sada._tcp.local", txt: { v: "1", base: "ftp://bad", slug: "dev" } });
      expect(updates).toEqual([]);

      // Valid service discovered
      emitter.emit("up", {
        fqdn: "s1._sada._tcp.local",
        txt: { v: "1", base: "https://console.sadakhutbah.org", slug: "nour", mosque: "Mosquée En-Nour" },
      });
      expect(updates.at(-1)).toEqual({
        searching: true,
        studios: [{ baseUrl: "https://console.sadakhutbah.org", slug: "nour", mosque: "Mosquée En-Nour" }],
      });

      // Second interface announcing the same mosque deduplicates
      emitter.emit("up", {
        fqdn: "s1-wlan._sada._tcp.local",
        txt: { v: "1", base: "https://console.sadakhutbah.org/", slug: "nour", mosque: "Mosquée En-Nour" },
      });
      expect(browser.snapshot.studios).toHaveLength(1);

      // 10-second timeout completes search and closes mDNS sockets
      vi.advanceTimersByTime(DISCOVERY_TIMEOUT_MS);
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(destroySpy).toHaveBeenCalledTimes(1);
      expect(updates.at(-1)).toEqual({
        searching: false,
        studios: [{ baseUrl: "https://console.sadakhutbah.org", slug: "nour", mosque: "Mosquée En-Nour" }],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
