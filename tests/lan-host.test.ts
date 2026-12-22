import { describe, expect, it } from "vitest";
import { isLanHost } from "../src/core/net/ip";

const host = (url: string) => new URL(url).hostname;

describe("isLanHost", () => {
  it("accepts this computer and the local network", () => {
    for (const h of ["localhost", "sada.local", "sada.local.", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.10", "127.0.0.1", "169.254.3.4"]) {
      expect(isLanHost(h), h).toBe(true);
    }
    for (const u of ["http://[::1]", "http://[fe80::1]", "http://[fd12::1]", "http://[::ffff:192.168.1.10]"]) expect(isLanHost(host(u)), u).toBe(true);
  });

  it("refuses every public host, also one that looks local", () => {
    for (const h of ["", "8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.1.1", "sada.example.org", "192.168.1.10.example.org", "local", "notlocal", "sada.local.example.org"]) {
      expect(isLanHost(h), h).toBe(false);
    }
    for (const u of ["http://[2001:db8::1]", "http://[::ffff:8.8.8.8]", "http://[::8.8.8.8]"]) expect(isLanHost(host(u)), u).toBe(false);
  });
});
