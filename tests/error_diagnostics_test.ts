// deno-lint-ignore-file no-explicit-any
/** Error diagnostics (user 2026-12-14): "the app is still erroring.
 *  output better information so that I understand the call that is
 *  making the error." Named after the two messages that prompted it:
 *   1. "tools: Router returned an unreadable response (HTTP 200)" —
 *      only on the SECOND load. Root cause reproduced here: the
 *      response-cache stale refresh forwarded the browser's
 *      Accept-Encoding into the internal fetch, stored the gzipped
 *      body labeled application/json, and the next hit served gzip
 *      bytes without Content-Encoding (or double-gzipped). Also:
 *      Vary was missing on identity/304 variants and one ETag served
 *      both encodings, so browser revalidation could replay the
 *      wrong variant.
 *   2. "Router/host returned HTTP 502 before generation; retrying
 *      send (1/8)…" — named neither call, shape, latency, nor cause.
 *  Every error/retry message is now a call descriptor
 *  (ui/error-diag.js) and router errors are shaped JSON
 *  {code, cause, retryable, retry_after?} (engine/router-errors.ts). */
import { Hono } from "hono";
import { bandwidthMiddleware } from "../engine/bandwidth.ts";
import {
  bustResponseCache,
  poisonResponseCacheForTest,
  resetResponseCacheForTest,
  responseCacheMiddleware,
  responseCacheStatus,
  setCacheFetcher,
} from "../engine/response-cache.ts";
import { routerErrorBody, routerErrorMiddleware } from "../engine/router-errors.ts";
import { loadJsdom } from "./jsdom_harness.ts";

const jsdom = loadJsdom();
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const test = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

