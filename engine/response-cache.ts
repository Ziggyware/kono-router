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
 */
import type { Context, Next } from "hono";
import { contentHash } from "./bandwidth.ts";

interface Entry {
  body: Uint8Array;
  contentType: string;
  expiresAt: number;
  refreshing: boolean;
}

/** path -> TTL ms. Allowlist: only these GETs are ever cached. */
const TTL_MS: Record<string, number> = {
  "/health": 30_000,
  "/v1/models": 60_000,
  "/v1/tools": 30_000,
  "/v1/tools/disabled": 15_000,
  "/v1/rag/collections": 15_000,
};

const cache = new Map<string, Entry>();
const MAX_ENTRIES = 128;
const MAX_BODY = 512 * 1024;
/** Total resident bytes cap (Dec 13 baseline audit: 128 x 512 KiB
 *  worst case was 64 MB on a 512 MB host). Oldest evicted first. */
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
let cacheBytes = 0;
export function responseCacheBytes(): number { return cacheBytes; }
function evictForBytes(incoming: number): void {
  while (cacheBytes + incoming > MAX_TOTAL_BYTES && cache.size > 0) {
    const oldest = cache.keys().next().value as string;
    cacheBytes -= cache.get(oldest)?.body.length ?? 0;
    cache.delete(oldest);
  }
}

export const responseCacheStats = { hits: 0, misses: 0, stale: 0, bytesServed: 0 };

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
  const caller = contentHash(new TextEncoder().encode(auth + "\0" + admin));
  const url = new URL(c.req.url);
  return `${url.pathname}${url.search}|${caller}`;
}

export async function responseCacheMiddleware(c: Context, next: Next): Promise<void> {
  const ttl = c.req.method === "GET" ? TTL_MS[c.req.path] : undefined;
  if (!ttl || c.req.header("x-kono-cache-bypass")) return next();

  const key = cacheKey(c);
  const entry = cache.get(key);
  const now = Date.now();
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
    const res = await fetcher(new Request(c.req.url, { headers }));
    if (res.status !== 200) return;
    const body = new Uint8Array(await res.arrayBuffer());
    if (body.length === 0 || body.length > MAX_BODY) return;
    cacheBytes -= cache.get(key)?.body.length ?? 0;
    evictForBytes(body.length);
    cacheBytes += body.length;
    cache.set(key, {
      body,
      contentType: res.headers.get("content-type") ?? "application/json",
      expiresAt: Date.now() + ttl,
      refreshing: false,
    });
  } catch { /* keep serving stale; next poll retries */ }
}

async function store(c: Context, key: string, ttl: number): Promise<void> {
  const res = c.res;
  if (!res || res.status !== 200 || !res.body) return;
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return;
  const body = new Uint8Array(await res.clone().arrayBuffer());
  if (body.length === 0 || body.length > MAX_BODY) return;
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
