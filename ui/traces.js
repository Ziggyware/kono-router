// =====================================================================
// TRACES — grouped list, inline inspector, live tail
// =====================================================================
const traces = new Map(); // id -> Map(spanId -> span)
let tsel = null, tliveCtl = null, tdirty = false;
const trMeta = new Map(); // id -> { session, newestUser } from the list payload
const trSeqOfId = new Map(); // id -> insertion seq (deterministic tie-break)
let trSeqNext = 1;
const trOpen = new Map(); // row key -> expanded (JS-side only, never the DOM)
const trGroupOpen = new Map(); // group key -> expanded (default true)
const trRowState = new Map(); // row key -> { tab, span, focusId } per-row inspector state
const trGroupEls = new Map(); // group key -> section element
const trTurnEls = new Map(); // turn key -> turn element
const trRowEls = new Map(); // row key -> row wrapper element
let trLastGroups = null, trLastStructureKey = null;
const OUT_COLOR = { won: "var(--acc)", failed: "var(--bad)", timeout: "var(--warn)", late: "var(--dim)", cancelled: "var(--line-2)" };
const spanColor = (s) => OUT_COLOR[s.attrs.outcome] ?? (s.status === "error" ? "var(--bad)" : s.end === null ? "var(--blue)" : s.status === "ok" ? "var(--mid)" : "var(--dim)");
function upsert(id, span) {
  let t = traces.get(id);
  if (!t) {
    t = new Map(); traces.set(id, t); trSeqOfId.set(id, trSeqNext++);
    while (traces.size > 300) { const oldest = traces.keys().next().value; traces.delete(oldest); trMeta.delete(oldest); trSeqOfId.delete(oldest); }
  }
  t.set(span.id, span);
  if (!tdirty && current === "traces") { tdirty = true; requestAnimationFrame(renderTraces); }
}
function rootOf(t) { for (const s of t.values()) if (!t.has(s.parent)) return s; }

