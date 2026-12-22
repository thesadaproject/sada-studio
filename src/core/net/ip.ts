/** IP literals, and which hosts belong to the local network. Pure functions, no name resolution. */

export function ipv4Octets(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

/** The eight 16-bit groups of an IPv6 address (no brackets, no zone), or null when it is not one. */
export function ipv6Groups(host: string): number[] | null {
  let h = host;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (tail) {
    const o = ipv4Octets(tail[1]!);
    if (!o) return null;
    h = `${h.slice(0, -tail[1]!.length)}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":"));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill("0"), ...rest];
  const groups = all.map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : null;
}

/** 10/8, 172.16/12, 192.168/16, loopback, link-local and 0.0.0.0. */
function isLanIpv4([a, b, c, d]: number[]): boolean {
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 0 && b === 0 && c === 0 && d === 0)
  );
}

/**
 * True for a host of this computer or of the local network, the only ones reached over plain `http://`: a
 * self-hosted server has no certificate there. `localhost`, `*.local` and private IP literals; any other name is
 * public. Same rule as the Android receiver (`BaseUrlValidator.isPrivateHost`).
 * Takes a `URL.hostname` (brackets around IPv6 allowed).
 */
export function isLanHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".local")) return true;
  const v4 = ipv4Octets(h);
  if (v4) return isLanIpv4(v4);
  const g = h.includes(":") ? ipv6Groups(h) : null;
  if (!g) return false;
  const [g0, , , , , g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  if (g.slice(0, 5).every((x) => x === 0) && g5 === 0xffff) return isLanIpv4([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255]);
  if (g.slice(0, 7).every((x) => x === 0)) return g7 <= 1; // :: and ::1
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0;
}
