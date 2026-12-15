/**
 * In-process response cache for expensive/repeated GETs.
 *
 * Why: /health recomputes five lane rankings, /v1/tools rebuilds a
 * 135 KB listing, /v1/models re-ranks — and the UI/dashboard/space poll
 * them. Serving a seconds-old snapshot costs ~zero CPU and, with the
 * bandwidth middleware's ETag/304 on top, ~zero outbound bytes.
 *
 * Auth scoping is law: the cache key includes a hash of the caller's
 * Authorization + x-admin-secret headers, so one caller's payload is
 * never served to another. Admin-only payloads only ever cache under
 * an admin caller's key.
 *
 * Invalidation: mutations bust entries immediately (bustResponseCache);
 * TTL is only the backstop. Stale entries serve while one background
 * refresh recomputes (stale-while-revalidate), so polls never wait on
 * rankings. SSE/chat/mutations are never cached (GET allowlist only).
 *
 * Self-disable (user 2026-12-14): any error during cache access — a
 * poisoned entry (gzip/empty/non-JSON body), an encoded refresh/store
 * body, a refresh exception — disables caching for that route (all
 * routes if >=3 fail: systemic), evicts its entries, and the request
 * proceeds WITHOUT cache so it still succeeds. The disable is visible:
 * X-Kono-Cache: disabled + X-Kono-Cache-Error headers, /health cache
 * status, and a cooldown after which the route re-probes once.
 * KONO_RESPONSE_CACHE=off is the operator kill-switch;
 * KONO_CACHE_COOLDOWN_MS sets the re-probe cooldown (default 5 min).
 */
import type { Context, Next } from "hono";
import { contentHash } from "./bandwidth.ts";
import { cacheAllowed } from "./memory-governor.ts";

interface Entry {
  body: Uint8Array;
  contentType: string;
  expiresAt: number;
  refreshing: boolean;
}

/** path -> TTL ms. Allowlist: only these GETs are ever cached. */
const TTL_MS: Record<string, number> = {
  "/health": 60_000,
  "/v1/models": 180_000,
  "/v1/tools": 120_000,
  "/v1/tools/disabled": 60_000,
  "/v1/rag/collections": 60_000,
  "/v1/providers/scoreboard": 60_000,
};

const cache = new Map<string, Entry>();
const MAX_ENTRIES = 32;
const MAX_BODY = 512 * 1024;
/** Total resident bytes cap (Dec 13 baseline audit: 128 x 512 KiB
 *  worst case was 64 MB on a 512 MB host). Oldest evicted first. */
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;
let cacheBytes = 0;
export function responseCacheBytes(): number { return cacheBytes; }
function evictForBytes(incoming: number): void {
  while (cacheBytes + incoming > MAX_TOTAL_BYTES && cache.size > 0) {
    const oldest = cache.keys().next().value as string;
    cacheBytes -= cache.get(oldest)?.body.length ?? 0;
    cache.delete(oldest);
  }
}

export const responseCacheStats = { hits: 0, misses: 0, stale: 0, bytesServed: 0, errors: 0, disabledFallbacks: 0 };

