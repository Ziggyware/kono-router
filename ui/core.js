"use strict";
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const f = (n, d = 0) => Number.isFinite(n) ? n.toFixed(d) : "—";
const ms = (n) => !Number.isFinite(n) ? "—" : n >= 1000 ? (n / 1000).toFixed(2) + "s" : n.toFixed(0) + "ms";
const kfmt = (n) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
const store = {
  get(k, d = null) { try { const v = localStorage.getItem("nk." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("nk." + k, JSON.stringify(v)); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem("nk." + k); } catch { /* storage unavailable */ } },
};

let preferences = parsePreferences(store.get("preferences"));

// ---------- credentials (one-time migration from the legacy base64+cookie scheme) ----------
(function migrate() {
  if (store.get("creds")) return;
  const old = (k) => { try { const v = localStorage.getItem("enc_" + k); return v ? decodeURIComponent(atob(v)) : ""; } catch { return ""; } };
  const c = { url: old("router_url"), key: old("router_apikey"), admin: old("admin_secret") };
  if (c.url || c.key || c.admin) store.set("creds", c);
  for (const k of ["router_url", "router_apikey", "admin_secret"]) {
    try { localStorage.removeItem("enc_" + k); } catch { /* storage unavailable */ }
    document.cookie = `enc_${k}=; path=/; max-age=0; SameSite=Strict`; // secrets must not ride on every request
  }
})();
const ORIGIN = /^https?:/.test(location.protocol) ? location.origin : "https://kono-router.onrender.com";
const creds = () => { const c = store.get("creds", {}); return { url: (c.url || ORIGIN).replace(/\/+$/, ""), key: c.key || "", admin: c.admin || "" }; };
// A saved Router URL that dies at the network level (stale host, wrong
// scheme, mixed content) must not wedge every request with the browser's
// bare "Failed to fetch". Remember which URL failed and finish requests
// against the origin serving this page instead — keyed by the URL string,
// so editing it in Connection settings re-arms the original target.
let forceOriginFor = "";
const apiBase = () => (forceOriginFor === creds().url ? ORIGIN : creds().url);
const hostOf = (u) => { try { return new URL(u).host || u; } catch { return String(u); } };
const originOf = (u) => { try { const x = new URL(u); return x.origin && x.origin !== "null" ? x.origin : u; } catch { return String(u); } };
const isNetFail = (err) => err instanceof TypeError && err.name !== "AbortError";
// fetch() rejected before any response existed: only the network layer
// knows what happened, and its message alone names nothing actionable.
// Every failure carries a diag (ui/error-diag.js) and its message IS
// the call descriptor: purpose, method, path, what came back, cause.
function diagError(diag, kind) {
  const e = new Error(konoDescribeCall(diag));
  e.kind = kind || diag.cause || "http";
  e.status = diag.status || 0;
  e.diag = diag;
  if (diag.retryAfterSec) e.retryAfterSec = diag.retryAfterSec;
  if (diag.code) e.code = diag.code;
  return e;
}
function netErr(err, url, base = {}) {
  const diag = { ...base, path: base.path || konoSafePath(url), host: hostOf(url),
    status: 0, shape: "none", cause: "network",
    explanation: `cannot reach ${originOf(url)} (${err.message}) — check the Router URL in settings or that the server is running` };
  const e = diagError(diag, "network");
  e.cause = err;
  return e;
}
// HTTP failure with machine-readable cause: status + kind so callers
// can retry transient host states and phrase the next step.
function httpErr(res, diag) {
  const ra = Number(res?.headers?.get?.("retry-after"));
  if (Number.isFinite(ra) && ra > 0 && !diag.retryAfterSec) diag.retryAfterSec = ra;
  const [cause] = konoCauseFor(diag);
  diag.cause = diag.cause || cause;
  const kind = diag.cause === "auth" ? "auth"
    : diag.cause === "rate-limit" ? "rate-limit"
    : diag.cause === "host-restart" ? "host-restart"
    : diag.shape === "html" ? "html"
    : ["gzip", "truncated-json", "empty", "wrong-shape", "text", "binary"].includes(diag.shape) ? "non-json"
    : "http";
  return diagError(diag, kind);
}
const isTransientHostErr = (err) =>
  ["host-restart", "rate-limit", "network"].includes(err?.kind) ||
  // Cache-shape failures on a GET are retryable: the retry bypasses
  // the browser cache (cache:"reload"), which is where a 304/empty/
  // gzip-mislabeled body usually lives (tools unreadable-200).
  ["gzip-mislabeled", "empty-body", "truncated"].includes(err?.diag?.cause) ||
  [408, 425, 429, 500, 502, 503, 504].includes(err?.status);
// Raw fetch() sites outside req() (keepalive save, live tail): arm the same
// fallback as req() and return the decorated message for their failure note.
function netNote(err, url, base = {}) {
  if (!isNetFail(err)) return err.diag ? err.message : (err.message || "server unavailable");
  if (apiBase() !== ORIGIN) forceOriginFor = creds().url;
  return netErr(err, url, base).message;
}
// A per-chat session scopes files, memory, RAG, clipboard and conversation storage.
// New chat rotates the namespace; saved snapshots retain their original session.
const newSessionId = () => "chat-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
function sessionId() {
  let id = store.get("chat_session", "") || store.get("session_id", "");
  if (!id) id = newSessionId();
  store.set("chat_session", id);
  return id;
}
function headers(admin = false, json = true, sessionOverride = "") {
  const c = creds(), h = {};
  if (json) h["Content-Type"] = "application/json";
  if (c.key) h.Authorization = "Bearer " + c.key;
  if (admin && c.admin) h["x-admin-secret"] = c.admin;
  h["x-kono-session"] = sessionOverride || sessionId();
  return h;
}

// ---------- toast ----------
let toastT = 0;
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg; t.className = bad ? "no" : ""; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, bad ? (globalThis.konoTiming?.('timing_toast_error') ?? 6000) : (globalThis.konoTiming?.('timing_toast_success') ?? 3000));
}

