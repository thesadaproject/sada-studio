import { describe, expect, it } from "vitest";
import { buildSadaDiscoveryTxt, truncateUtf8 } from "../src/core/discovery/txt";

describe("Sada DNS-SD TXT record", () => {
  it("includes only the public receiver hints", () => {
    expect(
      buildSadaDiscoveryTxt({
        baseUrl: "https://console.sada.example",
        slug: "al-noor",
        mosqueName: "Mosquée Al Noor",
      }),
    ).toEqual({
      v: "1",
      base: "https://console.sada.example",
      slug: "al-noor",
      mosque: "Mosquée Al Noor",
    });
  });

  it("truncates the mosque name to at most 60 UTF-8 bytes without splitting a code point", () => {
    const mosque = "🕌".repeat(20);
    const record = buildSadaDiscoveryTxt({ baseUrl: "https://sada.example", slug: "mosque", mosqueName: mosque });

    expect(new TextEncoder().encode(record.mosque).byteLength).toBeLessThanOrEqual(60);
    expect(record.mosque).toBe("🕌".repeat(15));
  });

  it("handles mixed-width characters at the boundary", () => {
    expect(truncateUtf8(`${"é".repeat(29)}a`, 59)).toBe("é".repeat(29) + "a");
    expect(truncateUtf8(`${"é".repeat(30)}a`, 59)).toBe("é".repeat(29));
  });
});