// ---- traces grouping ----
// Pure grouping + descriptor derivation for the traces list. No DOM access
// here (only the esc/ms helpers passed in by the vm harness / globals in
// the browser), so this slice is unit-testable via new Function.
const TR_OTHER = "Other activity";
const TR_DESC_MAX = 120;
function trSpansOf(e) {
  const s = e.spans;
  if (!s) return [];
  const arr = s instanceof Map ? [...s.values()] : s;
  // Same keying as the live Map: a span re-arriving (reconnect replay)
  // creates no second row.
  const seen = new Set();
  return arr.filter((sp) => { if (seen.has(sp.id)) return false; seen.add(sp.id); return true; });
}
function trRootOfSpans(spans) {
  const ids = new Set(spans.map((s) => s.id));
  return spans.find((s) => !s.parent || !ids.has(s.parent)) ?? spans[0] ?? null;
}
function trFirstLine(text) {
  const s = String(text ?? "").replace(/\r\n?/g, "\n");
  for (const line of s.split("\n")) {
    const t = line.trim().replace(/\s+/g, " ");
    if (t) return t;
  }
  return "";
}
function trTrunc(t, n = TR_DESC_MAX) {
  const s = String(t ?? "");
  if (s.length <= n) return s;
  return s.slice(0, n - 1).trimEnd() + "…";
}
function trLooksBase64(token) {
  if (token.length < 64 || /\s/.test(token)) return false;
  if (!/^[A-Za-z0-9+/=]+$/.test(token)) return false;
  // Padding is a small fraction of a real blob (and of a repeated blob);
  // a long run of only base64-alphabet characters is noise either way.
  const pads = (token.match(/=/g) ?? []).length;
  return pads / token.length <= 0.1;
}
function trParseJson(text) {
  if (typeof text !== "string") return null;
  const t = text.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return null;
  try { return JSON.parse(t); } catch { return null; }
}
function trContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => typeof p === "string" ? p : (p?.text ?? p?.content ?? "")).filter(Boolean).join("\n");
  return "";
}
function trJsonSummary(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return trTextDescriptor(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `${v.length} item${v.length === 1 ? "" : "s"}`;
  if (typeof v === "object") {
    if (typeof v.error === "string" && v.error) return trTrunc(`error: ${trFirstLine(v.error)}`);
    const keys = Object.keys(v);
    if (!keys.length) return "{}";
    return trTrunc(keys.join(", "));
  }
  return String(v);
}
function trTextDescriptor(text, fallback = "") {
  const raw = String(text ?? "");
  const first = trFirstLine(raw);
  if (!first) return fallback ? String(fallback) : "";
  const parsed = trParseJson(raw.trim());
  if (parsed !== null) {
    const sum = trJsonSummary(parsed);
    return sum || (fallback ? String(fallback) : "");
  }
  if (trLooksBase64(first)) return `(base64 data, ${first.length} chars)`;
  return trTrunc(first);
}
function trTraceIo(spans) {
  const root = trRootOfSpans(spans);
  if (root?.io) return root.io;
  for (const s of spans) if (s.io) return s.io;
  return null;
}
function trUserTextFromIo(io) {
  if (!io?.request) return "";
  const body = trParseJson(io.request);
  const messages = body?.messages;
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return trContentText(messages[i].content);
  }
  return "";
}
function trAssistantFromIo(io) {
  if (!io?.response) return { content: "", toolNames: [] };
  const body = trParseJson(io.response);
  if (!body || typeof body !== "object") return { content: "", toolNames: [] };
  const toolNames = Array.isArray(body.tool_calls)
    ? body.tool_calls.map((c) => c?.function?.name ?? c?.name ?? "").filter(Boolean) : [];
  return { content: trContentText(body.content ?? ""), toolNames };
}
function trToolDescriptor(sp) {
  const name = sp.attrs?.name ?? sp.name ?? "tool";
  const req = trParseJson(sp.io?.request);
  const args = req?.arguments;
  const parsedArgs = typeof args === "string" ? trParseJson(args) ?? args : args;
  const res = trParseJson(sp.io?.response);
  let detail = "";
  if (parsedArgs && typeof parsedArgs === "object" && typeof parsedArgs.path === "string" && parsedArgs.path) {
    detail = parsedArgs.path;
  } else if (res && typeof res === "object") {
    if (res.ok === false) detail = `error: ${trFirstLine(res.error ?? res.code ?? "failed")}`;
    else if ("result" in res) detail = trJsonSummary(res.result);
    else detail = trJsonSummary(res);
  } else if (res !== null) detail = trTextDescriptor(res);
  if (!detail) detail = parsedArgs && typeof parsedArgs === "object" ? trJsonSummary(parsedArgs) : "no result";
  return trTrunc(`${name} — ${detail}`);
}
function trSessionOf(e) {
  const root = trRootOfSpans(trSpansOf(e));
  return root?.session ?? root?.attrs?.session ?? e.session ?? null;
}
function trRunIdOf(e) {
  const root = trRootOfSpans(trSpansOf(e));
  // T-S stamps the run id as a span attr named "run.id" (routes/chat.ts);
  // older shapes used runId on the span / attrs / list entry — keep all.
  return root?.runId ?? root?.attrs?.runId ?? root?.attrs?.["run.id"] ?? e.runId ?? null;
}
function trTraceHasError(e) {
  return trSpansOf(e).some((s) => s.status === "error");
}
function trRowsForTrace(e) {
  const spans = trSpansOf(e);
  const root = trRootOfSpans(spans);
  const hasError = trTraceHasError(e);
  const io = trTraceIo(spans);
  const userText = trUserTextFromIo(io) || e.newestUser || "";
  const session = trSessionOf(e);
  const start = root?.start ?? e.start ?? 0;
  const durLabel = root ? ms((root.end ?? Date.now()) - root.start) : "";
  const toolSpans = spans.filter((s) => s.name === "tool")
    .sort((a, b) => (b.start - a.start) || String(b.id).localeCompare(String(a.id)));
  const toolRowFor = (s) => ({
    key: `msg:${e.id}:tool:${s.id}`, type: "tool", label: s.attrs?.name ?? "tool",
    descriptor: trToolDescriptor(s), traceId: e.id, spanId: s.id,
    start: s.start, seq: e.seq ?? 0, error: s.status === "error", durLabel: ms((s.end ?? Date.now()) - s.start),
  });
  if (!session && !userText) {
    // Non-chat trace (or unstamped): one trace row, plus its tool rows.
    // An orphan span with no root yet renders as its own tool row.
    if (root?.name === "tool") return { userRow: null, rows: toolSpans.map(toolRowFor), userText: "", error: hasError };
    const tuple = root?.attrs?.tuple ?? "";
    const rows = [{
      key: `trace:${e.id}`, type: "trace", label: root?.name ?? "trace",
      descriptor: trTextDescriptor(tuple || root?.attrs?.error || e.id, e.id),
      traceId: e.id, spanId: root?.id ?? null, start, seq: e.seq ?? 0, error: hasError, durLabel,
    }, ...toolSpans.map(toolRowFor)];
    return { userRow: null, rows, userText: "", error: hasError };
  }
  const userRow = {
    key: `user:${e.id}`, type: "user", label: "You",
    descriptor: trTextDescriptor(userText, root?.name ?? e.id),
    traceId: e.id, spanId: null, start, seq: e.seq ?? 0, error: hasError, durLabel,
  };
  const { content, toolNames } = trAssistantFromIo(io);
  const toolNamesAll = [...new Set([...toolNames, ...toolSpans.map((s) => s.attrs?.name ?? "tool")])];
  const assistantDesc = content
    ? trTextDescriptor(content)
    : toolNamesAll.length ? `tool calls: ${trTrunc(toolNamesAll.join(", "))}` : trTextDescriptor("", root?.name ?? e.id);
  const rows = [{
    key: `msg:${e.id}:assistant`, type: "assistant", label: "Assistant", descriptor: assistantDesc,
    traceId: e.id, spanId: null, start, seq: e.seq ?? 0, error: hasError, durLabel,
  }, ...toolSpans.map(toolRowFor)];
  return { userRow, rows, userText, error: hasError };
}
function trGroupTraces(entries) {
  const bySession = new Map();
  const otherTurns = [];
  for (const e of entries) {
    const spans = trSpansOf(e);
    if (!spans.length) continue;
    const root = trRootOfSpans(spans);
    const start = root?.start ?? e.start ?? 0;
    const seq = e.seq ?? 0;
    const session = trSessionOf(e);
    const runId = trRunIdOf(e);
    const part = trRowsForTrace(e);
    const piece = { traceId: e.id, start, seq, userText: part.userText, userRow: part.userRow, rows: part.rows, error: part.error };
    if (!session) {
      otherTurns.push({ key: `trace:${e.id}`, runId: null, userText: null, userRow: null, rows: part.rows, traceIds: [e.id], start, seq, error: part.error });
      continue;
    }
    let g = bySession.get(session);
    if (!g) { g = { key: session, session, label: session.slice(0, 12), turns: [], start, seq, newestUser: "" }; bySession.set(session, g); }
    const turnKey = runId ? `run:${runId}` : `trace:${e.id}`;
    let turn = g.turns.find((t) => t.key === turnKey);
    if (!turn) { turn = { key: turnKey, runId: runId ?? null, parts: [], traceIds: [], start, seq, error: false, userText: "", userRow: null, rows: [] }; g.turns.push(turn); }
    turn.parts.push(piece);
  }
  const finishTurn = (turn) => {
    const parts = [...turn.parts].sort((a, b) => (b.start - a.start) || (b.seq - a.seq));
    turn.traceIds = parts.map((p) => p.traceId);
    turn.rows = parts.flatMap((p) => p.rows);
    turn.start = Math.max(...parts.map((p) => p.start));
    turn.seq = Math.max(...parts.map((p) => p.seq));
    turn.error = parts.some((p) => p.error);
    const newest = parts.find((p) => p.userText) ?? parts[0];
    turn.userText = newest?.userText ?? "";
    turn.userRow = newest?.userRow ?? null;
    delete turn.parts;
    return turn;
  };
  const byNewest = (a, b) => (b.start - a.start) || (b.seq - a.seq);
  const groups = [...bySession.values()].map((g) => {
    g.turns = g.turns.map(finishTurn).sort(byNewest);
    g.start = Math.max(...g.turns.map((t) => t.start));
    g.seq = Math.max(...g.turns.map((t) => t.seq));
    g.newestUser = g.turns[0]?.userText ?? "";
    return g;
  }).sort(byNewest);
  otherTurns.sort(byNewest);
  const other = {
    key: TR_OTHER, session: null, label: TR_OTHER, turns: otherTurns,
    start: otherTurns[0]?.start ?? 0, seq: otherTurns[0]?.seq ?? 0,
    newestUser: "",
  };
  return { groups, other };
}
function trRowHtml(row, open) {
  return `<button type="button" class="tr-row-btn kono-collapse-btn tr-row-${esc(row.type)}" data-tr-row="${esc(row.key)}" data-tr-trace="${esc(row.traceId ?? "")}" data-state="${open ? "open" : "closed"}" aria-expanded="${open ? "true" : "false"}"><span class="tr-chev kono-collapse-chev" aria-hidden="true">▸</span><span class="tr-badge">${esc(row.label ?? row.type)}</span><span class="tr-desc">${esc(row.descriptor ?? "")}</span>${row.error ? `<span class="tr-err" title="error in this trace">✗</span>` : ""}<span class="tr-dur">${esc(row.durLabel ?? "")}</span></button>`;
}
function trOpenGet(m, key) { return m.get(key) === true; }
function trOpenSet(m, key, v) { if (v) m.set(key, true); else m.delete(key); }
function trStructureKey(g, q, errOnly) {
  const keys = [...g.groups, g.other].flatMap((gr) => [gr.key, ...gr.turns.flatMap((t) => [t.key, ...(t.userRow ? [t.userRow.key] : []), ...t.rows.map((r) => r.key)])]);
  return [q, errOnly ? "err" : "all", ...keys].join("\n");
}
function trScrollAdjust(a) {
  if (a.scrollTop <= 0) return 0;
  if (a.scrollTop >= a.scrollHeight - a.clientHeight - 1) return Math.max(0, a.afterHeight - a.clientHeight);
  return a.scrollTop + (a.afterHeight - a.scrollHeight);
}
function trFindRow(g, traceId) {
  for (const gr of [...g.groups, g.other]) {
    for (const t of gr.turns) {
      if (!t.traceIds.includes(traceId)) continue;
      const row = t.rows.find((r) => r.traceId === traceId) ?? t.rows[0];
      return { groupKey: gr.key, turnKey: `turn:${gr.key}:${t.key}`, rowKey: row?.key ?? `trace:${traceId}` };
    }
  }
  return null;
}
function trFilterGroups(g, q, errOnly) {
  const needle = String(q ?? "").trim().toLowerCase();
  const keepTurn = (gr, t) => {
    if (errOnly && !t.error) return null;
    let rows = t.rows;
    if (errOnly) rows = rows.filter((r) => r.error);
    if (!rows.length && t.rows.length) return null;
    if (!needle) return { ...t, rows };
    const hay = [t.userText, t.userRow?.descriptor ?? "", gr.key, ...rows.flatMap((r) => [r.label, r.type, r.descriptor, r.traceId])].join(" ").toLowerCase();
    return hay.includes(needle) ? { ...t, rows } : null;
  };
  const groups = [];
  let visibleRows = 0;
  for (const gr of [...g.groups, g.other]) {
    const turns = gr.turns.map((t) => keepTurn(gr, t)).filter(Boolean);
    if (!turns.length) continue;
    for (const t of turns) visibleRows += (t.userRow ? 1 : 0) + t.rows.length;
    groups.push({ ...gr, turns });
  }
  return { groups, visibleRows };
}
// ---- end traces grouping ----