function toolsApp() {
  const a = new Hono();
  a.use("*", routerErrorMiddleware);
  a.use("*", bandwidthMiddleware);
  a.use("*", responseCacheMiddleware);
  let n = 0;
  a.get("/v1/tools", (c) =>
    c.json({
      object: "list",
      n: ++n,
      data: Array.from({ length: 200 }, (_, i) => ({ name: "tool" + i, description: "x".repeat(80) })),
    }));
  a.get("/v1/boom", (c) => c.json({ error: { message: "kaput", provider_attempts: [1] } }, 502));
  a.get("/v1/text-err", (c) => c.text("plain failure", 404));
  setCacheFetcher(async (req) => a.fetch(req));
  return a;
}
const gunzip = async (b: Uint8Array) =>
  new Uint8Array(await new Response(
    new Blob([b as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer());
/** What the browser hands fetch(): unwrap Content-Encoding once. */
async function browserJson(a: Hono, path: string, headers: Record<string, string>) {
  const r = await a.request("http://x" + path, { headers });
  let bytes = new Uint8Array(await r.arrayBuffer());
  if (r.headers.get("content-encoding") === "gzip") bytes = await gunzip(bytes);
  return { r, bytes, json: JSON.parse(new TextDecoder().decode(bytes)) };
}

test("tools: unreadable response (HTTP 200) — second/third identical GET /v1/tools parses after stale refresh", async () => {
  const a = toolsApp();
  bustResponseCache("/v1/tools");
  const h = { "accept-encoding": "gzip, deflate, br", "x-admin-secret": "s", "x-kono-session": "chat-1" };
  const first = await browserJson(a, "/v1/tools?include_disabled=1", h);
  assert(first.json.data.length === 200, "first load parses");
  // Expire the entry: next load serves stale and fires the background
  // refresh that used to store gzipped bytes as identity JSON.
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000;
  try {
    const second = await browserJson(a, "/v1/tools?include_disabled=1", h);
    assert(second.json.data.length === 200, "second load (stale) parses");
    await new Promise((r) => setTimeout(r, 250)); // refresh lands
    const third = await browserJson(a, "/v1/tools?include_disabled=1", h);
    assert(third.r.headers.get("x-kono-cache") === "hit", "third load is the refreshed hit");
    assert(third.json.data.length === 200, "third load (refreshed hit) parses — no gzip poison");
    const identity = await browserJson(a, "/v1/tools?include_disabled=1",
      { "x-admin-secret": "s", "x-kono-session": "chat-1" });
    assert(identity.json.data.length === 200, "identity variant of refreshed entry is plain JSON");
  } finally {
    Date.now = realNow;
    bustResponseCache("/v1/tools");
  }
});

test("cache variants: Vary on identity+gzip+304, distinct ETags per encoding", async () => {
  const a = toolsApp();
  bustResponseCache("/v1/tools");
  const gz = await a.request("http://x/v1/tools", { headers: { "accept-encoding": "gzip" } });
  await gz.arrayBuffer();
  const id = await a.request("http://x/v1/tools");
  await id.arrayBuffer();
  for (const [label, r] of [["gzip", gz], ["identity", id]] as const) {
    const vary = r.headers.get("vary") ?? "";
    assert(vary.includes("Accept-Encoding") && vary.includes("Authorization") &&
      vary.includes("x-admin-secret") && vary.includes("x-kono-session"),
      `${label} Vary declares encoding+caller variance: ${vary}`);
  }
  assert(gz.headers.get("etag") !== id.headers.get("etag"), "gzip and identity ETags differ");
  const cond = await a.request("http://x/v1/tools", {
    headers: { "accept-encoding": "gzip", "if-none-match": gz.headers.get("etag")! },
  });
  assert(cond.status === 304, "conditional revalidates");
  assert((cond.headers.get("vary") ?? "").includes("Accept-Encoding"), "304 carries Vary");
  assert((await cond.arrayBuffer()).byteLength === 0, "304 body empty");
  bustResponseCache("/v1/tools");
});

test("router errors are shaped JSON {code,cause,retryable}; text errors converted, fields preserved", async () => {
  const a = toolsApp();
  const boom = await a.request("http://x/v1/boom");
  const bj = await boom.json();
  assert(bj.error.message === "kaput" && bj.error.code && bj.error.cause &&
    bj.error.retryable === true && bj.code === bj.error.code, `shaped: ${JSON.stringify(bj)}`);
  assert(Array.isArray(bj.error.provider_attempts), "handler fields preserved");
  const text = await a.request("http://x/v1/text-err");
  const tj = await text.json();
  assert(tj.error.message === "plain failure" && tj.error.code === "not_found" &&
    tj.error.retryable === false, `text converted: ${JSON.stringify(tj)}`);
  const body = routerErrorBody(429, "slow down", "", 7);
  assert(body.retry_after === 7 && body.error.retry_after === 7 && body.retryable, "retry_after shaped");
});

async function loadDiagCore(fetchFn: (url: string, opts: any) => Promise<any>) {
  const dom = new jsdom.JSDOM(`<!doctype html><body><nav></nav><div id="toast" hidden></div></body>`,
    { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  w.parsePreferences = () => ({});
  w.DecompressionStream = DecompressionStream;
  w.CompressionStream = CompressionStream;
  w.Response = Response;
  w.Blob = Blob;
  w.fetch = (url: string, opts: any) => fetchFn(String(url), opts ?? {});
  const diag = await Deno.readTextFile(new URL("../ui/error-diag.js", import.meta.url));
  const core = await Deno.readTextFile(new URL("../ui/core.js", import.meta.url));
  w.eval(diag + "\n" + core + "\nwindow.req = req; window.konoDescribeCall = konoDescribeCall;" +
    "\nwindow.konoClassifyShape = konoClassifyShape; window.konoDiagHtml = konoDiagHtml;");
  return w;
}
const respBytes = (status: number, bytes: Uint8Array, ct = "application/json") => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: (n: string) => n.toLowerCase() === "content-type" ? ct : null },
  arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  text: async () => new TextDecoder().decode(bytes),
});
const resp = (status: number, body: string, ct = "application/json") =>
  respBytes(status, new TextEncoder().encode(body), ct);

testUi("Router/host returned HTTP 502 before generation — descriptor names call, shape, latency, attempt, cause", async () => {
  const w = await loadDiagCore(async () => resp(502, "<!DOCTYPE html><title>502</title>", "text/html"));
  let err: any = null;
  try {
    await w.req("/v1/chat/completions", { method: "POST", body: { messages: [] }, purpose: "send message" });
  } catch (e) { err = e; }
  assert(err, "502 throws");
  assert(/^send message POST \/v1\/chat\/completions → 502 HTML, \d+ B \(\d+ms, attempt 1\/1\) — host-restart: host restarting \(deploy\)/.test(err.message),
    `descriptor format: ${err.message}`);
  assert(err.kind === "host-restart" && err.diag.shape === "html" && err.diag.bytes > 0, "diag facts");
  // The exact retry-line shape chat-complete progress() renders:
  const line = w.konoDescribeCall({ purpose: "send message", method: "POST", path: "/v1/chat/completions",
    status: 502, shape: "html", bytes: 1234, latencyMs: 812, attempt: 1, maxAttempts: 8, nextInMs: 3000 });
  assert(line === "send message POST /v1/chat/completions → 502 HTML, 1.2 KB (812ms, attempt 1/8, next try in 3s) — host-restart: host restarting (deploy) — the host edge answered with an HTML page before the router; generation never started, safe to retry",
    `retry descriptor: ${line}`);
});

testUi("shape classification: html / truncated / empty / gzip / wrong-shape named with byte count", async () => {
  const w = await loadDiagCore(async () => resp(200, "{}"));
  const enc = (s: string) => new TextEncoder().encode(s);
  assert(w.konoClassifyShape(enc("<html>x"), "text/html").shape === "html");
  assert(w.konoClassifyShape(enc('{"data": [1,'), "application/json").shape === "truncated-json");
  assert(w.konoClassifyShape(enc(""), "application/json").shape === "empty");
  assert(w.konoClassifyShape(new Uint8Array([0x1f, 0x8b, 8, 0]), "application/json").shape === "gzip");
  // wrong-shape through req expect:
  const w2 = await loadDiagCore(async () => resp(200, JSON.stringify({ nope: true })));
  let err: any = null;
  try { await w2.req("/v1/tools?include_disabled=1", { admin: true, expect: "data" }); } catch (e) { err = e; }
  assert(err && /load tools GET \/v1\/tools\?include_disabled=1 → 200 WRONG-SHAPE/.test(err.message),
    `wrong-shape descriptor: ${err?.message}`);
});

testUi("tools unreadable-200 tolerance: gzip-mislabeled body recovered; empty/304 refetched with cache reload", async () => {
  const payload = JSON.stringify({ data: [{ name: "calculate" }] });
  const gz = new Uint8Array(await new Response(
    new Blob([payload]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  const w = await loadDiagCore(async () => respBytes(200, gz)); // gzip bytes, no Content-Encoding
  const d = await w.req("/v1/tools?include_disabled=1", { admin: true, expect: "data" });
  assert(d.data[0].name === "calculate", "mislabeled gzip recovered as JSON");

  let calls = 0;
  const caches: string[] = [];
  const w2 = await loadDiagCore(async (_url, opts) => {
    calls++; caches.push(opts.cache ?? "default");
    return calls === 1 ? respBytes(304, new Uint8Array(0)) : resp(200, payload);
  });
  const d2 = await w2.req("/v1/tools?include_disabled=1", { admin: true, expect: "data" });
  assert(d2.data.length === 1 && calls === 2, "304/empty body refetched, second parses");
  assert(caches[1] === "no-store", `retry bypasses browser cache (route self-disabled): ${caches}`);
});

testUi("router JSON error vs host-edge HTML are distinguished in the descriptor", async () => {
  const w = await loadDiagCore(async () =>
    resp(401, JSON.stringify(routerErrorBody(401, "bad key", "unauthorized"))));
  let err: any = null;
  try { await w.req("/v1/models", { purpose: "test API key" }); } catch (e) { err = e; }
  assert(err && /test API key GET \/v1\/models → 401 JSON/.test(err.message) &&
    /unauthorized: auth rejected/.test(err.message) && /bad key/.test(err.message),
    `router JSON descriptor: ${err?.message}`);
  assert(err.diag.code === "unauthorized" && err.diag.retryable === false, "code/retryable carried");
});

testUi("error row detail: expandable request/response/history + copy diagnostics, no secret values", async () => {
  const w = await loadDiagCore(async () => resp(200, "{}"));
  const diag = { purpose: "load tools", method: "GET", path: "/v1/tools?include_disabled=1",
    host: "router.test", status: 200, shape: "gzip", bytes: 43857, contentType: "application/json",
    first: "gzip magic 1f 8b", latencyMs: 812, attempt: 2, maxAttempts: 6,
    headersPresent: { Authorization: true, "x-admin-secret": true, "Content-Type": true, "x-kono-session": true },
    history: [{ attempt: 1, status: 200, shape: "gzip", bytes: 43857, latencyMs: 800, cause: "gzip-mislabeled" }] };
  w.document.body.innerHTML = `<div class="tp-empty">${w.konoDiagHtml(diag)}</div>`;
  const details = w.document.querySelector("details.error-diag");
  assert(details && details.querySelector("summary"), "expandable detail row");
  const text = details.querySelector("pre").textContent;
  assert(text.includes("GET /v1/tools?include_disabled=1") && text.includes("headers present: Authorization"),
    `request summary: ${text}`);
  assert(text.includes("attempt 1: 200 gzip") && text.includes("43857 bytes"), "history + size");
  let copied = "";
  Object.defineProperty(w.navigator, "clipboard", { value: { writeText: async (t: string) => { copied = t; } } });
  details.querySelector("[data-copy-diag]").click();
  await new Promise((r) => setTimeout(r, 20));
  assert(copied === text, "copy-diagnostics copies the paste-ready block");
  assert(!/Bearer|secret-value/.test(copied), "no secret values in diagnostics");
});

test("poisoned cache entry → error detected → cache disabled for route → uncached call succeeds → diagnostic shown", async () => {
  resetResponseCacheForTest();
  const a = toolsApp();
  const h = { "x-admin-secret": "s", "x-kono-session": "chat-9" };
  const first = await browserJson(a, "/v1/tools?include_disabled=1", h);
  assert(first.json.data.length === 200, "first load caches");
  const poisoned = poisonResponseCacheForTest("/v1/tools",
    new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3])); // gzip bytes labeled JSON
  assert(poisoned === 1, "entry poisoned");
  const second = await browserJson(a, "/v1/tools?include_disabled=1", h);
  assert(second.json.data.length === 200, "uncached fallback succeeds with real JSON");
  assert(second.r.headers.get("x-kono-cache") === "disabled", "fallback labeled disabled");
  assert((second.r.headers.get("x-kono-cache-error") ?? "").includes("gzip"),
    `diagnostic header: ${second.r.headers.get("x-kono-cache-error")}`);
  assert((second.r.headers.get("x-kono-cache-key") ?? "").includes("/v1/tools?include_disabled=1|"),
    "cache key shown (caller hashed, no secret)");
  const status = responseCacheStatus();
  assert(status.disabled_routes.some((d) => d.route === "/v1/tools" && d.storedShape === "gzip"),
    `status shows disabled route: ${JSON.stringify(status.disabled_routes)}`);
  const third = await browserJson(a, "/v1/tools?include_disabled=1", h);
  assert(third.json.data.length === 200 &&
    third.r.headers.get("x-kono-cache") === "disabled", "stays disabled during cooldown, still succeeds");
  resetResponseCacheForTest();
});

testUi("client cache self-disable: empty 200 → route disabled, retry uncached succeeds, diagnostic toasted", async () => {
  let calls = 0;
  const caches: string[] = [];
  const payload = JSON.stringify({ data: [{ name: "calculate" }] });
  const w = await loadDiagCore(async (_url, opts) => {
    calls++; caches.push(opts.cache ?? "default");
    return calls === 1 ? respBytes(200, new Uint8Array(0)) : resp(200, payload);
  });
  const d = await w.req("/v1/tools?include_disabled=1", { admin: true, expect: "data" });
  assert(d.data.length === 1, "retry without cache succeeds");
  const status = w.konoCacheStatus();
  assert(status.disabled_routes.some((r: any) => r.route === "/v1/tools" && r.shape === "empty"),
    `client status: ${JSON.stringify(status)}`);
  assert(w.document.querySelector("#toast").textContent.includes("cache disabled for GET /v1/tools"),
    `toast diagnostic: ${w.document.querySelector("#toast").textContent}`);
  await w.req("/v1/tools?include_disabled=1", { admin: true, expect: "data" });
  assert(caches.at(-1) === "no-store", `later calls bypass browser cache: ${caches}`);
});

testUi("tool error row shows name + parameters + raw response with status", async () => {
  const w = await loadDiagCore(async () => resp(200, "{}"));
  const read = (f: string) => Deno.readTextFile(new URL("../ui/" + f, import.meta.url));
  // One eval: const/function declarations don't persist across evals.
  w.eval([await read("error-diag.js"), await read("core.js"),
    await read("chat-render-tool-labels.js"), await read("chat-render-diff.js"),
    await read("chat-render-tools.js"),
    "window.toolRowHtml = toolRowHtml;"].join("\n"));
  const html = w.toolRowHtml({
    key: "k1", callId: "c1", name: "fs_read", request: JSON.stringify({ path: "secret.txt" }),
    response: JSON.stringify({ error: "ENOENT: no such file", code: "not_found" }),
    status: "failed", ok: false, running: false, pending: false,
    error: "ENOENT: no such file", code: "not_found", ms: 12,
  }, true, 4000, null);
  assert(html.includes("tool: fs_read"), "tool name shown");
  assert(html.includes("secret.txt"), "parameters shown");
  assert(html.includes("status: failed (not_found)"), "status + code shown");
  assert(html.includes("raw response:") && html.includes("ENOENT"), "raw response shown");
});