export interface CacheDisableInfo {
  route: string; key: string; state: "hit" | "miss" | "stale" | "store" | "refresh";
  ageMs: number | null; storedStatus: number; storedShape: string; storedBytes: number;
  error: string; at: string; until: string;
}
const disabledRoutes = new Map<string, CacheDisableInfo>();
let globalDisabled: CacheDisableInfo | null = null;
const cooldownMs = () => {
  const n = Number(Deno.env.get("KONO_CACHE_COOLDOWN_MS"));
  return Number.isFinite(n) && n >= 0 ? n : 5 * 60_000;
};
const envOff = () => (Deno.env.get("KONO_RESPONSE_CACHE") ?? "").toLowerCase() === "off";
export function responseCacheStatus() {
  const now = Date.now();
  for (const [route, info] of disabledRoutes) if (Date.parse(info.until) <= now) disabledRoutes.delete(route);
  if (globalDisabled && Date.parse(globalDisabled.until) <= now) globalDisabled = null;
  return {
    ...responseCacheStats,
    enabled: !envOff() && !globalDisabled,
    env_off: envOff(),
    global_disabled: globalDisabled,
    disabled_routes: [...disabledRoutes.values()],
    cooldown_ms: cooldownMs(),
    entries: cache.size,
    bytes: cacheBytes,
  };
}
function shapeOf(body: Uint8Array): string {
  if (body.length === 0) return "empty";
  if (body[0] === 0x1f && body[1] === 0x8b) return "gzip";
  const first = body.find((b) => b > 0x20);
  if (first === 0x3c) return "html";
  if (first === 0x7b || first === 0x5b) {
    const last = [...body].reverse().find((b) => b > 0x20);
    return last === 0x7d || last === 0x5d ? "json" : "truncated-json";
  }
  return "text/binary";
}
/** Null when the entry is servable identity JSON; else the error. */
function entryError(entry: Entry): string | null {
  const shape = shapeOf(entry.body);
  if (shape !== "json") return `stored body shape is ${shape}, not json`;
  if (!entry.contentType.includes("application/json")) return `stored content-type is ${entry.contentType}`;
  return null;
}
function disableCache(info: Omit<CacheDisableInfo, "at" | "until">): CacheDisableInfo {
  const full: CacheDisableInfo = { ...info, at: new Date().toISOString(),
    until: new Date(Date.now() + cooldownMs()).toISOString() };
  disabledRoutes.set(info.route, full);
  responseCacheStats.errors++;
  bustResponseCache(info.route);
  if (disabledRoutes.size >= 3 && !globalDisabled) {
    globalDisabled = { ...full, route: "*", error: `systemic: ${disabledRoutes.size} routes disabled (${info.error})` };
    cache.clear(); cacheBytes = 0;
  }
  console.error(`[response-cache] disabled ${full.route}: ${full.error} (key=${full.key} state=${full.state} shape=${full.storedShape} bytes=${full.storedBytes}) — serving uncached until ${full.until}`);
  return full;
}
function cacheDisabledFor(path: string): CacheDisableInfo | null {
  if (envOff()) return { route: path, key: "", state: "miss", ageMs: null, storedStatus: 0,
    storedShape: "none", storedBytes: 0, error: "KONO_RESPONSE_CACHE=off", at: "", until: "" };
  const now = Date.now();
  if (globalDisabled && Date.parse(globalDisabled.until) > now) return globalDisabled;
  const info = disabledRoutes.get(path);
  if (info && Date.parse(info.until) > now) return info;
  if (info) disabledRoutes.delete(path); // cooldown over: re-probe
  return null;
}
/** Test hook: poison every existing entry for a route in place. */
export function poisonResponseCacheForTest(route: string, body: Uint8Array): number {
  let n = 0;
  for (const [key, entry] of cache) {
    if (key.startsWith(route + "|") || key.startsWith(route + "?")) {
      cacheBytes += body.length - entry.body.length;
      entry.body = body; entry.expiresAt = Date.now() + 60_000; n++;
    }
  }
  return n;
}
export function resetResponseCacheForTest(): void {
  cache.clear(); cacheBytes = 0; disabledRoutes.clear(); globalDisabled = null;
}

/** Bust every entry whose path starts with `prefix` (mutation hook). */
export function bustResponseCache(prefix: string): void {
  for (const key of cache.keys()) {
    if (key.startsWith(prefix + "|") || key.startsWith(prefix + "?")) {
      cacheBytes -= cache.get(key)?.body.length ?? 0;
      cache.delete(key);
    }
  }
}

function cacheKey(c: Context): string {
  const auth = c.req.header("authorization") ?? "";
  const admin = c.req.header("x-admin-secret") ?? "";
  // Session scopes the /v1/tools payload (namespace + session block):
  // without it in the key, one session's listing serves another.
  const session = c.req.header("x-kono-session") ?? "";
  const caller = contentHash(new TextEncoder().encode(auth + "\0" + admin + "\0" + session));
  const url = new URL(c.req.url);
  return `${url.pathname}${url.search}|${caller}`;
}

export async function responseCacheMiddleware(c: Context, next: Next): Promise<void> {
  const ttl = c.req.method === "GET" ? TTL_MS[c.req.path] : undefined;
  if (!ttl || c.req.header("x-kono-cache-bypass") || !cacheAllowed()) return next(); // memory governor sheds cache under pressure

  const key = cacheKey(c);
  const disabled = cacheDisabledFor(c.req.path);
  if (disabled) {
    // Transparent fallback: call the method without cache; say so.
    responseCacheStats.disabledFallbacks++;
    await next();
    c.header("X-Kono-Cache", "disabled");
    c.header("X-Kono-Cache-Error", disabled.error.slice(0, 200));
    c.header("X-Kono-Cache-Key", key);
    return;
  }
  const entry = cache.get(key);
  const now = Date.now();
  if (entry) {
    const bad = entryError(entry);
    if (bad) {
      const info = disableCache({ route: c.req.path, key,
        state: entry.expiresAt > now ? "hit" : "stale",
        ageMs: Math.max(0, now - (entry.expiresAt - ttl)), storedStatus: 200,
        storedShape: shapeOf(entry.body), storedBytes: entry.body.length, error: bad });
      responseCacheStats.disabledFallbacks++;
      await next(); // uncached: the request still succeeds
      c.header("X-Kono-Cache", "disabled");
      c.header("X-Kono-Cache-Error", info.error.slice(0, 200));
      c.header("X-Kono-Cache-Key", key);
      return;
    }
  }
  if (entry && entry.expiresAt > now) {
    responseCacheStats.hits++;
    responseCacheStats.bytesServed += entry.body.length;
    c.res = new Response(entry.body as BodyInit, {
      status: 200,
      headers: { "Content-Type": entry.contentType, "X-Kono-Cache": "hit" },
    });
    return;
  }
  if (entry && !entry.refreshing) {
    // Stale-while-revalidate: serve the snapshot now, refresh behind it.
    responseCacheStats.stale++;
    responseCacheStats.bytesServed += entry.body.length;
    entry.refreshing = true;
    void refresh(c, key, ttl).finally(() => {
      const e = cache.get(key);
      if (e) e.refreshing = false;
    });
    c.res = new Response(entry.body as BodyInit, {
      status: 200,
      headers: { "Content-Type": entry.contentType, "X-Kono-Cache": "stale" },
    });
    return;
  }
  if (entry) { // refresh already in flight; serve stale meanwhile
    responseCacheStats.stale++;
    c.res = new Response(entry.body as BodyInit, {
      status: 200,
      headers: { "Content-Type": entry.contentType, "X-Kono-Cache": "stale" },
    });
    return;
  }

  responseCacheStats.misses++;
  await next();
  await store(c, key, ttl);
}

