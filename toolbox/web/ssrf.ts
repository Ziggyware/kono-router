/** Web toolbox (SSRF-safe fetch, readable extraction, keyless search) — see toolbox/web/*.ts. */

import { truncate } from "../util.ts";

export const UA = "kono-router-toolbox/2 (+https://github.com/Ziggyware/kono-router)";
export const MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CACHE_MS = 15 * 60_000;

// --- SSRF guard -------------------------------------------------------------

const PRIVATE_V4 = [
  /^0\./, /^10\./, /^127\./, /^169\.254\./, /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

export function privateAddress(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h === "metadata.google.internal") return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return PRIVATE_V4.some((re) => re.test(h));
  if (h.includes(":")) {
    if (h === "::1" || h === "::" || h.startsWith("fe80") || h.startsWith("fc") || h.startsWith("fd")) return true;
    const mapped = h.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return privateAddress(mapped[1]);
  }
  return false;
}

export async function guard(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid URL: ${truncate(raw, 120)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`refusing non-HTTP protocol ${url.protocol}`);
  if (privateAddress(url.hostname)) throw new Error(`refusing private address ${url.hostname}`);
  try {
    const [a, aaaa] = await Promise.allSettled([
      Deno.resolveDns(url.hostname, "A"),
      Deno.resolveDns(url.hostname, "AAAA"),
    ]);
    const addresses = [...(a.status === "fulfilled" ? a.value : []), ...(aaaa.status === "fulfilled" ? aaaa.value : [])];
    for (const addr of addresses) if (privateAddress(addr)) throw new Error(`refusing ${url.hostname}: resolves to private ${addr}`);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("refusing")) throw err;
    // Resolver unavailable (Deploy, custom runtime): the literal check above still stands.
  }
  return url;
}
