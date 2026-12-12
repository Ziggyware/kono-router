// ---- chat persistence -------------------------------------------------------
// The stored copy is trimmed: reasoning traces, oversized tool results and
// tool-call arguments (whole file contents ride in fs_write calls) are what
// used to blow the localStorage quota and silently end saving — the old
// saveConv swallowed the failure and its fallback dropped only images. The
// router keeps the same trimmed copy per session (/v1/conversations), so a
// full browser store no longer means a lost chat.
const STORE_MARK = "…[trimmed for storage]";
const capStr = (s, n) => typeof s === "string" && s.length > n ? s.slice(0, n) + STORE_MARK : s;
function capToolArgs(args) {
  if (typeof args !== "string") return args;
  try {
    const o = JSON.parse(args);
    if (o && typeof o === "object" && !Array.isArray(o)) {
      let changed = false;
      for (const key of Object.keys(o)) if (typeof o[key] === "string" && o[key].length > 4000) { o[key] = capStr(o[key], 4000); changed = true; }
      return changed ? JSON.stringify(o) : args;
    }
  } catch { /* not JSON: cap the raw string below */ }
  return capStr(args, 4000);
}
// ---- timeline persistence (Packet P) ----------------------------------------
// The transcript timeline (System-activity phases + per-call tool timing)
// used to live only in `m._m.communications` / `m._m.executed`, which
// persistedConv() dropped — a reloaded or resumed conversation rendered an
// empty timeline and lost every per-call duration. Each message now also
// saves an optional `_m.timeline`, present only when the data exists:
//   { communications?: [{ label, seconds }...],        // as recorded, cap 200
//     executed?: [{ id, ms, ok, status, round? }...] } // TIMING ONLY
// Arguments and results are NOT duplicated here: they already persist via
// `tool_calls` (args, capped at 4000 chars) and `role:"tool"` messages
// (results, capped at 4000 chars), and the renderer joins timing to calls
// by `id`. `ms` is the router-measured value when the router ran the call;
// replayed/blocked/deduped calls carry the router's fake `ms: 0`, and calls
// the dashboard still has to answer never appear here (`ms` would be null
// — they live in `m.tool_calls` only). Nothing here replays or re-executes:
// restore only copies stored rows back onto `m._m` for the renderer.
//
// FALLBACK CONTRACT (for the renderer's Packet R): a loaded turn with NO
// persisted timeline degrades honestly — command rows are derived from
// `m.tool_calls` + `role:"tool"` messages with durations shown as "—",
// and no Thought rows are reconstructed (no gaps were stored). Durations
// are never invented. Per-entry open state is session-only (`tcOpen` etc.)
// and is deliberately NOT persisted. No redaction step exists anywhere in
// this pipeline; the timeline shows what `.tcalls` already shows.
// The server conversation store (`routes/conversations.ts`) holds the client
// payload verbatim — it validates only that each message has a string role
// — so `_m.timeline` passes through untouched, localStorage and server alike.
const TIMELINE_COMMUNICATIONS_CAP = 200;
/** Reduce live `k.executed` rows to a timing-only summary, one per call. */
function timelineExecutedSummary(executed) {
  if (!Array.isArray(executed) || !executed.length) return undefined;
  const out = [];
  for (const t of executed) {
    if (!t || typeof t !== "object") continue;
    const status = typeof t.status === "string" ? t.status : (t.ok === false ? "failed" : "completed");
    const entry = {
      id: typeof t.id === "string" ? t.id : (typeof t.tool_call_id === "string" ? t.tool_call_id : ""),
      ms: typeof t.ms === "number" ? t.ms : null,
      ok: typeof t.ok === "boolean" ? t.ok : status !== "failed",
      status,
    };
    if (typeof t.round === "number" && Number.isFinite(t.round)) entry.round = t.round;
    out.push(entry);
  }
  return out.length ? out : undefined;
}
function timelineCommunications(communications) {
  if (!Array.isArray(communications) || !communications.length) return undefined;
  return communications.slice(0, TIMELINE_COMMUNICATIONS_CAP);
}
/** The `_m.timeline` to save for a message, or undefined when there is none. */
function timelineSummary(m) {
  const k = m?._m ?? {};
  // Live data wins per field; a previously persisted timeline is carried
  // forward when the live field is absent, so a load path that did not
  // hydrate (library open, file import) cannot silently drop the timeline
  // on the next save. Re-summarizing an already-summarized row is identical.
  const stored = k.timeline && typeof k.timeline === "object" ? k.timeline : null;
  const communications = timelineCommunications(k.communications) ?? timelineCommunications(stored?.communications);
  const executed = timelineExecutedSummary(k.executed) ?? timelineExecutedSummary(stored?.executed);
  if (!communications && !executed) return undefined;
  return { ...(communications ? { communications } : {}), ...(executed ? { executed } : {}) };
}
/** Copy a persisted `_m.timeline` back onto the live `m._m` the renderer reads. */
function restoreTimeline(m) {
  if (!m || typeof m !== "object") return m;
  const tl = m._m?.timeline;
  if (!tl || typeof tl !== "object") return m;
  if (m._m.communications === undefined && Array.isArray(tl.communications)) m._m.communications = tl.communications;
  if (m._m.executed === undefined && Array.isArray(tl.executed)) m._m.executed = tl.executed;
  return m;
}
function restoreTimelines(messages) {
  if (!Array.isArray(messages)) return messages;
  for (const m of messages) restoreTimeline(m);
  return messages;
}
// Boot: the local copy loaded by ui/chat.js (`store.get("chat", …)`) runs
// before this file evaluates, so hydrate its timelines now, before boot.js
// paints the thread. Server restore hydrates separately in restoreConvFromServer.
if (typeof conv !== "undefined" && conv && Array.isArray(conv.messages)) restoreTimelines(conv.messages);
// ---- end timeline persistence ----
function persistedConv(lean = false) {
  const savedAt = Date.now();
  conv.savedAt = savedAt;
  return {
    savedAt,
    messages: conv.messages.map((m) => {
      const o = { role: m.role };
      const capBody = (s) => lean && m.role === "assistant" ? capStr(s, 20000) : s;
      if (Array.isArray(m.content)) o.content = m.content.filter((b) => !lean || b.type !== "image_url").map((b) => b.type === "text" ? { ...b, text: capBody(b.text) } : b);
      else o.content = capBody(m.content);
      if (m.role === "tool") {
        if (typeof o.content === "string") o.content = capStr(o.content, 4000);
        if (m.tool_call_id) o.tool_call_id = m.tool_call_id;
        if (m.name) o.name = m.name;
      }
      if (m.tool_calls?.length) o.tool_calls = m.tool_calls.map((t) => ({ ...t, function: t.function ? { ...t.function, arguments: capToolArgs(t.function.arguments) } : t.function }));
      const created = messageCreated(m);
      const tl = timelineSummary(m);
      if (m._m && (m._m.trace || m._m.feedback || created !== null || tl)) o._m = { ...(created !== null ? { created } : {}), ...(m._m.trace ? { trace: m._m.trace } : {}), ...(m._m.feedback ? { feedback: m._m.feedback } : {}), ...(tl ? { timeline: tl } : {}) };
      return o;
    }),
  };
}
let convLocalOk = true;   // last local write result
let convServerOk = null;   // null until a server save attempt settles
let convSaveToastShown = false;
let convSaveError = "server unavailable";
let convPutTimer = 0;
function noteSaveState() {
  if (!convLocalOk && convServerOk === false && !convSaveToastShown) {
    convSaveToastShown = true;
    toast("chat could not be saved — local storage full and " + convSaveError, true);
  }
}
async function putConv(copy, keepalive = false) {
  try {
    const res = await fetch(apiBase() + "/v1/conversations/current", { method: "PUT", headers: headers(), body: JSON.stringify({ saved: copy.savedAt, messages: copy.messages }), ...(keepalive ? { keepalive: true } : {}) });
    if (!res.ok) throw new Error(res.status === 413 ? "server request too large (5 MB limit)" : "server unavailable");
    convServerOk = true;
  } catch (e) { convServerOk = false; convSaveError = netNote(e, apiBase() + "/v1/conversations/current"); noteSaveState(); }
}
function saveConv() {
  // Normalize the in-memory turn first: a conversation opened through a
  // path that assigns conv.messages directly (library open) still renders
  // its timeline, because the render that follows the save reads _m.
  restoreTimelines(conv.messages);
  const copy = persistedConv();
  convLocalOk = store.set("chat", copy);
  if (!convLocalOk) convLocalOk = store.set("chat", persistedConv(true));
  if (!convLocalOk) noteSaveState();
  clearTimeout(convPutTimer);
  convPutTimer = setTimeout(() => putConv(copy), (globalThis.konoTiming?.('timing_chat_persistence_1') ?? 600));
}
// A closing or hidden tab gets one last synchronous local write plus a
// keepalive PUT — the debounced save alone would die with the page.
function flushConv() {
  restoreTimelines(conv.messages);
  const copy = persistedConv();
  convLocalOk = store.set("chat", copy) || store.set("chat", persistedConv(true));
  if (!convLocalOk) noteSaveState();
  putConv(copy, true);
}
addEventListener("pagehide", flushConv);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushConv(); });
// Boot restore: the server copy wins when it is newer than the local one.
async function restoreConvFromServer() {
  const initialSession = sessionId();
  try {
    const d = await req("/v1/conversations/current");
    if (sessionId() !== initialSession || !d || !Array.isArray(d.messages) || typeof d.saved !== "number" || d.saved <= (conv.savedAt || 0)) return;
    conv.messages = restoreTimelines(d.messages);
    conv.savedAt = d.saved;
    store.set("chat", { savedAt: d.saved, messages: d.messages });
    renderThread(); updateModelHint();
    globalThis.wspKit?.onRestored?.();
  } catch { /* no server copy (404) or offline: the local chat stands */ }
}
const wire = (m) => {
  const o = { role: m.role, content: m.content };
  if (m.tool_calls?.length) o.tool_calls = m.tool_calls;
  if (m.tool_call_id) o.tool_call_id = m.tool_call_id;
  if (m.name) o.name = m.name;
  return o;
};
const textOf = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b.type === "text").map((b) => b.text).join("\n") : "";
// Router status notices (including ones saved before the degraded-history fix)
// are never model answers: keep them out of outgoing wire history while leaving
// the user's stored/exported record untouched.
const isRouterStatusMsg = (m) => m?.role === "assistant" && !m?.tool_calls?.length &&
  (m?._m?.degraded === true || /^\[kono-router\]\s+No upstream model endpoint returned a valid completion/.test(textOf(m?.content).trim()));
