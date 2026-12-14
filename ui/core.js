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
function netErr(err, url) {
  const e = new Error(`Cannot reach ${originOf(url)} (${err.message}) — check the Router URL in settings or that the server is running.`, { cause: err });
  e.kind = "network"; e.status = 0;
  return e;
}
// HTTP failure with machine-readable cause: status + kind
// (host-restart | rate-limit | auth | html | non-json | http) so
// callers can retry transient host states and phrase the next step.
function httpErr(res, message, kind = "http") {
  const e = new Error(message);
  e.status = res.status; e.kind = kind;
  const ra = Number(res.headers?.get?.("retry-after"));
  if (Number.isFinite(ra) && ra > 0) e.retryAfterSec = ra;
  return e;
}
const isTransientHostErr = (err) =>
  ["host-restart", "rate-limit", "network"].includes(err?.kind) ||
  [408, 425, 429, 500, 502, 503, 504].includes(err?.status);
// Raw fetch() sites outside req() (keepalive save, live tail): arm the same
// fallback as req() and return the decorated message for their failure note.
function netNote(err, url) {
  if (!isNetFail(err)) return err.message || "server unavailable";
  if (apiBase() !== ORIGIN) forceOriginFor = creds().url;
  return netErr(err, url).message;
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
function headers(admin = false, json = true) {
  const c = creds(), h = {};
  if (json) h["Content-Type"] = "application/json";
  if (c.key) h.Authorization = "Bearer " + c.key;
  if (admin && c.admin) h["x-admin-secret"] = c.admin;
  h["x-kono-session"] = sessionId();
  return h;
}

// ---------- toast ----------
let toastT = 0;
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg; t.className = bad ? "no" : ""; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, bad ? (globalThis.konoTiming?.('timing_toast_error') ?? 6000) : (globalThis.konoTiming?.('timing_toast_success') ?? 3000));
}

