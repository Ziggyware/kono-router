/**
 * Outbound-bandwidth cuts (Render Hobby: 5 GB/mo or services spin down).
 *
 * One middleware, three cuts:
 *  1. gzip for compressible non-streaming bodies >= 1 KiB. SSE
 *     (text/event-stream) is never touched — chat streaming stays
 *     unbuffered. Deno's CompressionStream has no brotli; gzip it is.
 *  2. ETag + If-None-Match -> 304 for static assets and cacheable JSON
 *     GETs, so repeat loads cost ~200 B instead of the full body.
 *  3. Cache-Control: version-stamped /ui/* assets (?v=<content hash>,
 *     stamped into index.html by routes/pages.ts) are immutable for a
 *     year — a deploy changes the hash, hence the URL. Everything else
 *     revalidates (no-cache), so deploys are never masked by stale UI.
 *
 * Gzipped static bodies are memoized by ETag (bounded), so repeat
 * requests skip recompression.
 */
import type { Context, Next } from "hono";

/** FNV-1a 32-bit over bytes, hex. Content identity, not security. */
export function contentHash(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function etagFor(bytes: Uint8Array): string {
  return `W/"${bytes.length.toString(16)}-${contentHash(bytes)}"`;
}

const STATIC_PATHS = new Set([
  "/",
  "/docs",
  "/openapi.json",
  "/CHANGES.md",
  "/component-map.json",
  "/pricing",
  "/forge-docs",
]);

function isStaticPath(path: string): boolean {
  return STATIC_PATHS.has(path) || path.startsWith("/ui/");
}

/** JSON GETs whose bodies repeat enough for 304s to pay. */
function isCacheableJson(path: string): boolean {
  return path === "/health" || path === "/v1/models" || path === "/v1/tools" || path === "/v1/providers/scoreboard";
}

function compressible(contentType: string): boolean {
  return contentType.startsWith("text/") ||
    contentType.includes("application/json") ||
    contentType.includes("javascript") ||
    contentType.includes("image/svg+xml");
}

const gzipCache = new Map<string, Uint8Array>();
const GZIP_CACHE_MAX = 64;
/** Byte cap, not just entry count: 256 entries of dynamic JSON was
 *  an unbounded-bytes cache on a 512 MB host. Oldest evicted first. */
const GZIP_CACHE_MAX_BYTES = 2 * 1024 * 1024;
let gzipCacheBytes = 0;
export function gzipCacheStats(): { entries: number; bytes: number } {
  return { entries: gzipCache.size, bytes: gzipCacheBytes };
}

async function gzipBytes(etag: string, bytes: Uint8Array): Promise<Uint8Array> {
  const hit = gzipCache.get(etag);
  if (hit) return hit;
  const stream = new Blob([bytes as BlobPart]).stream()
    .pipeThrough(new CompressionStream("gzip"));
  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  if (out.length <= GZIP_CACHE_MAX_BYTES) {
    while ((gzipCacheBytes + out.length > GZIP_CACHE_MAX_BYTES || gzipCache.size >= GZIP_CACHE_MAX) && gzipCache.size > 0) {
      const oldest = gzipCache.keys().next().value as string;
      gzipCacheBytes -= gzipCache.get(oldest)?.length ?? 0;
      gzipCache.delete(oldest);
    }
    gzipCache.set(etag, out);
    gzipCacheBytes += out.length;
  }
  return out;
}

export async function bandwidthMiddleware(c: Context, next: Next): Promise<void> {
  await next();
  const res = c.res;
  if (!res || !res.body) return;
  const method = c.req.method;
  if (method !== "GET" && method !== "HEAD") {
    // Non-GET JSON (chat non-stream, tool execute, RAG search) still
    // gzips; no ETag games on mutations.
    if (res.status !== 200) return;
  } else if (res.status !== 200) {
    return;
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) return; // SSE: hands off
  if (res.headers.get("content-encoding")) return;
  if (!compressible(contentType)) return;

  const path = c.req.path;
  const staticPath = isStaticPath(path);
  const cacheable = method === "GET" && (staticPath || isCacheableJson(path));
  const wantsGzip = /\bgzip\b/.test(c.req.header("accept-encoding") ?? "");

  // Nothing to do: small dynamic JSON without gzip support still needs
  // the body read to know its size — only read when a cut can apply.
  if (!wantsGzip && !cacheable) return;

  const bytes = new Uint8Array(await res.clone().arrayBuffer());
  const headers = new Headers(res.headers);
  headers.delete("content-length");

  if (cacheable) {
    // The payload varies by encoding AND by caller (auth/admin/session
    // scope /v1/tools): declare all of it on EVERY variant (identity,
    // gzip, 304) or a browser cache can replay the wrong variant —
    // e.g. a gzip body without its Content-Encoding on revalidation.
    headers.set("vary", "Accept-Encoding, Authorization, x-admin-secret, x-kono-session");
    c.header("Vary", "Accept-Encoding, Authorization, x-admin-secret, x-kono-session");
    const alreadyGzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
    // Distinct ETag per encoding: one ETag for gzip+identity lets a
    // conditional request 304 against the wrong stored variant.
    const etag = wantsGzip && bytes.length >= 1024 ? etagFor(bytes).replace(/"$/, '-gz"') : etagFor(bytes);
    headers.set("etag", etag);
    const versioned = path.startsWith("/ui/") && c.req.query("v") === contentHash(bytes);
    c.header(
      "Cache-Control",
      versioned
        ? "public, max-age=31536000, immutable"
        : staticPath
        ? "no-cache"
        : "private, max-age=15, must-revalidate",
    );
    c.header("ETag", etag);
    const inm = c.req.header("if-none-match");
    if (!alreadyGzip && inm && inm.split(",").map((s) => s.trim()).includes(etag)) {
      headers.delete("content-type");
      c.res = new Response(null, { status: 304, headers });
      return;
    }
    if (alreadyGzip) {
      // Defense in depth: gzip bytes labeled as plain JSON (a cache
      // entry poisoned before the refresh fix) get their true
      // Content-Encoding instead of a second gzip layer.
      headers.set("content-encoding", "gzip");
      headers.set("content-length", String(bytes.length));
      c.header("Content-Encoding", "gzip");
      c.header("Content-Length", String(bytes.length));
      c.res = new Response(bytes as BodyInit, { status: res.status, headers });
      return;
    }
    if (wantsGzip && bytes.length >= 1024) {
      const gz = await gzipBytes(etag, bytes);
      headers.set("content-encoding", "gzip");
      headers.set("content-length", String(gz.length));
      c.header("Content-Encoding", "gzip");
      c.header("Content-Length", String(gz.length));
      c.res = new Response(gz as BodyInit, { status: res.status, headers });
      return;
    }
    c.res = new Response(bytes as BodyInit, { status: res.status, headers });
    return;
  }

  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    headers.set("content-encoding", "gzip");
    c.header("Content-Encoding", "gzip");
    c.header("Content-Length", String(bytes.length));
    c.res = new Response(bytes as BodyInit, { status: res.status, headers });
    return;
  }
  if (wantsGzip && bytes.length >= 1024) {
    const gz = await gzipBytes(etagFor(bytes), bytes);
    headers.set("content-encoding", "gzip");
    headers.set("vary", "Accept-Encoding");
    c.header("Content-Encoding", "gzip");
    c.header("Vary", "Accept-Encoding");
    c.header("Content-Length", String(gz.length));
    c.res = new Response(gz as BodyInit, { status: res.status, headers });
  }
}