const wireHistory = (list) => {
  const partialToolIds = new Set(list.filter((m) => m._m?.partial).flatMap((m) => (m.tool_calls ?? []).map((t) => t.id)));
  return list.filter((m) => !isRouterStatusMsg(m) && !m._m?.partial && !(m.role === "tool" && partialToolIds.has(m.tool_call_id))).map(wire);
};

// Concise, actionable headline for a degraded turn (full cause stays in k.degradedNote).
function degradedHeadline(k) {
  const kind = k.failureKind ?? (/safety\/moderation|safety filter/i.test(k.degradedNote ?? "") ? "content_policy"
    : /rate limit|quota/i.test(k.degradedNote ?? "") ? "rate_limit"
    : /context window/i.test(k.degradedNote ?? "") ? "context_length" : "");
  const suffix = "nothing was added to chat history";
  if (kind === "content_policy") return `Blocked by an upstream safety filter — start a new chat or rephrase recent messages (${suffix}).`;
  if (kind === "context_length") return `Conversation exceeds available models' context window — start a new chat (${suffix}).`;
  if (kind === "rate_limit") return `Upstream free-tier rate limits reached${k.retryAfterSec ? ` · retry in ~${k.retryAfterSec}s` : ""} (${suffix}).`;
  if (kind === "auth") return `An upstream provider rejected its API key (${suffix}).`;
  if (kind === "credits") return `An upstream provider is out of credits / free allowance (${suffix}).`;
  return `Every upstream endpoint failed${k.attempts ? ` (${k.attempts} attempts)` : ""} — no answer was inserted into chat.`;
}