let fetcher: ((req: Request) => Promise<Response>) | null = null;
/** main.ts registers the app fetch so stale entries truly refresh. */
export function setCacheFetcher(fn: (req: Request) => Promise<Response>): void {
  fetcher = fn;
}

async function refresh(c: Context, key: string, ttl: number): Promise<void> {
  const entry = cache.get(key);
  if (!fetcher) {
    if (entry && Date.now() > entry.expiresAt + ttl) {
      cacheBytes -= entry.body.length;
      cache.delete(key);
    }
    return;
  }
  try {
    const headers = new Headers(c.req.raw.headers);
    headers.set("x-kono-cache-bypass", "1");
    // NEVER forward the browser's Accept-Encoding / conditional
    // headers into the internal refresh: the fetcher runs the full
    // middleware stack, so bandwidth would gzip the body and this
    // cache would store gzip bytes labeled application/json. The
    // next hit then served gzip without Content-Encoding (or
    // double-gzipped) — the tools "unreadable response (HTTP 200)"
    // on the second load. If-None-Match likewise could 304 the
    // refresh and freeze the stale entry.
    headers.delete("accept-encoding");
    headers.delete("if-none-match");
    headers.delete("if-modified-since");
    const res = await fetcher(new Request(c.req.url, { headers }));
    if (res.status !== 200) return;
    const route = new URL(c.req.url).pathname;
    if (res.headers.get("content-encoding")) {
      disableCache({ route, key, state: "refresh", ageMs: null, storedStatus: res.status,
        storedShape: "gzip", storedBytes: 0, error: "refresh returned content-encoding body; refusing to cache encoded bytes as identity JSON" });
      return;
    }
    const body = new Uint8Array(await res.arrayBuffer());
    if (shapeOf(body) !== "json") {
      disableCache({ route, key, state: "refresh", ageMs: null, storedStatus: res.status,
        storedShape: shapeOf(body), storedBytes: body.length, error: `refresh body shape is ${shapeOf(body)}, not json` });
      return;
    }
    if (body.length > MAX_BODY) return;
    cacheBytes -= cache.get(key)?.body.length ?? 0;
    evictForBytes(body.length);
    cacheBytes += body.length;
    cache.set(key, {
      body,
      contentType: res.headers.get("content-type") ?? "application/json",
      expiresAt: Date.now() + ttl,
      refreshing: false,
    });
  } catch (e) {
    disableCache({ route: new URL(c.req.url).pathname, key, state: "refresh", ageMs: null,
      storedStatus: 0, storedShape: "none", storedBytes: entry?.body.length ?? 0,
      error: `refresh threw: ${e instanceof Error ? e.message : String(e)}` });
  }
}

async function store(c: Context, key: string, ttl: number): Promise<void> {
  const res = c.res;
  if (!res || res.status !== 200 || !res.body) return;
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return;
  const route = c.req.path;
  if (res.headers.get("content-encoding")) {
    disableCache({ route, key, state: "store", ageMs: null, storedStatus: res.status,
      storedShape: "gzip", storedBytes: 0, error: "handler body arrived content-encoded; refusing to cache encoded bytes as identity JSON" });
    return;
  }
  const body = new Uint8Array(await res.clone().arrayBuffer());
  if (body.length > MAX_BODY) return;
  if (shapeOf(body) !== "json") {
    disableCache({ route, key, state: "store", ageMs: null, storedStatus: res.status,
      storedShape: shapeOf(body), storedBytes: body.length, error: `handler body shape is ${shapeOf(body)}, not json` });
    return;
  }
  if (cache.size >= MAX_ENTRIES) { cache.clear(); cacheBytes = 0; }
  cacheBytes -= cache.get(key)?.body.length ?? 0;
  evictForBytes(body.length);
  cacheBytes += body.length;
  cache.set(key, {
    body,
    contentType,
    expiresAt: Date.now() + ttl,
    refreshing: false,
  });
}
