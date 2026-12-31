import { lookup } from 'dns/promises';
import { isIP } from 'net';

/**
 * SSRF guard for agent `web_fetch`.
 *
 * Only public http(s) destinations are allowed. Loopback, private, link-local
 * (including cloud metadata at 169.254.169.254), CGNAT and other reserved
 * ranges are rejected, for literal IPs and for every address a hostname resolves to.
 *
 * Residual risk: DNS can change between this check and the connection (DNS rebinding).
 * `web_fetch` also requires user approval, which is the primary control.
 */

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function isBlockedIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  return BLOCKED_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) === (ipv4ToInt(base) & mask);
  });
}

/** Expand an IPv6 address to eight 16-bit groups, or undefined if it cannot be parsed. */
function expandIpv6(ip: string): number[] | undefined {
  let text = ip.toLowerCase().split('%')[0];
  // Embedded IPv4 tail (::ffff:1.2.3.4)
  const v4Tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    if (isIP(v4Tail[1]) !== 4) return undefined;
    const n = ipv4ToInt(v4Tail[1]);
    text = text.slice(0, -v4Tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : undefined;
}

function isBlockedIpv6(ip: string): boolean {
  const g = expandIpv6(ip);
  if (!g) return true; // unparseable: fail closed
  const allZeroPrefix = g.slice(0, 5).every((x) => x === 0);
  if (allZeroPrefix && g[5] === 0xffff) {
    // IPv4-mapped (::ffff:a.b.c.d)
    return isBlockedIpv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if (g.slice(0, 7).every((x) => x === 0)) return true; // :: and ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true; // NAT64: could reach private v4
  return false;
}

/** True when the literal IP address is loopback, private, link-local, reserved or unparseable. */
export function isBlockedAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isBlockedIpv4(ip);
  if (kind === 6) return isBlockedIpv6(ip);
  return true;
}

/**
 * Synchronous checks that need no DNS: scheme, credentials, localhost names, IP literals.
 * Returns the parsed URL, or throws an Error with a user-readable reason.
 */
export function parseFetchUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Only http and https URLs are allowed (got ${url.protocol}).`);
  }
  if (url.username || url.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) throw new Error('URL has no host.');
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new Error('Requests to localhost are blocked.');
  }
  if (isIP(host) && isBlockedAddress(host)) {
    throw new Error(`Requests to private or reserved address ${host} are blocked.`);
  }
  return url;
}

/**
 * Full check including DNS resolution: every resolved address must be public.
 */
export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  const url = parseFetchUrl(raw);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!isIP(host)) {
    let addresses: Array<{ address: string }>;
    try {
      addresses = await lookup(host, { all: true });
    } catch (err) {
      throw new Error(`Could not resolve ${host}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (addresses.length === 0) throw new Error(`Could not resolve ${host}.`);
    const blocked = addresses.find((a) => isBlockedAddress(a.address));
    if (blocked) {
      throw new Error(`${host} resolves to private or reserved address ${blocked.address}; request blocked.`);
    }
  }
  return url;
}
