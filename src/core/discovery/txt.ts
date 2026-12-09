export interface DiscoveryIdentity {
  baseUrl: string;
  slug: string;
  mosqueName: string;
}

const encoder = new TextEncoder();

/** Truncates only at Unicode code-point boundaries, with a byte limit for DNS-SD TXT records. */
export function truncateUtf8(value: string, maxBytes: number): string {
  let result = "";
  let size = 0;
  for (const character of value) {
    const bytes = encoder.encode(character).byteLength;
    if (size + bytes > maxBytes) break;
    result += character;
    size += bytes;
  }
  return result;
}

/** The public discovery payload. Device credentials deliberately are not accepted here. */
export function buildSadaDiscoveryTxt(identity: DiscoveryIdentity): Record<string, string> {
  return {
    v: "1",
    base: identity.baseUrl,
    slug: identity.slug,
    mosque: truncateUtf8(identity.mosqueName, 60),
  };
}
