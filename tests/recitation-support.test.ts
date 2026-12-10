import { describe, expect, it } from "vitest";
import { recitationDemand, type RecitationDemandInput } from "../src/core/recitation/demand";
import { recitationSupported } from "../src/core/recitation/support";

describe("recitationSupported", () => {
  it("is false where onnxruntime-node ships no binary (Intel Macs)", () => {
    expect(recitationSupported("darwin", "x64")).toBe(false);
    expect(recitationSupported("darwin", "arm64")).toBe(true);
    expect(recitationSupported("win32", "x64")).toBe(true);
    expect(recitationSupported("linux", "x64")).toBe(true);
    expect(recitationSupported("freebsd", "x64")).toBe(false);
    expect(recitationSupported("win32", "ia32")).toBe(false);
  });
});

describe("recitationDemand", () => {
  const base: RecitationDemandInput = { publishing: true, composesBanner: true, verseSupported: true, verseVisible: true, screens: false };

  it("tracks and draws the banner when the studio composes a programme with the verse overlay", () => {
    expect(recitationDemand(base)).toEqual({ track: true, banner: true, prefetch: true });
  });

  it("does not run inference outside publishing, but still prefetches the model", () => {
    expect(recitationDemand({ ...base, publishing: false })).toMatchObject({ track: false, prefetch: true });
  });

  it("does not run inference when the server composes, unless the screens need it", () => {
    expect(recitationDemand({ ...base, composesBanner: false })).toMatchObject({ track: false, banner: false });
    expect(recitationDemand({ ...base, composesBanner: false, screens: true })).toMatchObject({ track: true, banner: false });
  });

  it("ignores an optimistic click on a server without the overlay", () => {
    expect(recitationDemand({ ...base, verseSupported: false })).toEqual({ track: false, banner: false, prefetch: false });
  });

  it("tracks for the screens alone, without drawing the banner", () => {
    expect(recitationDemand({ ...base, verseVisible: false, screens: true })).toEqual({ track: true, banner: false, prefetch: true });
    expect(recitationDemand({ ...base, verseVisible: false })).toEqual({ track: false, banner: false, prefetch: false });
  });
});
