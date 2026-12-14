// ---- error diagnostics: every failed/retried call names itself ----
// User 2026-12-14: "the app is still erroring. output better information
// so that I understand the call that is making the error." The two
// messages that prompted this — "Router/host returned HTTP 502 before
// generation; retrying send (1/8)…" and "tools: Router returned an
// unreadable response (HTTP 200)" — named neither the call, nor what
// came back, nor what happens next. Every client error/retry/progress
// message now routes through konoDescribeCall():
//   <purpose> <METHOD> <path> → <status/shape, bytes> (<latency>,
//   attempt n/m, next try in Xs) — <cause class>: <plain explanation>
// Diagnostics never carry secret values: header presence only, body
// shape/first-bytes class only, query values for credential-like keys
// redacted. Loaded before ui/core.js; pure except the copy handler.
"use strict";

// Purpose words per route, so a message reads as the user's action
// ("load tools", "send message"), not just a URL. Explicit `purpose`
// options at call sites win over this table.
const KONO_PURPOSES = [
  [/^POST \/v1\/chat\/completions$/, "send message"],
  [/^POST \/v1\/chat\/runs\/[^/]+\/resume$/, "resume run"],
  [/^POST \/v1\/chat\/runs\/[^/]+\/patch-decision$/, "send patch decision"],
  [/^POST \/v1\/chat\/runs\/[^/]+\/question-answer$/, "send answer"],
  [/^GET \/v1\/chat\/runs/, "load runs"],
  [/^GET \/v1\/tools(\?|$)/, "load tools"],
  [/^POST \/v1\/tools\/execute$/, "run tool"],
  [/^POST \/v1\/tools\/forge$/, "forge tool"],
  [/^POST \/v1\/tools\/[^/]+\/(enable|disable)$/, "toggle tool"],
  [/^GET \/v1\/tools\/speciation$/, "load tool evolution"],
  [/^GET \/health/, "check router health"],
  [/^GET \/v1\/models$/, "load models"],
  [/^GET \/v1\/traces(\?|$)/, "load traces"],
  [/^GET \/v1\/traces\/live$/, "stream live traces"],
  [/^GET \/v1\/traces\//, "load trace"],
  [/^GET \/v1\/rag\/collections$/, "load RAG collections"],
  [/^POST \/v1\/rag\/backfill$/, "start RAG backfill"],
  [/^GET \/v1\/rag\/jobs/, "check RAG backfill"],
  [/^POST \/v1\/rag\/jobs\/[^/]+\/(pause|cancel|resume)$/, "control RAG backfill"],
  [/^POST \/v1\/rag\/search$/, "search RAG"],
  [/^POST \/v1\/rag\/index$/, "index into RAG"],
  [/^DELETE \/v1\/rag\/collections\//, "delete RAG collection"],
  [/^POST \/v1\/rag\/collections\/[^/]+\/reindex$/, "reindex RAG collection"],
  [/^POST \/v1\/admin\/password$/, "save admin password"],
  [/^GET \/v1\/admin\/password\/status$/, "check admin password"],
  [/^PUT \/v1\/conversations\/current$/, "save conversation"],
  [/^GET \/v1\/conversations/, "load conversations"],
  [/^POST \/v1\/images\/generations$/, "generate image"],
  [/^POST \/v1\/feedback$/, "send feedback"],
  [/^GET \/v1\/providers\/scoreboard/, "load provider scoreboard"],
  [/^GET \/v1\/storage\/status$/, "check storage"],
];
function konoPurposeFor(method, path) {
  const key = `${String(method || "GET").toUpperCase()} ${String(path || "")}`;
  for (const [re, words] of KONO_PURPOSES) if (re.test(key)) return words;
  return "call router";
}
// Path as shown to the user: origin stripped, credential-like query
// values redacted (a key must never ride into a toast or a paste).
function konoSafePath(path) {
  let p = String(path ?? "");
  try { const u = new URL(p, location.origin); p = u.pathname + u.search; } catch { /* already a path */ }
  return p.replace(/([?&][^=&#]*(?:key|token|secret|password|auth)[^=&#]*=)[^&#]*/gi, "$1<redacted>");
}
// UTF-8 encode/decode with fallbacks (jsdom/old engines lack the
// TextEncoder/TextDecoder globals; browsers have them).
function konoEncodeUtf8(text) {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text);
  const bin = unescape(encodeURIComponent(text));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function konoDecodeUtf8(bytes) {
  if (typeof TextDecoder !== "undefined") return new TextDecoder().decode(bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192)
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  try { return decodeURIComponent(escape(bin)); } catch { return bin; }
}
const konoBytesWords = (n) => !Number.isFinite(n) ? ""
  : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
const konoLatencyWords = (ms) => !Number.isFinite(ms) ? ""
  : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;

// What actually came back, from bytes + content-type — never the body
// itself. Shapes: json | html | gzip | truncated-json | empty |
// wrong-shape | sse | text | binary. `first` is a first-bytes CLASS
// ("starts {", "gzip magic 1f 8b"), safe to paste anywhere.
function konoClassifyShape(bytes, contentType = "") {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []);
  const ct = String(contentType).toLowerCase();
  if (b.length === 0) return { shape: "empty", first: "no bytes" };
  if (b[0] === 0x1f && b[1] === 0x8b) return { shape: "gzip", first: "gzip magic 1f 8b" };
  const head = konoDecodeUtf8(b.slice(0, 512)).replace(/^\uFEFF/, "");
  const t = head.trimStart();
  if (ct.includes("text/event-stream") || t.startsWith("data:") || t.startsWith(":"))
    return { shape: "sse", first: "starts data:" };
  if (t.startsWith("<")) return { shape: "html", first: /^<!doctype/i.test(t) ? "starts <!DOCTYPE" : "starts <" };
  if (t.startsWith("{") || t.startsWith("[")) {
    try { JSON.parse(konoDecodeUtf8(b).replace(/^\uFEFF/, "")); return { shape: "json", first: `starts ${t[0]}` }; }
    catch { return { shape: "truncated-json", first: `starts ${t[0]}, never closes` }; }
  }
  // Control bytes / replacement chars in the head = binary, not text.
  if (/[\x00-\x08\x0e-\x1f�]/.test(head)) return { shape: "binary", first: "binary bytes" };
  return { shape: "text", first: "plain text" };
}
// Shape from headers alone, for raw/streaming responses whose body the
// caller still owns (chat send): content-type + status, no body read.
function konoShapeFromHeaders(res) {
  const ct = (res?.headers?.get?.("content-type") ?? "").toLowerCase();
  if (res?.status === 304) return "empty";
  if (ct.includes("text/html") || ct.includes("application/xhtml+xml")) return "html";
  if (ct.includes("text/event-stream")) return "sse";
  if (ct.includes("application/json")) return "json";
  if (ct.startsWith("text/")) return "text";
  return ct ? ct.split(";")[0] : "unknown";
}

// Cause class + plain explanation. Distinguishes the router's own JSON
// error (it answered; code/message are its words) from host-edge HTML
// (the request never reached the router: deploy restart, spin-up,
// edge rate limit) — the fix differs, so the message must too.
function konoCauseFor({ status = 0, shape = "", code = "", routerJson = false } = {}) {
  if (status === 0) return ["network", "cannot reach the router — no response at all; check the Router URL in settings or that the server is running"];
  if (shape === "gzip") return ["gzip-mislabeled", "body is gzip bytes without a Content-Encoding header (stale/mislabeled cache entry), so it cannot be read as JSON"];
  if (status === 304 || (shape === "empty" && status >= 200 && status < 300))
    return ["empty-body", "router/cache answered with no body where JSON was expected (304 revalidation or empty cache entry)"];
  if (shape === "html" && [502, 503, 504].includes(status))
    return ["host-restart", "host restarting (deploy) — the host edge answered with an HTML page before the router; generation never started, safe to retry"];
  if (shape === "html" && status === 429)
    return ["rate-limit", "host edge rate-limited the request with an HTML page before the router answered; wait, then retry"];
  if (shape === "html" && status >= 200 && status < 300)
    return ["html-page", "a web page came back instead of the API — the Router URL likely points at a page, not the router; check Connection settings"];
  if (shape === "html") return ["html-page", "an HTML error page came back instead of router JSON — a proxy/host in front of the router answered, not the router itself"];
  if (shape === "truncated-json") return ["truncated", "JSON body was cut off mid-stream (connection dropped or host restarted while sending)"];
  if (shape === "wrong-shape") return ["wrong-shape", "JSON parsed but does not have the shape this call needs (stale cache entry or wrong endpoint answering)"];
  if ([401, 403].includes(status)) return ["auth", "auth rejected — check the API key / admin secret in Connection settings"];
  if (status === 429) return ["rate-limit", "rate limited by the router/host; wait, then retry"];
  if ([502, 503, 504].includes(status) && !routerJson)
    return ["host-restart", "host restarting (deploy) — no router JSON came back; the request likely never reached the router, safe to retry"];
  if (routerJson) return [code || "router-error", "the router itself answered with this error"];
  if (status >= 500) return ["router-error", "the router answered with a server error"];
  if (status >= 400) return ["rejected", "the router rejected the request"];
  return ["unreadable", "response could not be read as the expected JSON"];
}

// THE descriptor. Fields optional except purpose/method/path; absent
// facts are omitted, never invented.
function konoDescribeCall(d = {}) {
  const method = String(d.method || "GET").toUpperCase();
  const path = konoSafePath(d.path || "");
  const purpose = d.purpose || konoPurposeFor(method, path);
  const statusPart = d.status ? `${d.status}${d.shape ? " " + d.shape.toUpperCase() : ""}` : (d.shape ? d.shape.toUpperCase() : "no response");
  const bytesPart = Number.isFinite(d.bytes) ? `, ${konoBytesWords(d.bytes)}` : "";
  const paren = [
    konoLatencyWords(d.latencyMs),
    d.attempt ? `attempt ${d.attempt}${d.maxAttempts ? "/" + d.maxAttempts : ""}` : "",
    Number.isFinite(d.nextInMs) && d.nextInMs > 0 ? `next try in ${Math.max(1, Math.round(d.nextInMs / 1000))}s` : "",
  ].filter(Boolean).join(", ");
  const [cause, explanation] = d.cause
    ? [d.cause, d.explanation || konoCauseFor(d)[1]]
    : konoCauseFor(d);
  const routerWords = d.routerMessage ? `: ${d.routerMessage}` : "";
  return `${purpose} ${method} ${path} → ${statusPart}${bytesPart}${paren ? ` (${paren})` : ""} — ${cause}: ${explanation}${routerWords}`;
}

// Paste-ready diagnostics block for the expandable detail + copy
// button: request summary (headers present/absent, never values),
// response status/shape/size, attempt history.
function konoDiagText(diag = {}) {
  const lines = [konoDescribeCall(diag)];
  const h = diag.headersPresent ?? {};
  const present = Object.entries(h).filter(([, v]) => v).map(([k]) => k);
  const absent = Object.entries(h).filter(([, v]) => !v).map(([k]) => k);
  lines.push(`request: ${String(diag.method || "GET").toUpperCase()} ${konoSafePath(diag.path || "")}${diag.host ? ` @ ${diag.host}` : ""} (purpose: ${diag.purpose || konoPurposeFor(diag.method, diag.path)})`);
  if (present.length || absent.length)
    lines.push(`headers present: ${present.join(", ") || "none"}; absent: ${absent.join(", ") || "none"} (values never shown)`);
  lines.push(`response: ${diag.status || "none"} ${diag.shape || "unknown"}${Number.isFinite(diag.bytes) ? `, ${diag.bytes} bytes` : ""}${diag.contentType ? `, content-type ${diag.contentType}` : ""}${diag.first ? `, first bytes: ${diag.first}` : ""}${Number.isFinite(diag.latencyMs) ? `, ${konoLatencyWords(diag.latencyMs)}` : ""}`);
  if (diag.code) lines.push(`router code: ${diag.code}${diag.retryable !== undefined ? `, retryable: ${diag.retryable}` : ""}${diag.retryAfterSec ? `, retry_after: ${diag.retryAfterSec}s` : ""}`);
  for (const a of diag.history ?? [])
    lines.push(`attempt ${a.attempt}: ${a.status || "no response"} ${a.shape || ""}${Number.isFinite(a.bytes) ? ` ${a.bytes}B` : ""}${Number.isFinite(a.latencyMs) ? ` in ${konoLatencyWords(a.latencyMs)}` : ""}${a.cause ? ` (${a.cause})` : ""}`);
  lines.push(`at: ${diag.at ?? new Date().toISOString()}`);
  return lines.join("\n");
}
const konoDiagEsc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// Expandable detail for an error row + copy-diagnostics button.
function konoDiagHtml(diag) {
  if (!diag) return "";
  return `<details class="error-diag"><summary>call details</summary><pre>${konoDiagEsc(konoDiagText(diag))}</pre><button type="button" data-copy-diag>Copy diagnostics</button></details>`;
}
// One delegated handler serves every error row (chat, tools, toasts'
// detail blocks) without per-row wiring.
if (typeof document !== "undefined" && !globalThis.__konoDiagCopyWired) {
  globalThis.__konoDiagCopyWired = true;
  document.addEventListener("click", async (e) => {
    const btn = e.target?.closest?.("[data-copy-diag]");
    if (!btn) return;
    const text = btn.closest(".error-diag")?.querySelector("pre")?.textContent ?? "";
    try { await navigator.clipboard.writeText(text); btn.textContent = "Copied ✓"; }
    catch {
      const ta = document.createElement("textarea");
      ta.value = text; document.body.append(ta); ta.select();
      try { document.execCommand("copy"); btn.textContent = "Copied ✓"; }
      catch { btn.textContent = "Copy failed — select the text above"; }
      ta.remove();
    }
    setTimeout(() => { btn.textContent = "Copy diagnostics"; }, 2000);
  });
}
// Diag for a raw (streaming) response: headers only, body untouched.
function konoResponseDiag(purpose, method, path, res, extra = {}) {
  return { purpose, method, path, status: res?.status ?? 0,
    shape: res ? konoShapeFromHeaders(res) : "none",
    bytes: Number(res?.headers?.get?.("content-length")) || undefined, ...extra };
}
// Tool-call error display (user spec): tool name, tool parameters,
// raw response with status from the server — always all four.
function konoToolErrorText({ name, params, status, raw, error, code } = {}) {
  const pretty = (v) => {
    if (v === undefined || v === null || v === "") return "(none)";
    if (typeof v === "string") { try { return JSON.stringify(JSON.parse(v), null, 2); } catch { return v; } }
    try { return JSON.stringify(v, null, 2); } catch { return String(v); }
  };
  return [`tool: ${name || "(unknown)"}`,
    `status: ${status ?? "(no response)"}${code ? ` (${code})` : ""}`,
    `parameters:\n${pretty(params)}`,
    ...(error ? [`error: ${error}`] : []),
    `raw response:\n${pretty(raw)}`].join("\n");
}
