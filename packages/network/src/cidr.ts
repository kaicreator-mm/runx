/**
 * Pure-TS IP helpers: IPv4 CIDR matching and IPv6 literal normalization.
 * No dependencies (§16.6 metadata blocking and §10.3 VPC-internal detection
 * both need exact, dependency-free IP semantics).
 */

/** Parse a dotted-quad IPv4 literal into a 32-bit unsigned int, or null. */
export function parseIpv4(value: string): number | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out = out * 256 + n;
  }
  return out >>> 0;
}

export function isIpv4Literal(value: string): boolean {
  return parseIpv4(value) !== null;
}

/**
 * Match an IPv4 literal against a CIDR range ("10.0.0.0/8"). Returns false
 * for malformed input — a classifier must never fail open on bad config.
 */
export function ipv4InCidr(ip: string, cidr: string): boolean {
  const slash = cidr.indexOf("/");
  if (slash < 0) return false;
  const net = parseIpv4(cidr.slice(0, slash));
  const addr = parseIpv4(ip);
  const prefix = Number(cidr.slice(slash + 1));
  if (net === null || addr === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return ((addr & mask) >>> 0) === ((net & mask) >>> 0);
}

export function isIpv6Literal(value: string): boolean {
  return normalizeIpv6(value) !== null;
}

/**
 * Canonicalize an IPv6 literal to RFC 5952 form (lowercase, longest zero-run
 * compressed with "::"). Returns null when the input is not a valid IPv6
 * literal. IPv4-mapped forms ("::ffff:1.2.3.4") are out of scope and rejected.
 */
export function normalizeIpv6(value: string): string | null {
  let addr = value.trim().toLowerCase();
  const zone = addr.indexOf("%");
  if (zone >= 0) addr = addr.slice(0, zone);
  if (!addr.includes(":") || addr.includes(".")) return null;

  let groups: string[];
  const dc = addr.indexOf("::");
  if (dc >= 0) {
    if (addr.indexOf("::", dc + 1) >= 0) return null; // more than one "::"
    const head = addr.slice(0, dc);
    const tail = addr.slice(dc + 2);
    const headGroups = head === "" ? [] : head.split(":");
    const tailGroups = tail === "" ? [] : tail.split(":");
    const fill = 8 - headGroups.length - tailGroups.length;
    if (fill < 0) return null;
    groups = [...headGroups, ...Array<string>(fill).fill("0"), ...tailGroups];
  } else {
    groups = addr.split(":");
  }
  if (groups.length !== 8) return null;

  const nums: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(parseInt(g, 16));
  }

  // RFC 5952: compress the longest run of >= 2 zero groups; leftmost wins ties.
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (nums[i] === 0) {
      if (curStart < 0) {
        curStart = i;
        curLen = 1;
      } else {
        curLen++;
      }
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  const hex = nums.map((n) => n.toString(16));
  if (bestLen >= 2 && bestStart >= 0) {
    const head = hex.slice(0, bestStart).join(":");
    const tail = hex.slice(bestStart + bestLen).join(":");
    return `${head}::${tail}`;
  }
  return hex.join(":");
}