// Client cache self-disable: a cache-shape failure (gzip/empty/
// truncated/wrong-shape body on a GET) disables the browser HTTP
// cache for that route for the session; later calls use
// cache:"no-store" and the retry proceeds without cache. Visible via
// toast + konoCacheStatus(); konoCacheReenable() or reload re-enables.
const clientCacheDisabled = new Map();
globalThis.konoCacheStatus = () => ({ disabled_routes: [...clientCacheDisabled.values()] });
globalThis.konoCacheReenable = (route) => route ? clientCacheDisabled.delete(route) : clientCacheDisabled.clear();
function disableClientCache(diag) {
  const route = diag.path.split("?")[0];
  if (clientCacheDisabled.has(route)) return;
  const info = { route, key: `${diag.method} ${diag.path}`, state: "served-from-cache-or-revalidated",
    status: diag.status, shape: diag.shape, bytes: diag.bytes, error: diag.cause, at: new Date().toISOString() };
  clientCacheDisabled.set(route, info);
  diag.cache = info;
  toast(`cache disabled for ${info.key} — served ${diag.shape}, ${diag.bytes ?? "?"} B, HTTP ${diag.status} (${diag.cause}); calling without cache, request continues`, true);
}
const serverCacheNoted = new Set();

// ---------- requests ----------
// opts.purpose: user's words for the call ("load tools"); inferred
// from method+path when absent. opts.expect: key name or predicate the
// parsed JSON must satisfy, else wrong-shape. opts.onRetry(diag):
// progress hook fired before each GET retry wait, diag carries
// attempt/maxAttempts/nextInMs for the descriptor.
// In-flight GET dedupe: identical concurrent GETs (boot fan-out,
// pollers landing together) join ONE network request instead of
// each running its own retry schedule against a restarting host.
const reqInflightGets = new Map();
async function req(path, opts = {}) {
  const dedupe = (opts.method ?? "GET") === "GET" && !opts.raw && !opts.signal && !opts.strict;
  if (!dedupe) return reqOnce(path, opts);
  const key = `${opts.admin ? "a" : ""} ${opts.session || ""} ${path}`;
  const hit = reqInflightGets.get(key);
  if (hit) return hit.then((d) => (d && typeof d === "object" ? structuredClone(d) : d));
  const run = reqOnce(path, opts);
  reqInflightGets.set(key, run);
  run.catch(() => {}).finally(() => { if (reqInflightGets.get(key) === run) reqInflightGets.delete(key); });
  return run;
}
async function reqOnce(path, { method = "GET", admin = false, body, signal, raw = false, strict = false, timeout = true, timeoutMs, purpose, expect, onRetry, retry = true, session = "" } = {}) {
  // strict (Connection settings' test) always probes the configured URL as-is,
  // even when a fallback is armed for normal traffic.
  const base = strict ? creds().url : apiBase();
  const abs = /^https?:/.test(path);
  const url = abs ? path : base + path;
  const payload = body === undefined ? undefined : JSON.stringify(body); // outside the try: a circular body is a bug, not a network failure
  const diagPath = konoSafePath(path);
  const diagBase = { purpose: purpose || konoPurposeFor(method, diagPath), method, path: diagPath, host: hostOf(url) };
  // Circuit breaker (ui/circuit-breaker.js): while the host is known
  // down (deploy restart / edge 429) fail fast locally — no request
  // is sent — carrying retryAfterSec so caller loops wait out the
  // cooldown instead of piling onto the edge. Exempt: strict probes
  // (connection test), absolute URLs (other hosts), lite health
  // (the recovery probe; its result still feeds the breaker below).
  const breaker = globalThis.konoBreaker;
  const breakerExempt = strict || abs || diagPath.startsWith("/health");
  let breakerProbe = false;
  if (breaker && !breakerExempt) {
    const gate = breaker.acquire();
    if (!gate.ok) {
      const waitSec = Math.max(1, Math.ceil(gate.waitMs / 1000));
      const diag = { ...diagBase, status: gate.status, shape: "none", cause: gate.cause || "host-restart",
        retryAfterSec: waitSec,
        explanation: gate.cause === "rate-limit"
          ? `host edge rate-limited earlier requests — backing off, no request sent; retry in ${waitSec}s`
          : `host restarting/unreachable — backing off, no request sent; retry in ${waitSec}s` };
      const e = diagError(diag, gate.cause === "rate-limit" ? "rate-limit" : gate.cause === "network" ? "network" : "host-restart");
      e.breakerOpen = true;
      throw e;
    }
    breakerProbe = gate.probe;
  }
  // Verdicts: router JSON (any status) or a non-transient answer
  // proves the host is up; network failure, HTML 502/503/504 and
  // any 429 are host-down and (re)open the breaker.
  const breakerVerdict = (status, shape, retryAfterSec) => {
    if (!breaker || abs) return;
    if (status === 429 || (shape === "html" && [502, 503, 504].includes(status)))
      breaker.noteFailure({ status, retryAfterSec });
    else breaker.noteSuccess();
  };
  if (timeout) {
    // Generic requests share the server run wall budget
    // (KONO_RUN_WALL_BUDGET_MS, 1800s by default): the browser must not
    // impose a shorter wall clock than the server allows. The old 120s
    // default killed long legitimate requests. This is a fixed constant, not
    // a setting — the old timeout preference is gone.
    // timeoutMs tightens it for calls that must answer quickly (workspace tool
    // calls share one serialized queue: one black-holed connection, e.g. a QUIC
    // idle timeout, would otherwise stall every later call for 30 minutes).
    const deadline = AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 1800 * 1000);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  }
  // GETs retry transient host states (cold-start proxy 502/503, edge 429,
  // network, cache-shape failures): ride it out with backoff,
  // Retry-After floored. Retries bypass the browser HTTP cache — a
  // revalidated 304/gzip variant must never be served twice.
  const retryableGet = method === "GET" && !raw && retry !== false;
  const GET_RETRY_BACKOFF_MS = [2000, 5000, 10000, 20000, 30000];
  const maxAttempts = retryableGet ? GET_RETRY_BACKOFF_MS.length + 1 : 1;
  const sleepBrief = (ms) => new Promise((ok, no) => { const id = setTimeout(ok, ms); signal?.addEventListener("abort", () => { clearTimeout(id); no(signal.reason); }, { once: true }); });
  const history = [];
  for (let attempt = 0; ; attempt++) {
  const t0 = performance.now();
  const hdrs = headers(admin, true, session);
  const headersPresent = { Authorization: "Authorization" in hdrs, "x-admin-secret": "x-admin-secret" in hdrs, "Content-Type": "Content-Type" in hdrs, "x-kono-session": "x-kono-session" in hdrs };
  try {
    let res;
    try {
      const cacheRoute = diagPath.split("?")[0];
      res = await fetch(url, { method, headers: hdrs, body: payload, signal,
        ...(clientCacheDisabled.has(cacheRoute) ? { cache: "no-store" } : attempt > 0 ? { cache: "reload" } : {}) });
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      // A custom Router URL that never answers would otherwise surface as the
      // browser's bare "Failed to fetch". Remember it and finish against the
      // origin serving this page; `strict` (Connection settings' test) probes
      // the configured URL as-is instead of falling back.
      if (isNetFail(err) && !strict && !abs && base !== ORIGIN) {
        const first = forceOriginFor !== creds().url; // concurrent boot requests all land here — toast once
        forceOriginFor = creds().url;
        const out = await reqOnce(path, { method, admin, body, signal, raw, timeout, timeoutMs, purpose, expect, onRetry, retry });
        if (first) toast(`Router URL ${hostOf(base)} unreachable — using ${ORIGIN} instead`);
        return out;
      }
      if (isNetFail(err) && breaker && !abs) breaker.noteFailure({ status: 0 });
      throw isNetFail(err)
        ? netErr(err, url, { ...diagBase, headersPresent, latencyMs: performance.now() - t0, attempt: attempt + 1, maxAttempts, history })
        : err;
    }
    if (strict && forceOriginFor === creds().url) forceOriginFor = ""; // configured URL answered — disarm the fallback
    if (res.headers?.get?.("x-kono-cache") === "disabled" && !serverCacheNoted.has(diagPath)) {
      serverCacheNoted.add(diagPath);
      toast(`server cache disabled for ${method} ${diagPath} — ${res.headers.get("x-kono-cache-error") || "cache error"} (key ${res.headers.get("x-kono-cache-key") || "?"}); served without cache`, true);
    }
    if (raw) {
      breakerVerdict(res.status, isHtmlResponse(res) ? "html" : "json",
        Number(res.headers?.get?.("retry-after")) || 0);
      return res;
    }
    // Read bytes, not text: shape classification (html / truncated /
    // empty / gzip-mislabeled) needs the first bytes, and a gzip body
    // served without Content-Encoding — the tools unreadable-200 —
    // can only be recovered from bytes.
    let bytes;
    if (typeof res.arrayBuffer === "function") bytes = new Uint8Array(await res.arrayBuffer());
    else bytes = konoEncodeUtf8(await res.text());
    const latencyMs = performance.now() - t0;
    const contentType = res.headers?.get?.("content-type") ?? "";
    let { shape, first } = konoClassifyShape(bytes, contentType);
    if (shape === "gzip" && typeof DecompressionStream === "function") {
      // Parser tolerance: mislabeled gzip (poisoned cache entry) is
      // still the router's JSON underneath — unwrap and continue.
      try {
        const plain = new Uint8Array(await new Response(
          new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
        bytes = plain;
        ({ shape, first } = konoClassifyShape(bytes, contentType));
        if (shape === "json") shape = "json (gzip recovered)";
      } catch { /* stays gzip; classified below */ }
    }
    const diag = { ...diagBase, headersPresent, status: res.status, shape, first,
      bytes: bytes.length, contentType, latencyMs, attempt: attempt + 1, maxAttempts, history };
    breakerVerdict(res.status, shape, Number(res.headers?.get?.("retry-after")) || 0);
    if (res.status === 204) return null;
    let data;
    try { data = JSON.parse(konoDecodeUtf8(bytes).replace(/^\uFEFF/, "")); }
    catch {
      // Non-JSON: host edge (deploy restart / spin-up), proxy page,
      // wrong URL, or cache-shape failure — never the router's own
      // error shape. Descriptor names shape + byte count + cause.
      throw httpErr(res, diag);
    }
    if (!res.ok) {
      // Router JSON error: {error:{message,code,cause,retryable,
      // retry_after}} (engine/router-errors.ts). Its words ride in
      // the descriptor; host-edge HTML never reaches this branch.
      const errObj = (data && typeof data === "object" && data.error && typeof data.error === "object") ? data.error : {};
      diag.routerJson = true;
      diag.code = errObj.code || data?.code || "";
      diag.retryable = errObj.retryable ?? data?.retryable;
      diag.retryAfterSec = errObj.retry_after ?? errObj.retry_after_sec ?? data?.retry_after;
      diag.routerMessage = cleanErrorText(errObj.message || (typeof data?.error === "string" ? data.error : ""));
      if (res.status === 413 && !diag.routerMessage) diag.routerMessage = "Request too large. Reduce attachments or conversation size and try again.";
      if (errObj.cause || data?.cause) diag.cause = errObj.cause || data.cause;
      throw httpErr(res, diag);
    }
    if (expect !== undefined) {
      const okShape = typeof expect === "function" ? expect(data)
        : data && typeof data === "object" && expect in data;
      if (!okShape) throw httpErr(res, { ...diag, shape: "wrong-shape" });
    }
    return data;
  } catch (err) {
    if (signal?.aborted) { if (breakerProbe) breaker?.releaseProbe(); throw signal.reason ?? err; }
    if (err?.diag && method === "GET" && ["gzip-mislabeled", "empty-body", "truncated", "wrong-shape"].includes(err.diag.cause))
      disableClientCache(err.diag);
    if (err?.diag) history.push({ attempt: attempt + 1, status: err.diag.status, shape: err.diag.shape,
      bytes: err.diag.bytes, latencyMs: err.diag.latencyMs, cause: err.diag.cause || err.kind });
    if (retryableGet && attempt < GET_RETRY_BACKOFF_MS.length && isTransientHostErr(err)) {
      // The failure just (re)opened the breaker: never retry sooner
      // than its cooldown, and if the cooldown is long stop here —
      // the next poll/user action retries after it, instead of every
      // concurrent GET waking together and re-piling the edge.
      const cooldownMs = breaker && !breakerExempt ? breaker.waitMs() : 0;
      if (cooldownMs > 30000) { if (err.diag) { err.diag.history = history; err.message = konoDescribeCall(err.diag); } throw err; }
      const jittered = GET_RETRY_BACKOFF_MS[attempt] * (0.75 + Math.random() * 0.5);
      const waitMs = Math.max(jittered, cooldownMs, Math.min(30000, (err.retryAfterSec || 0) * 1000));
      if (onRetry && err.diag) onRetry({ ...err.diag, nextInMs: waitMs, history: [...history] });
      await sleepBrief(waitMs);
      continue;
    }
    if (err?.diag) { err.diag.history = history; err.message = konoDescribeCall(err.diag); }
    throw isNetFail(err) ? netErr(err, url, diagBase) : err;
  }
  }
}
// Chat can run through long reasoning/tool rounds. Its deadline measures silence,
// not wall-clock duration; each response chunk (including keepalives) resets it.
// This wrapper never retries a timed-out request: tools may have side effects.
async function chatRequest(path, options = {}) {
  // Fixed 180s silence guard — not a setting, not an env var. Each chunk
  // (including keepalives) resets it; 180s of silence means the connection
  // stalled.
  const seconds = 180;
  const idle = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, idle.signal]) : idle.signal;
  const error = () => new DOMException(konoDescribeCall({ purpose: options.purpose, method: options.method || "POST", path: konoSafePath(path), status: 0, shape: "sse", latencyMs: seconds * 1000, cause: "timeout", explanation: "no data for 180 seconds (inactivity timeout); the connection may have stalled — retry to continue" }), "TimeoutError");
  let timer, closed = false;
  const arm = () => { clearTimeout(timer); if (!closed) timer = setTimeout(() => idle.abort(error()), seconds * 1000); };
  const finish = () => { closed = true; clearTimeout(timer); };
  arm();
  // Wire tap (user 2026-12-20): when options.wire is set, the request body
  // is recorded as it is sent and every response chunk is handed over the
  // moment it lands — the message's wire view displays each transmission
  // exactly once, live as it happens.
  options.wire?.sent(path, options.method || (options.body !== undefined ? "POST" : "GET"),
    options.body === undefined ? "" : (typeof options.body === "string" ? options.body : JSON.stringify(options.body)));
  let res;
  try { res = await req(path, { ...options, signal, raw: true, timeout: false }); }
  catch (err) { finish(); options.wire?.fail(err?.message || err); throw idle.signal.aborted ? idle.signal.reason : err; }
  options.wire?.status(res.status);
  if (!res.body) { finish(); options.wire?.done(); return res; }
  const reader = res.body.getReader();
  let streamController;
  const aborted = () => {
    const reason = signal.reason || new DOMException('Stopped', 'AbortError');
    finish();
    reader.cancel(reason).catch(() => {});
    try { streamController?.error(reason); } catch { /* already closed */ }
  };
  const cleanup = () => { finish(); signal.removeEventListener('abort', aborted); };
  const body = new ReadableStream({
    start(controller) {
      streamController = controller;
      if (signal.aborted) aborted(); else signal.addEventListener('abort', aborted, { once: true });
    },
    async pull(controller) {
      try {
        const result = await reader.read();
        if (closed) return;
        if (result.done) { options.wire?.done(); cleanup(); controller.close(); return; }
        arm(); options.wire?.chunk(result.value); controller.enqueue(result.value);
      } catch (err) { if (closed) return; cleanup(); options.wire?.fail(err?.message || err); controller.error(idle.signal.aborted ? idle.signal.reason : err); }
    },
    async cancel(reason) { cleanup(); await reader.cancel(reason); },
  });
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}
// True when a response is an HTML document (proxy login page, SPA fallback,
// tunnel error) rather than an API payload or SSE stream.
function isHtmlResponse(res) {
  const ct = (res?.headers?.get?.("content-type") ?? "").toLowerCase();
  return ct.includes("text/html") || ct.includes("application/xhtml+xml");
}
// Raw HTTP response status line + header block (never fenced code or prose).
function hasRawHttpHeaders(text) {
  const h = String(text ?? "").replace(/^\uFEFF/, "").trimStart();
  return /^HTTP\/\d(?:\.\d)?[ \t]+\d{3}\b/.test(h) && /\r?\n(?:[A-Za-z][A-Za-z0-9-]{1,60}[ \t]*:|\r?\n)/.test(h);
}
// Keeps error footers/toasts free of raw HTML markup and HTTP header dumps.
function cleanErrorText(msg, max = 240) {
  let s = String(msg ?? "").replace(/\r/g, "");
  s = s.replace(/^(?:HTTP\/\d(?:\.\d)?[ \t]+\d{3}[^\n]*\n)?(?:[A-Za-z][A-Za-z0-9-]{1,60}[ \t]*:[^\n]*\n){2,}\n?/, "");
  s = s.replace(/<[^>\n]{1,200}>/g, " ").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (/^<!doctype\b|^<\/?(?:html|head|body)\b/i.test(s)) return "";
  return s.slice(0, max);
}