// ---------- requests ----------
async function req(path, { method = "GET", admin = false, body, signal, raw = false, strict = false, timeout = true } = {}) {
  // strict (Connection settings' test) always probes the configured URL as-is,
  // even when a fallback is armed for normal traffic.
  const base = strict ? creds().url : apiBase();
  const abs = /^https?:/.test(path);
  const url = abs ? path : base + path;
  const payload = body === undefined ? undefined : JSON.stringify(body); // outside the try: a circular body is a bug, not a network failure
  if (timeout) {
    // Generic requests share the server run wall budget
    // (KONO_RUN_WALL_BUDGET_MS, 1800s by default): the browser must not
    // impose a shorter wall clock than the server allows. The old 120s
    // default killed long legitimate requests. This is a fixed constant, not
    // a setting — the old timeout preference is gone.
    const deadline = AbortSignal.timeout(1800 * 1000);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  }
  // GETs retry transient host states (cold-start proxy 502/503, edge 429,
  // network): a 429/503 from the host in front of the router is never a
  // terminal answer here — ride it out with backoff, Retry-After floored.
  const retryableGet = method === "GET" && !raw;
  const GET_RETRY_BACKOFF_MS = [1000, 2000, 5000, 10000, 15000];
  const sleepBrief = (ms) => new Promise((ok, no) => { const id = setTimeout(ok, ms); signal?.addEventListener("abort", () => { clearTimeout(id); no(signal.reason); }, { once: true }); });
  for (let attempt = 0; ; attempt++) {
  try {
    let res;
    try {
      res = await fetch(url, { method, headers: headers(admin), body: payload, signal });
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      // A custom Router URL that never answers would otherwise surface as the
      // browser's bare "Failed to fetch". Remember it and finish against the
      // origin serving this page; `strict` (Connection settings' test) probes
      // the configured URL as-is instead of falling back.
      if (isNetFail(err) && !strict && !abs && base !== ORIGIN) {
        const first = forceOriginFor !== creds().url; // concurrent boot requests all land here — toast once
        forceOriginFor = creds().url;
        const out = await req(path, { method, admin, body, signal, raw, timeout });
        if (first) toast(`Router URL ${hostOf(base)} unreachable — using ${ORIGIN} instead`);
        return out;
      }
      throw isNetFail(err) ? netErr(err, url) : err;
    }
    if (strict && forceOriginFor === creds().url) forceOriginFor = ""; // configured URL answered — disarm the fallback
    if (raw) return res;
    const text = await res.text();
    if (res.status === 413) throw httpErr(res, "Request too large. Reduce attachments or conversation size and try again.");
    let data;
    try { data = JSON.parse(text); }
    catch {
      // A non-JSON body is the host edge (deploy restart / spin-up), a
      // proxy login page, or a wrong URL — never the router's own error
      // shape. Name the cause class; raw "Non-JSON response" tells the
      // user nothing actionable (2026-12-14 save & test 503).
      const html = text.trimStart().startsWith("<");
      if ([502, 503, 504].includes(res.status)) {
        throw httpErr(res, `Router unreachable (HTTP ${res.status}) after retries — the request never reached the router; check the Router URL in settings.`, "host-restart");
      }
      if (res.status === 429) throw httpErr(res, "Router unreachable (HTTP 429) after retries — the request never reached the router; check the Router URL in settings.", "rate-limit");
      throw httpErr(res, html
        ? "Router URL returned a web page, not the API — check the Router URL in settings."
        : `Router returned an unreadable response (HTTP ${res.status}) — retry; if it persists, check the Router URL.`,
      html ? "html" : "non-json");
    }
    if (!res.ok) {
      const msg = cleanErrorText(data?.error?.message);
      const kind = [401, 403].includes(res.status) ? "auth" : res.status === 429 ? "rate-limit"
        : [502, 503, 504].includes(res.status) ? "host-restart" : "http";
      throw httpErr(res, `${res.status} ${msg}`.trim(), kind);
    }
    return data;
  } catch (err) {
    if (signal?.aborted) throw signal.reason ?? err;
    if (retryableGet && attempt < GET_RETRY_BACKOFF_MS.length && isTransientHostErr(err)) {
      const waitMs = Math.max(GET_RETRY_BACKOFF_MS[attempt], Math.min(30000, (err.retryAfterSec || 0) * 1000));
      await sleepBrief(waitMs);
      continue;
    }
    throw isNetFail(err) ? netErr(err, url) : err;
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
  const error = () => new DOMException("Chat received no data for 180 seconds (inactivity timeout). The connection may have stalled — retry to continue.", "TimeoutError");
  let timer, closed = false;
  const arm = () => { clearTimeout(timer); if (!closed) timer = setTimeout(() => idle.abort(error()), seconds * 1000); };
  const finish = () => { closed = true; clearTimeout(timer); };
  arm();
  let res;
  try { res = await req(path, { ...options, signal, raw: true, timeout: false }); }
  catch (err) { finish(); throw idle.signal.aborted ? idle.signal.reason : err; }
  if (!res.body) { finish(); return res; }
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
        if (result.done) { cleanup(); controller.close(); return; }
        arm(); controller.enqueue(result.value);
      } catch (err) { if (closed) return; cleanup(); controller.error(idle.signal.aborted ? idle.signal.reason : err); }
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

// One SSE block = {data, comment}; works for chat streams and the live trace tail.
async function* sse(res, signal) {
  const rd = res.body.pipeThrough(new TextDecoderStream()).getReader();
  const abort = () => { void rd.cancel().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  let buf = "";
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await rd.read();
      if (done) break;
      // Normalize only after joining chunks: CR and LF may arrive separately.
      buf += value;
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(buf);
        if (!boundary) break;
        const block = buf.slice(0, boundary.index);
        buf = buf.slice(boundary.index + boundary[0].length);
        const lines = block.split(/\r?\n/);
        const data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
        const comment = lines.filter((l) => l.startsWith(":")).map((l) => l.slice(1).trim()).join(" ");
        yield { data, comment };
        if (data === "[DONE]") return;
      }
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await rd.cancel().catch(() => {});
    rd.releaseLock();
  }
}
