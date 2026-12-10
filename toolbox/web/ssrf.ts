/** Web toolbox (SSRF-safe fetch, readable extraction, keyless search) — see toolbox/web/*.ts. */

import { truncate } from "../util.ts";

export const UA =
  "kono-router-toolbox/2 (+https://github.com/Ziggyware/kono-router)";
export const MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CACHE_MS = 15 * 60_000;

// --- SSRF guard -------------------------------------------------------------

const PRIVATE_V4 = [
  /^0\./,
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

function ipv6Parts(host: string): number[] | null {
  let address = host.split("%", 1)[0];
  const mappedV4 = address.match(/(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mappedV4) {
    const octets = mappedV4[1].split(".").map(Number);
    if (octets.some((octet) => octet < 0 || octet > 255)) return null;
    const prefix = address.slice(0, -mappedV4[1].length);
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    address = `${prefix}${high}:${low}`;
  }

  const split = address.indexOf("::");
  let parts: string[];
  if (split >= 0) {
    const left = address.slice(0, split).split(":").filter(Boolean);
    const right = address.slice(split + 2).split(":").filter(Boolean);
    const zeros = 8 - left.length - right.length;
    if (zeros < 1) return null;
    parts = [...left, ...Array(zeros).fill("0"), ...right];
  } else {
    parts = address.split(":");
  }
  if (
    parts.length !== 8 || parts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))
  ) return null;
  return parts.map((part) => parseInt(part, 16));
}

export function privateAddress(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
  if (!h) return true;
  if (
    h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") ||
    h.endsWith(".internal") || h === "metadata.google.internal"
  ) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    return PRIVATE_V4.some((re) => re.test(h));
  }
  if (h.includes(":")) {
    const parts = ipv6Parts(h);
    if (!parts) return true;
    if (parts.every((part) => part === 0)) return true; // ::/128
    if (parts.slice(0, 7).every((part) => part === 0) && parts[7] === 1) {
      return true; // ::1/128
    }
    if ((parts[0] & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
    if ((parts[0] & 0xffc0) === 0xfe80 || (parts[0] & 0xffc0) === 0xfec0) {
      return true; // link-local/site-local
    }
    if ((parts[0] & 0xff00) === 0xff00) return true; // multicast is never a web origin

    const mapped = parts.slice(0, 5).every((part) => part === 0) &&
      parts[5] === 0xffff;
    const compatible = parts.slice(0, 6).every((part) => part === 0);
    if (mapped || compatible) {
      const v4 = [
        parts[6] >> 8,
        parts[6] & 0xff,
        parts[7] >> 8,
        parts[7] & 0xff,
      ].join(".");
      return privateAddress(v4);
    }
  }
  return false;
}

/** RFC 2606 reserves these TLDs: nothing can resolve under them, so a resolver
 *  round trip is pure latency — and a blackholed lookup stalls a tool call for
 *  tens of seconds before failing. The literal checks above stay authoritative. */
const RESERVED_TLD = /(?:^|\.)(?:test|invalid|example)$/i;

export async function guard(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid URL: ${truncate(raw, 120)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`refusing non-HTTP protocol ${url.protocol}`);
  }
  if (privateAddress(url.hostname)) {
    throw new Error(`refusing private address ${url.hostname}`);
  }
  if (RESERVED_TLD.test(url.hostname)) return url;
  try {
    const [a, aaaa] = await Promise.allSettled([
      Deno.resolveDns(url.hostname, "A"),
      Deno.resolveDns(url.hostname, "AAAA"),
    ]);
    const addresses = [
      ...(a.status === "fulfilled" ? a.value : []),
      ...(aaaa.status === "fulfilled" ? aaaa.value : []),
    ];
    for (const addr of addresses) {
      if (privateAddress(addr)) {
        throw new Error(
          `refusing ${url.hostname}: resolves to private ${addr}`,
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("refusing")) throw err;
    // Resolver unavailable (Deploy, custom runtime): the literal check above still stands.
  }
  return url;
}