// One SSE block = {data, comment, event, id}; works for chat streams and
// the live trace tail. LF, CRLF and CR line endings all parse (spec);
// a trailing complete block at EOF is flushed instead of dropped; the
// frame buffer is capped so a peer that never sends a blank line cannot
// grow memory without bound.
async function* sse(res, signal) {
  const SSE_MAX_FRAME_CHARS = 8 * 1024 * 1024;
  const rd = res.body.pipeThrough(new TextDecoderStream()).getReader();
  const abort = () => { void rd.cancel().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  let buf = "";
  const parseBlock = (block) => {
    const lines = block.split(/\r\n|\n|\r/);
    const field = (name) => lines.filter((l) => l.startsWith(name + ":")).map((l) => l.slice(name.length + 1).replace(/^ /, ""));
    return {
      data: field("data").join("\n"),
      comment: lines.filter((l) => l.startsWith(":")).map((l) => l.slice(1).trim()).join(" "),
      event: field("event").at(-1) ?? "",
      id: field("id").at(-1) ?? "",
    };
  };
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await rd.read();
      if (done) break;
      buf += value;
      if (buf.charCodeAt(0) === 0xfeff) buf = buf.slice(1);
      for (;;) {
        const boundary = /\r\n\r\n|\n\n|\r\r/.exec(buf);
        if (!boundary) break;
        const block = buf.slice(0, boundary.index);
        buf = buf.slice(boundary.index + boundary[0].length);
        const frame = parseBlock(block);
        yield frame;
        if (frame.data === "[DONE]") return;
      }
      if (buf.length > SSE_MAX_FRAME_CHARS) throw new Error("Chat stream frame exceeded the 8 MiB limit; the response may be incomplete. Retry if needed.");
    }
    if (buf.trim()) {
      const frame = parseBlock(buf);
      if (frame.data || frame.comment) yield frame;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await rd.cancel().catch(() => {});
    rd.releaseLock();
  }
}