// ---- traces styles (injected; tr- classes only, CSS variables only) ----
(function trInjectStyles() {
  if (document.getElementById("tr-style")) return;
  document.head.insertAdjacentHTML("beforeend", `<style id="tr-style">
.tr-group { border: 1px solid var(--line); border-radius: var(--r); background: var(--bg-2); margin-bottom: 8px; overflow: hidden; }
.tr-group-btn { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; padding: 8px 10px; border: 0; background: var(--surface); color: var(--fg); font: 600 12px var(--mono); text-align: left; cursor: pointer; }
.tr-group-btn:hover { background: var(--bg); }
.tr-group-btn .tr-chev { transition: transform 0.12s ease; }
.tr-group-btn[data-state="open"] .tr-chev { transform: rotate(90deg); }
.tr-group-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tr-group-meta { margin-left: auto; color: var(--dim); font-weight: 400; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.tr-turns { padding: 6px; display: flex; flex-direction: column; gap: 6px; }
.tr-group[data-state="closed"] .tr-turns { display: none; }
.tr-turn { border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--bg); overflow: hidden; }
.tr-turn[data-state="closed"] .tr-rows { display: none; }
.tr-rows { padding: 0 6px 6px 18px; display: flex; flex-direction: column; gap: 4px; }
.tr-row { min-width: 0; }
.tr-row-btn { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; padding: 7px 8px; border: 1px solid transparent; border-radius: var(--r-sm); background: none; color: var(--fg); font: 400 12px/1.4 var(--mono); text-align: left; cursor: pointer; }
.tr-row-btn:hover { background: var(--surface); border-color: var(--line); }
.tr-row-btn:focus-visible, .tr-group-btn:focus-visible, .tr-tabs button:focus-visible { outline: 2px solid var(--acc); outline-offset: 1px; }
.tr-row-btn .tr-chev { color: var(--dim); transition: transform 0.12s ease; flex: none; }
.tr-row-btn[data-state="open"] .tr-chev { transform: rotate(90deg); color: var(--acc); }
.tr-badge { flex: none; color: var(--acc); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
.tr-row-user .tr-badge { color: var(--blue); }
.tr-row-tool .tr-badge { color: var(--vio); }
.tr-row-trace .tr-badge { color: var(--mid); }
.tr-desc { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tr-err { flex: none; color: var(--bad); }
.tr-dur { flex: none; color: var(--dim); font-size: 11px; }
.tr-body { margin: 0 6px 6px 26px; border-left: 2px solid var(--line-2); padding: 0 0 0 10px; min-width: 0; }
.tr-tabs { display: flex; align-items: stretch; gap: 0; border-bottom: 1px solid var(--line); font: 400 11px var(--mono); flex-wrap: wrap; }
.tr-tabs button { border: 0; border-right: 1px solid var(--line); background: none; color: var(--dim); padding: 6px 12px; cursor: pointer; font: inherit; letter-spacing: 0.08em; text-transform: uppercase; }
.tr-tabs button:hover { color: var(--fg); }
.tr-tabs button[aria-selected="true"] { color: var(--acc); box-shadow: inset 0 -2px var(--acc); }
.tr-meta { align-self: center; padding: 0 10px; color: var(--dim); font-size: 11px; margin-left: auto; }
.tr-out { min-width: 0; overflow: auto; }
.tr-out pre { margin: 0; border: 0; border-radius: 0; background: none; padding: 10px 12px; font: 400 12px/1.55 var(--mono); white-space: pre-wrap; word-break: break-word; }
.tr-empty { color: var(--dim); padding: 12px; }
@media (max-width: 360px) { .tr-dur { display: none; } .tr-group-meta { display: none; } .tr-row-btn { font-size: 11px; } }
</style>`);
})();


// Detail pane (inspector, live tail, entry points) lives in ui/traces-detail.js.
