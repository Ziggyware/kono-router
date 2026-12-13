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
  return path === "/health" || path === "/v1/models" || path === "/v1/tools";
}

function compressible(contentType: string): boolean {
  return contentType.startsWith("text/") ||
    contentType.includes("application/json") ||
    contentType.includes("javascript") ||
    contentType.includes("image/svg+xml");
}

const gzipCache = new Map<string, Uint8Array>();
const GZIP_CACHE_MAX = 256;

async function gzipBytes(etag: string, bytes: Uint8Array): Promise<Uint8Array> {
  const hit = gzipCache.get(etag);
  if (hit) return hit;
  const stream = new Blob([bytes as BlobPart]).stream()
    .pipeThrough(new CompressionStream("gzip"));
  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  if (gzipCache.size >= GZIP_CACHE_MAX) gzipCache.clear();
  gzipCache.set(etag, out);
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
    const etag = etagFor(bytes);
    headers.set("etag", etag);
    const versioned = path.startsWith("/ui/") && c.req.query("v") === contentHash(bytes);
    c.header(
      "Cache-Control",
      versioned
        ? "public, max-age=31536000, immutable"
        : staticPath
        ? "no-cache"
        : "private, no-cache",
    );
    c.header("ETag", etag);
    const inm = c.req.header("if-none-match");
    if (inm && inm.split(",").map((s) => s.trim()).includes(etag)) {
      headers.delete("content-type");
      c.res = new Response(null, { status: 304, headers });
      return;
    }
    if (wantsGzip && bytes.length >= 1024) {
      const gz = await gzipBytes(etag, bytes);
      c.header("Content-Encoding", "gzip");
      c.header("Vary", "Accept-Encoding");
      c.header("Content-Length", String(gz.length));
      c.res = new Response(gz as BodyInit, { status: res.status, headers });
      return;
    }
    c.res = new Response(bytes as BodyInit, { status: res.status, headers });
    return;
  }

  if (wantsGzip && bytes.length >= 1024) {
    const gz = await gzipBytes(etagFor(bytes), bytes);
    c.header("Content-Encoding", "gzip");
    c.header("Vary", "Accept-Encoding");
    c.header("Content-Length", String(gz.length));
    c.res = new Response(gz as BodyInit, { status: res.status, headers });
  }
}
