/** Bandwidth cuts: gzip, ETag/304, immutable versioned assets,
 *  response cache with auth-scoped keys. Render Hobby byte budget. */
import { Hono } from "hono";
import { bandwidthMiddleware, contentHash } from "../engine/bandwidth.ts";
import {
  bustResponseCache,
  responseCacheMiddleware,
  responseCacheStats,
} from "../engine/response-cache.ts";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function app() {
  const a = new Hono();
  a.use("*", bandwidthMiddleware);
  a.use("*", responseCacheMiddleware);
  a.get("/", (c) => c.html("<html>" + "x".repeat(5000) + "</html>"));
  a.get("/ui/:file", (c) =>
    new Response("console.log(1);" + "y".repeat(3000), {
      headers: { "Content-Type": "text/javascript", "Cache-Control": "no-cache" },
    }));
  a.get("/health", (c) => c.json({ ok: true, pad: "z".repeat(4000), n: Math.random() }));
  a.get("/stream", () =>
    new Response("data: hi\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    }));
  return a;
}

Deno.test("gzip shrinks compressible bodies, SSE untouched", async () => {
  const a = app();
  const raw = await a.request("http://x/");
  const rawLen = (await raw.arrayBuffer()).byteLength;
  const gz = await a.request("http://x/", { headers: { "accept-encoding": "gzip" } });
  assert(gz.headers.get("content-encoding") === "gzip", "gzip header");
  const gzLen = (await gz.arrayBuffer()).byteLength;
  assert(gzLen < rawLen / 4, `gzip ${gzLen} vs raw ${rawLen}`);
  const sse = await a.request("http://x/stream", { headers: { "accept-encoding": "gzip" } });
  assert(!sse.headers.get("content-encoding"), "SSE must not be compressed");
  assert((await sse.text()).includes("data: hi"), "SSE body intact");
});

Deno.test("ETag revalidation returns 304 with no body", async () => {
  const a = app();
  const first = await a.request("http://x/");
  const etag = first.headers.get("etag");
  assert(etag, "etag present");
  await first.arrayBuffer();
  const second = await a.request("http://x/", { headers: { "if-none-match": etag } });
  assert(second.status === 304, `expected 304 got ${second.status}`);
  assert((await second.arrayBuffer()).byteLength === 0, "304 body empty");
});

Deno.test("version-stamped ui asset is immutable, unstamped revalidates", async () => {
  const a = app();
  const body = "console.log(1);" + "y".repeat(3000);
  const stamp = contentHash(new TextEncoder().encode(body));
  const versioned = await a.request(`http://x/ui/a.js?v=${stamp}`);
  assert(
    (versioned.headers.get("cache-control") ?? "").includes("immutable"),
    "versioned asset immutable",
  );
  await versioned.arrayBuffer();
  const plain = await a.request("http://x/ui/a.js");
  assert(plain.headers.get("cache-control") === "no-cache", "unstamped revalidates");
  await plain.arrayBuffer();
  const wrong = await a.request("http://x/ui/a.js?v=deadbeef");
  assert(wrong.headers.get("cache-control") === "no-cache", "wrong stamp revalidates");
  await wrong.arrayBuffer();
});

Deno.test("response cache hits, auth-scoped keys, bust works", async () => {
  const a = app();
  bustResponseCache("/health");
  const hitsBefore = responseCacheStats.hits;
  const one = await (await a.request("http://x/health")).json();
  const two = await (await a.request("http://x/health")).json();
  assert(one.n === two.n, "second health served from cache");
  assert(responseCacheStats.hits > hitsBefore, "hit counted");
  const other = await (await a.request("http://x/health", {
    headers: { authorization: "Bearer someone-else" },
  })).json();
  assert(other.n !== one.n, "different caller never gets cached payload");
  bustResponseCache("/health");
  const three = await (await a.request("http://x/health")).json();
  assert(three.n !== one.n, "bust forces recompute");
});
