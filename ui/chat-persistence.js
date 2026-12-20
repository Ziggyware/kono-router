// ---- chat persistence -------------------------------------------------------
// The stored copy is trimmed: reasoning traces, oversized tool results and
// tool-call arguments (whole file contents ride in fs_write calls) are what
// used to blow the localStorage quota and silently end saving — the old
// saveConv swallowed the failure and its fallback dropped only images. The
// router keeps the same trimmed copy per session (/v1/conversations), so a
// full browser store no longer means a lost chat.
const STORE_MARK = "…[trimmed for storage]";
const capStr = (s, n) => typeof s === "string" && s.length > n ? s.slice(0, n) + STORE_MARK : s;
const FILE_TOOL_NAMES = new Set(["fs_read","read_file","cat","open_file","file_read","fs_write","write_file","save_file","create_file","fs_patch","edit_file"]);
function capToolArgs(args, name) {
  const cap = FILE_TOOL_NAMES.has(name) ? 262144 : 4000;
  if (typeof args !== "string") return args;
  try {
    const o = JSON.parse(args);
    if (o && typeof o === "object" && !Array.isArray(o)) {
      let changed = false;
      for (const key of Object.keys(o)) if (typeof o[key] === "string" && o[key].length > cap) { o[key] = capStr(o[key], cap); changed = true; }
      return changed ? JSON.stringify(o) : args;
    }
  } catch { /* not JSON: cap the raw string below */ }
  return capStr(args, cap);
}
// ---- timeline persistence (Packet P, full record Packet H) ----------------
// The transcript timeline used to live only in `m._m.communications` /
// `m._m.executed`, which persistedConv() dropped; Packet P persisted a
// TIMING-ONLY executed summary and relied on the renderer joining by id
// to `m.tool_calls` + `role:"tool"` messages. That join cannot work for
// router-executed rounds: those calls/results never enter the client
// conversation (only client-owned calls do), so saved rows rendered as
// generic "Call" with "(no arguments)" / "Response unavailable".
// Packet H persists the FULL display record per executed call:
//   { id, ms, ok, status, round?, name?, arguments?, result?,
//     result_truncated?, result_hidden?, error?, code?, thinking?,
//     thinking_truncated?, assistant_content?, assistant_truncated? }
// Text fields are capped (arguments via capToolArgs, result/thinking/
// interim at 4000 chars, error at 2000) with STORE_MARK / *_truncated
// markers — truncation is honest, never a silent drop of name/args/
// duration/error. `m.reasoning_content` (final-round thinking) also
// persists now, capped at 20000 chars; it used to be dropped entirely.
// Tasks/questions summaries keep their Packet A discipline below.
// Restore only copies stored rows back onto `m._m` for the renderer;
// nothing here replays or re-executes. Legacy timing-only rows still
// load: the renderer reconstructs what it can from tool_calls/tool
// messages and labels the rest honestly in one line.
// The server conversation store (`routes/conversations.ts`) holds the client
// payload verbatim — it validates only that each message has a string role
// — so `_m.timeline` passes through untouched, localStorage and server alike.
const TIMELINE_COMMUNICATIONS_CAP = 200;
const EXECUTED_TEXT_CAP = 4000;
const EXECUTED_ERROR_CAP = 2000;
/** Reduce live `k.executed` rows to the full persisted display record. */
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
    const name = typeof t.name === "string" && t.name ? t.name : (typeof t.tool === "string" && t.tool ? t.tool : "");
    if (name) entry.name = name;
    const args = t.arguments ?? t.function?.arguments;
    if (typeof args === "string") entry.arguments = capToolArgs(args, name);
    else if (args != null) { try { entry.arguments = capToolArgs(JSON.stringify(args), name); } catch { /* unserializable args: omit, renderer labels it */ } }
    if (typeof t.result === "string") {
      entry.result = capStr(t.result, FILE_TOOL_NAMES.has(name) ? 262144 : EXECUTED_TEXT_CAP);
      if (t.result_truncated || entry.result.length !== t.result.length) entry.result_truncated = true;
    } else if (t.result != null) {
      try { entry.result = capStr(JSON.stringify(t.result), FILE_TOOL_NAMES.has(name) ? 262144 : EXECUTED_TEXT_CAP); if (t.result_truncated) entry.result_truncated = true; } catch { /* omit */ }
    }
    if (t.result_hidden) entry.result_hidden = true;
    if (typeof t.error === "string" && t.error) entry.error = capStr(t.error, EXECUTED_ERROR_CAP);
    if (typeof t.code === "string" && t.code) entry.code = t.code;
    if (typeof t.parallel_batch === "string" && t.parallel_batch) entry.parallel_batch = t.parallel_batch;
    if (typeof t.parallel_size === "number" && t.parallel_size > 1) entry.parallel_size = t.parallel_size;
    if (typeof t.started_at === "number") entry.started_at = t.started_at;
    if (typeof t.ended_at === "number") entry.ended_at = t.ended_at;
    if (typeof t.thinking === "string" && t.thinking) {
      entry.thinking = capStr(t.thinking, EXECUTED_TEXT_CAP);
      if (t.thinking_truncated || entry.thinking.length !== t.thinking.length) entry.thinking_truncated = true;
    }
    if (typeof t.assistant_content === "string" && t.assistant_content) {
      entry.assistant_content = capStr(t.assistant_content, EXECUTED_TEXT_CAP);
      if (t.assistant_truncated || entry.assistant_content.length !== t.assistant_content.length) entry.assistant_truncated = true;
    }
    out.push(entry);
  }
  return out.length ? out : undefined;
}
function timelineCommunications(communications) {
  if (!Array.isArray(communications) || !communications.length) return undefined;
  return communications.slice(0, TIMELINE_COMMUNICATIONS_CAP);
}
// ---- tasks + questions summaries (Packet A) -------------------------------
// Same discipline as the timing summary above: only the short summary
// fields, caps enforced, over-long text truncated with STORE_MARK (capStr
// is idempotent, so re-summarizing a stored snapshot is byte-identical),
// entries with a missing id/title/text or an out-of-enum status are
// dropped rather than repaired with an invented value. `seq` defaults to
// the entry's source index when absent, so a first summary still has a
// stable order and the stored copy re-summarizes identically.
const TIMELINE_TASKS_CAP = 50;
const TIMELINE_QUESTIONS_CAP = 10;
const TASK_TITLE_CAP = 400;
const TASK_EVIDENCE_CAP = 4000;
const QUESTION_TEXT_CAP = 2000;
const QUESTION_OPTION_CAP = 200;
const QUESTION_OPTIONS_CAP = 8;
const QUESTION_ANSWER_CAP = 4000;
const TASK_STATUSES = new Set(["pending", "active", "blocked", "done", "cancelled"]);
const QUESTION_STATUSES = new Set(["open", "answered", "stale", "skipped"]);
function timelineTasksSummary(tasks) {
  if (!Array.isArray(tasks) || !tasks.length) return undefined;
  const out = [];
  // Granular boards (features + phase sub-tasks) carry more rows than a flat list.
  const cap = tasks.some((x) => x && typeof x === "object" && x.kind) ? TIMELINE_TASKS_CAP * 3 : TIMELINE_TASKS_CAP;
  for (let i = 0; i < tasks.length && out.length < cap; i++) {
    const t = tasks[i];
    if (!t || typeof t !== "object") continue;
    if (typeof t.id !== "string" || typeof t.title !== "string") continue;
    if (!TASK_STATUSES.has(t.status)) continue;
    const entry = {
      id: t.id,
      title: capStr(t.title, TASK_TITLE_CAP),
      status: t.status,
      seq: typeof t.seq === "number" && Number.isFinite(t.seq) ? t.seq : i,
    };
    if (typeof t.assignee === "string" && t.assignee) entry.assignee = capStr(t.assignee, 80);
    if (typeof t.evidence === "string") entry.evidence = capStr(t.evidence, TASK_EVIDENCE_CAP);
    if (typeof t.kind === "string" && /^(?:feature|scope|design|implement|test|complete)$/.test(t.kind)) entry.kind = t.kind;
    if (typeof t.parent === "string" && t.parent) entry.parent = capStr(t.parent, 200);
    if (typeof t.manualAt === "number" && Number.isFinite(t.manualAt)) entry.manualAt = t.manualAt;
    out.push(entry);
  }
  return out.length ? out : undefined;
}
function timelineQuestionsSummary(questions) {
  if (!Array.isArray(questions) || !questions.length) return undefined;
  const out = [];
  for (let i = 0; i < questions.length && out.length < TIMELINE_QUESTIONS_CAP; i++) {
    const q = questions[i];
    if (!q || typeof q !== "object") continue;
    if (typeof q.id !== "string" || typeof q.text !== "string") continue;
    if (!QUESTION_STATUSES.has(q.status)) continue;
    const entry = { id: q.id, text: capStr(q.text, QUESTION_TEXT_CAP) };
    if (Array.isArray(q.options)) {
      const opts = [];
      for (const o of q.options) {
        if (typeof o !== "string") continue;
        if (opts.length >= QUESTION_OPTIONS_CAP) break;
        opts.push(capStr(o, QUESTION_OPTION_CAP));
      }
      if (opts.length) entry.options = opts;
    }
    entry.status = q.status;
    if (typeof q.answer === "string") entry.answer = capStr(q.answer, QUESTION_ANSWER_CAP);
    entry.seq = typeof q.seq === "number" && Number.isFinite(q.seq) ? q.seq : i;
    if (typeof q.answerSeq === "number" && Number.isFinite(q.answerSeq)) entry.answerSeq = q.answerSeq;
    out.push(entry);
  }
  return out.length ? out : undefined;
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
  const tasks = timelineTasksSummary(k.tasks) ?? timelineTasksSummary(stored?.tasks);
  const questions = timelineQuestionsSummary(k.questions) ?? timelineQuestionsSummary(stored?.questions);
  if (!communications && !executed && !tasks && !questions) return undefined;
  return { ...(communications ? { communications } : {}), ...(executed ? { executed } : {}), ...(tasks ? { tasks } : {}), ...(questions ? { questions } : {}) };
}
/** Copy a persisted `_m.timeline` back onto the live `m._m` the renderer reads. */
function restoreTimeline(m) {
  if (!m || typeof m !== "object") return m;
  const tl = m._m?.timeline;
  if (!tl || typeof tl !== "object") return m;
  if (m._m.communications === undefined && Array.isArray(tl.communications)) m._m.communications = tl.communications;
  if (m._m.executed === undefined && Array.isArray(tl.executed)) m._m.executed = tl.executed;
  if (m._m.tasks === undefined && Array.isArray(tl.tasks)) m._m.tasks = tl.tasks;
  if (m._m.questions === undefined && Array.isArray(tl.questions)) m._m.questions = tl.questions;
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
function persistedConv(lean = false, cs = null) {
  const target = cs?.conv ?? conv;
  const savedAt = Date.now();
  target.savedAt = savedAt;
  return {
    savedAt,
    messages: target.messages.map((m) => {
      const o = { role: m.role };
      const capBody = (s) => lean && m.role === "assistant" ? capStr(s, 20000) : s;
      if (Array.isArray(m.content)) o.content = m.content.filter((b) => !lean || b.type !== "image_url").map((b) => b.type === "text" ? { ...b, text: capBody(b.text) } : b);
      else o.content = capBody(m.content);
      if (m.role === "tool") {
        if (typeof o.content === "string") o.content = capStr(o.content, FILE_TOOL_NAMES.has(m.name) ? 262144 : 4000);
        if (m.tool_call_id) o.tool_call_id = m.tool_call_id;
        if (m.name) o.name = m.name;
      }
      if (typeof m.reasoning_content === "string" && m.reasoning_content) o.reasoning_content = capStr(m.reasoning_content, lean ? 4000 : 20000);
      if (m.tool_calls?.length) o.tool_calls = m.tool_calls.map((t) => ({ ...t, function: t.function ? { ...t.function, arguments: capToolArgs(t.function.arguments, t.function.name) } : t.function }));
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
let convFlushAt = 0;   // last flushConv run (pagehide/visibility throttle)
function noteSaveState() {
  if (!convLocalOk && convServerOk === false && !convSaveToastShown) {
    convSaveToastShown = true;
    toast("chat could not be saved — local storage full and " + convSaveError, true);
  }
}
// Save PUTs are single-flight with one trailing latest copy, and a
// transient failure (deploy 502/503, edge 429, network) backs off
// 5s -> 60s instead of every saveConv re-PUTting into the outage —
// that pile-up is part of what kept the edge limiter hot. The local
// copy is always written first; a backed-off save retries once the
// cooldown (or the circuit breaker's) elapses, latest copy wins.
const convPutQueues = new Map(); // session -> {inflight,pending,failures,timer}
function convQueue(session) {
  let q = convPutQueues.get(session);
  if (!q) { q = { inflight: false, pending: null, failures: 0, timer: 0 }; convPutQueues.set(session, q); }
  return q;
}
// Identical content is never PUT twice: pagehide/visibilitychange flushes and saves that
// only touch timestamps or UI state would otherwise re-upload the whole (up to 5 MB) conversation.
function convBodySig(json) {
  let h = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) { h ^= json.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return json.length + ":" + (h >>> 0).toString(36);
}
const convPutStats = { sent: 0, skipped: 0 };
globalThis.convPutStats = convPutStats;
async function putConv(copy, keepalive = false, session = "") {
  const sess = session || sessionId();
  const q = convQueue(sess);
  const msgJson = JSON.stringify(copy.messages);
  const bodySig = convBodySig(msgJson);
  if (q.lastOkSig === bodySig && convServerOk !== false) { convPutStats.skipped++; return; }
  const body = `{"saved":${JSON.stringify(copy.savedAt)},"messages":${msgJson}}`;
  if (keepalive && body.length > 60000) {
    // keepalive requests cap their body at 64 KB: a bigger one is rejected by
    // the browser before it reaches the network ("Failed to fetch") and
    // nothing is saved. The local copy is already stored (saveConv writes it
    // first) and the queued copy re-syncs on the next save or load — skip the
    // doomed PUT instead of logging a net error nothing can fix.
    convPutStats.skipped++;
    if (!q.pending || q.pending.savedAt < copy.savedAt) q.pending = copy;
    return;
  }
  if (!keepalive && (q.inflight || q.timer)) { q.pending = copy; return; }
  if (!keepalive) {
    const waitMs = globalThis.konoBreaker?.waitMs() ?? 0;
    if (waitMs > 0) { q.pending = copy; scheduleConvRetry(sess, waitMs); return; }
    q.inflight = true;
  }
  try {
    // konoQuiet: this fetch is retried/backed off by convQueue below and its
    // failures surface through noteSaveState — net-watch must not duplicate it.
    const res = await fetch(apiBase() + "/v1/conversations/current", { method: "PUT", headers: headers(false, true, sess), body, konoQuiet: true, ...(keepalive ? { keepalive: true } : {}) });
    if (!res.ok) { const diag = konoResponseDiag("save conversation", "PUT", "/v1/conversations/current", res, { routerMessage: res.status === 413 ? "server request too large (5 MB limit)" : "" }); const e = new Error(konoDescribeCall(diag)); e.diag = diag; e.status = res.status; const ra = Number(res.headers?.get?.("retry-after")); if (ra > 0) e.retryAfterSec = ra; throw e; }
    convServerOk = true;
    q.lastOkSig = bodySig;
    convPutStats.sent++;
    q.failures = 0;
    globalThis.konoBreaker?.noteSuccess();
  } catch (e) {
    convServerOk = false;
    convSaveError = netNote(e, apiBase() + "/v1/conversations/current", { purpose: "save conversation", method: "PUT", path: "/v1/conversations/current" });
    noteSaveState();
    const transient = !e.status || [408, 425, 429, 500, 502, 503, 504].includes(e.status);
    if (!keepalive && transient) {
      q.failures++;
      if (!q.pending || q.pending.savedAt < copy.savedAt) q.pending = copy;
      let backoff = Math.min(60000, 5000 * 2 ** (q.failures - 1));
      if (e.status === 429) backoff = Math.max(backoff, 60000);
      if (e.retryAfterSec) backoff = Math.max(backoff, Math.min(120000, e.retryAfterSec * 1000));
      scheduleConvRetry(sess, backoff);
    }
  } finally {
    if (!keepalive) {
      q.inflight = false;
      if (q.pending && !q.timer) {
        const next = q.pending; q.pending = null;
        if (next.savedAt > copy.savedAt) putConv(next, false, sess);
      }
    }
  }
}
function scheduleConvRetry(session, ms) {
  const q = convQueue(session);
  if (q.timer) return;
  q.timer = setTimeout(() => {
    q.timer = 0;
    const next = q.pending; q.pending = null;
    if (next) putConv(next, false, session);
  }, ms);
}
// All open conversations, trimmed, in one local record so a reload
// restores every tab (running runs resume via checkpoint banner).
function saveOpenConvsLocal(lean = false) {
  if (typeof openConvs === "undefined" || !openConvs.size) return true;
  const items = [...openConvs.values()].slice(-12).map((cs) => {
    const copy = persistedConv(lean, cs);
    return { id: cs.id, session: cs.session, savedAt: copy.savedAt, draft: preferences.drafts ? (isActiveConv(cs) ? ($("#cinput")?.value ?? cs.draft) : cs.draft) : "", messages: copy.messages, linkedRepos: Array.isArray(cs.linkedRepos) ? cs.linkedRepos : [], solutionProject: cs.solutionProject ?? null };
  });
  return store.set("chats_v1", { activeId: activeConvId, items });
}
function saveConv(cs = null) {
  const state = cs ?? (typeof activeConvState === "function" ? activeConvState() : null);
  const target = state?.conv ?? conv;
  restoreTimelines(target.messages);
  const copy = persistedConv(false, state);
  if (!state || isActiveConv(state)) {
    convLocalOk = store.set("chat", copy);
    if (!convLocalOk) convLocalOk = store.set("chat", persistedConv(true, state));
  }
  if (!saveOpenConvsLocal()) saveOpenConvsLocal(true);
  if (!convLocalOk) noteSaveState();
  const sess = state?.session || sessionId();
  const q = convQueue(sess);
  clearTimeout(q.debounce);
  q.debounce = setTimeout(() => putConv(copy, false, sess), (globalThis.konoTiming?.('timing_chat_persistence_1') ?? 2000));
  if (typeof paintChatRail === "function") paintChatRail();
}
function flushConv(closing = false) {
  if (Date.now() - convFlushAt < 1500) return;
  convFlushAt = Date.now();
  const states = typeof openConvs !== "undefined" && openConvs.size ? [...openConvs.values()] : [null];
  for (const state of states) {
    const target = state?.conv ?? conv;
    restoreTimelines(target.messages);
    const copy = persistedConv(false, state);
    if (!state || isActiveConv(state)) convLocalOk = store.set("chat", copy) || store.set("chat", persistedConv(true, state));
    const sess = state?.session || sessionId();
    if (closing) {
      // The page is going away: only a keepalive fetch survives that, and
      // putConv drops it above the 64 KB cap where it would fail anyway.
      putConv(copy, true, sess);
    } else {
      // The page is hidden but alive: a normal fetch carries any size and
      // its failures feed the retry queue. Send now instead of waiting out
      // the save debounce.
      const q = convQueue(sess);
      if (q.debounce) { clearTimeout(q.debounce); q.debounce = 0; }
      putConv(copy, false, sess);
    }
  }
  if (!saveOpenConvsLocal()) saveOpenConvsLocal(true);
  if (!convLocalOk) noteSaveState();
}
addEventListener("pagehide", () => flushConv(true));
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushConv(false); });
async function restoreConvFromServer() {
  const cs = typeof activeConvState === "function" ? activeConvState() : null;
  const initialSession = cs?.session || sessionId();
  const target0 = cs?.conv ?? conv;
  const messages0 = target0.messages;
  const count0 = messages0.length;
  try {
    const d = await req("/v1/conversations/current", { session: initialSession });
    if (!d || !Array.isArray(d.messages) || typeof d.saved !== "number") return;
    const target = cs?.conv ?? conv;
    // A send/stream that started while the fetch was in flight owns the
    // conversation now; the server copy must not overwrite live messages.
    if (cs?.ctl || target.messages !== messages0 || target.messages.length !== count0) return;
    if (d.saved <= (target.savedAt || 0)) return;
    target.messages = restoreTimelines(d.messages);
    target.savedAt = d.saved;
    if (!cs || isActiveConv(cs)) {
      store.set("chat", { savedAt: d.saved, messages: d.messages });
      renderThread(true); updateModelHint();
      globalThis.wspKit?.onRestored?.();
    }
    saveOpenConvsLocal();
  } catch { /* no server copy or offline: the local chat stands */ }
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
  if (kind === "rate_limit") return `Every upstream was busy/rate-limited; the router tried them all (${suffix}).`;
  if (kind === "auth") return `An upstream provider rejected its API key (${suffix}).`;
  if (kind === "credits") return `An upstream provider is out of credits / free allowance (${suffix}).`;
  return `Every upstream endpoint failed${k.attempts ? ` (${k.attempts} attempts)` : ""} — no answer was inserted into chat.`;
}

