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
  const outcome = root?.end == null ? "running" : hasError ? "error" : "ok";
  const byNewest = (a, b) => (b.start - a.start) || String(b.key).localeCompare(String(a.key));
  const toolSpans = spans.filter((s) => s.name === "tool");
  const toolRowFor = (s) => {
    const op = trToolOp(s);
    const notes = typeof toolDetailText === "function" ? toolDetailText(trToolChatRow(s)) : null;
    return {
      key: `msg:${e.id}:tool:${s.id}`, type: "tool", label: s.attrs?.name ?? "tool", badge: "",
      descriptor: trToolDescriptor(s), meta: s.attrs?.strategy ? String(s.attrs.strategy) : "",
      op: op?.op ?? "", opCls: op?.cls ?? "", detail: notes ?? "",
      traceId: e.id, spanId: s.id, start: s.start, seq: e.seq ?? 0,
      error: s.status === "error", durLabel: ms((s.end ?? Date.now()) - s.start),
    };
  };
  // Error rows: every failed span except tools (their descriptor already
  // carries "error: …" inline) — class + message from stored attrs/io.
  const errorRows = spans.filter((s) => s.status === "error" && s.name !== "tool").map((s) => {
    const res = trParseJson(s.io?.response);
    const msg = String(s.attrs?.error ?? res?.error ?? s.attrs?.code ?? res?.code ?? "failed");
    const cls = trErrorClass(msg, s.attrs?.code ?? res?.code);
    const where = s.attrs?.tuple ?? s.attrs?.backend ?? s.attrs?.provider ?? "";
    return {
      key: `msg:${e.id}:error:${s.id}`, type: "error", label: cls, badge: cls,
      descriptor: trTrunc(`${s.name}${where ? ` (${where})` : ""} — ${trFirstLine(msg)}`, 160),
      meta: trAttrsSummary(s.attrs, ["error", "tuple", "backend", "provider", "run.id", "session"]),
      detail: JSON.stringify(s, null, 2),
      traceId: e.id, spanId: s.id, start: s.start, seq: e.seq ?? 0, error: true,
      durLabel: ms((s.end ?? Date.now()) - s.start),
    };
  });
  // Checkpoint/resume/stall/failover-style span events as their own rows.
  const eventRows = spans.flatMap((s) => (s.events ?? [])
    .filter((ev) => TR_EVENT_RE.test(String(ev.name ?? "")))
    .map((ev, i) => ({
      key: `msg:${e.id}:event:${s.id}:${ev.t}:${i}`, type: "event",
      label: String(ev.name).replace(/_/g, " "), badge: "event",
      descriptor: trEventDescriptor(ev),
      meta: `+${ms(Math.max(0, (ev.t ?? s.start) - start))} · ${s.name}`,
      detail: JSON.stringify({ span: s.name, spanId: s.id, event: ev }, null, 2),
      traceId: e.id, spanId: s.id, start: ev.t ?? s.start, seq: e.seq ?? 0,
      error: /fail|error|rejected|cutoff/i.test(String(ev.name)) || Boolean(ev.attrs?.error),
      durLabel: "",
    })));
  // Root/generation/attempt often carry the same failure message;
  // one error row per distinct message, newest span wins.
  const seenErr = new Set();
  const dedupedErrors = [...errorRows].sort(byNewest).filter((r) => {
    const k = r.descriptor.split(" — ").pop().toLowerCase();
    if (seenErr.has(k)) return false;
    seenErr.add(k); return true;
  });
  const extraRows = [...toolSpans.map(toolRowFor), ...dedupedErrors, ...eventRows].sort(byNewest);
  if (!session && !userText) {
    // Non-chat trace (or unstamped): one trace row, plus its tool rows.
    // An orphan span with no root yet renders as its own tool row.
    if (root?.name === "tool") return { userRow: null, rows: extraRows, userText: "", error: hasError };
    const a = root?.attrs ?? {};
    const what = a.tuple ?? a["model.requested"] ?? a.tool ?? a.error ?? "";
    const rows = [{
      key: `trace:${e.id}`, type: "trace", label: root?.name ?? "trace", badge: root?.name ?? "trace",
      descriptor: trTrunc(trJoinMeta([
        `${root?.name ?? "trace"}${what ? ` (${what})` : ""}`,
        outcome === "running" ? "running" : outcome,
        toolSpans.length ? trCount(toolSpans.length, "tool") : "",
        trCount(spans.length, "span"),
      ]), 160),
      meta: trAttrsSummary(a, ["tuple", "run.id", "session"]),
      detail: root ? JSON.stringify(root, null, 2) : "",
      traceId: e.id, spanId: root?.id ?? null, start, seq: e.seq ?? 0, error: hasError, durLabel,
      model: String(a.tuple ?? a["model.requested"] ?? ""), outcome, toolCount: toolSpans.length,
    }, ...extraRows];
    return { userRow: null, rows, userText: "", error: hasError };
  }
  const req = trRequestFacts(io);
  const asst = trAssistantFromIo(io);
  const model = asst.model || root?.attrs?.tuple || req.model || "";
  const userRow = {
    key: `user:${e.id}`, type: "user", label: "You", badge: "You",
    descriptor: trTextDescriptor(userText, root?.name ?? e.id),
    meta: trJoinMeta([
      req.messages ? trCount(req.messages, "message") : "",
      req.toolsOffered ? `${trCount(req.toolsOffered, "tool")} offered` : "",
      req.model && req.model !== model ? req.model : "",
    ]),
    detail: userText, traceId: e.id, spanId: root?.id ?? null, start, seq: e.seq ?? 0,
    error: hasError, durLabel, model: String(model), outcome, toolCount: toolSpans.length,
  };
  const toolNamesAll = [...new Set([...asst.toolNames, ...toolSpans.map((s) => s.attrs?.name ?? "tool")])];
  const finish = asst.finish || root?.attrs?.finish || "";
  const usage = asst.usage;
  const tokens = usage ? (usage.total_tokens ?? ((usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0)) ?? 0) : 0;
  const assistantDesc = asst.content
    ? trTextDescriptor(asst.content)
    : toolNamesAll.length ? `called ${trTrunc(toolNamesAll.join(", "))}`
    : outcome === "running" ? "generating…"
    : hasError ? `failed${root?.attrs?.error ? `: ${trFirstLine(String(root.attrs.error))}` : ""}`
    : trTextDescriptor("", root?.name ?? e.id);
  const rows = [{
    key: `msg:${e.id}:assistant`, type: "assistant", label: "Assistant",
    badge: model ? trTrunc(String(model).split("/").pop(), 24) : "Assistant",
    descriptor: assistantDesc,
    meta: trJoinMeta([
      asst.provider || root?.attrs?.provider || "",
      finish ? `finish ${finish}` : outcome,
      tokens ? `${tokens} tok` : root?.attrs?.content_chars ? `${root.attrs.content_chars} chars` : asst.content ? `${asst.content.length} chars` : "",
      root?.attrs?.ttft_ms ? `ttft ${ms(root.attrs.ttft_ms)}` : "",
      toolNamesAll.length ? trCount(toolNamesAll.length, "tool call") : "",
      root?.attrs?.attempts > 1 ? trCount(root.attrs.attempts, "attempt") : "",
    ]),
    detail: asst.content, traceId: e.id, spanId: root?.id ?? null, start, seq: e.seq ?? 0,
    error: hasError, durLabel, model: String(model), outcome, toolCount: toolSpans.length,
  }];
  const reasoning = asst.reasoning || "";
  const reasoningChars = reasoning.length || Number(root?.attrs?.reasoning_chars ?? 0);
  if (reasoning || reasoningChars) {
    rows.push({
      key: `msg:${e.id}:thinking`, type: "thinking", label: "Thinking", badge: "thinking",
      descriptor: reasoning ? trTextDescriptor(reasoning) : `thought for ${durLabel || "—"}`,
      meta: trJoinMeta([reasoningChars ? `${reasoningChars} chars` : "", model ? String(model) : ""]),
      detail: reasoning, traceId: e.id, spanId: root?.id ?? null, start, seq: e.seq ?? 0,
      error: false, durLabel: "",
    });
  }
  rows.push(...extraRows);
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
    // Turn descriptor facts from the internal rows: model, duration,
    // tool count, outcome — shown on the turn (user) header row.
    const tools = turn.rows.filter((r) => r.type === "tool").length;
    const errors = turn.rows.filter((r) => r.type === "error").length;
    const model = turn.rows.find((r) => r.model)?.model ?? turn.userRow?.model ?? "";
    const outcome = turn.rows.some((r) => r.outcome === "running") ? "running" : turn.error ? "error" : "ok";
    turn.meta = trJoinMeta([model, turn.userRow?.durLabel, tools ? trCount(tools, "tool") : "", errors ? trCount(errors, "error") : "", outcome]);
    turn.toolCount = tools; turn.errorCount = errors; turn.model = model; turn.outcome = outcome;
    if (turn.userRow) turn.userRow = { ...turn.userRow, meta: trJoinMeta([turn.meta, turn.userRow.meta]) };
    delete turn.parts;
    return turn;
  };
  const byNewest = (a, b) => (b.start - a.start) || (b.seq - a.seq);
  const groups = [...bySession.values()].map((g) => {
    g.turns = g.turns.map(finishTurn).sort(byNewest);
    g.start = Math.max(...g.turns.map((t) => t.start));
    g.seq = Math.max(...g.turns.map((t) => t.seq));
    g.newestUser = g.turns[0]?.userText ?? "";
    const tools = g.turns.reduce((n, t) => n + (t.toolCount ?? 0), 0);
    const errors = g.turns.reduce((n, t) => n + (t.errorCount ?? 0), 0);
    const models = [...new Set(g.turns.map((t) => t.model).filter(Boolean))];
    g.descriptor = trTextDescriptor(g.newestUser, "no user message yet");
    g.meta = trJoinMeta([trCount(g.turns.length, "turn"), tools ? trCount(tools, "tool") : "", errors ? trCount(errors, "error") : "", models.slice(0, 2).join(", ")]);
    g.toolCount = tools; g.errorCount = errors;
    return g;
  }).sort(byNewest);
  otherTurns.sort(byNewest);
  for (const t of otherTurns) {
    t.toolCount = t.rows.filter((r) => r.type === "tool").length;
    t.errorCount = t.rows.filter((r) => r.type === "error").length;
    t.meta = trJoinMeta([t.rows[0]?.model ?? "", t.toolCount ? trCount(t.toolCount, "tool") : "", t.error ? "error" : ""]);
  }
  const other = {
    key: TR_OTHER, session: null, label: TR_OTHER, turns: otherTurns,
    start: otherTurns[0]?.start ?? 0, seq: otherTurns[0]?.seq ?? 0,
    newestUser: "",
    descriptor: otherTurns[0]?.rows[0]?.descriptor ?? "",
    meta: trJoinMeta([trCount(otherTurns.length, "trace"),
      otherTurns.reduce((n, t) => n + t.toolCount, 0) ? trCount(otherTurns.reduce((n, t) => n + t.toolCount, 0), "tool") : ""]),
    toolCount: otherTurns.reduce((n, t) => n + t.toolCount, 0),
    errorCount: otherTurns.reduce((n, t) => n + t.errorCount, 0),
  };
  return { groups, other };
}
function trDescHtml(row) {
  const text = row.descriptor ?? "";
  if (row.op && row.opCls && text.toLowerCase().startsWith(row.op.toLowerCase())) {
    return `<span class="tl-op ${esc(row.opCls)}">${esc(text.slice(0, row.op.length))}</span>${esc(text.slice(row.op.length))}`;
  }
  return esc(text);
}
function trRowHtml(row, open) {
  const badge = row.badge ?? row.label ?? row.type;
  return `<button type="button" class="tr-row-btn kono-collapse-btn tr-row-${esc(row.type)}" data-tr-row="${esc(row.key)}" data-tr-trace="${esc(row.traceId ?? "")}" data-state="${open ? "open" : "closed"}" aria-expanded="${open ? "true" : "false"}"><span class="tr-chev kono-collapse-chev" aria-hidden="true">▸</span>${badge ? `<span class="tr-badge">${esc(badge)}</span>` : ""}<span class="tr-desc">${trDescHtml(row)}</span>${row.meta ? `<span class="tr-row-meta">${esc(row.meta)}</span>` : ""}${row.error ? `<span class="tr-err" title="error in this trace">✗</span>` : ""}<span class="tr-dur">${esc(row.durLabel ?? "")}</span></button>`;
}
function trCounts(groups) {
  let turns = 0, tools = 0, errors = 0, rows = 0;
  for (const g of groups) for (const t of g.turns) {
    turns++; rows += (t.userRow ? 1 : 0) + t.rows.length;
    tools += t.rows.filter((r) => r.type === "tool").length;
    errors += t.rows.filter((r) => r.type === "error").length;
  }
  return { conversations: groups.filter((g) => g.session).length, turns, tools, errors, rows };
}
function trOpenGet(m, key) { return m.get(key) === true; }
function trOpenSet(m, key, v) { if (v) m.set(key, true); else m.delete(key); }
function trStructureKey(g, q, errOnly, type = "", limit = 0) {
  const keys = [...g.groups, g.other].flatMap((gr) => [gr.key, ...gr.turns.flatMap((t) => [t.key, ...(t.userRow ? [t.userRow.key] : []), ...t.rows.map((r) => r.key)])]);
  return [q, errOnly ? "err" : "all", type, limit, ...keys].join("\n");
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
function trFilterGroups(g, q, errOnly, type = "") {
  const needle = String(q ?? "").trim().toLowerCase();
  const keepTurn = (gr, t) => {
    if (errOnly && !t.error) return null;
    let rows = t.rows;
    if (errOnly) rows = rows.filter((r) => r.error);
    if (type && type !== "user") rows = rows.filter((r) => r.type === type);
    if (type === "user" && !t.userRow) return null;
    if (!rows.length && t.rows.length && type !== "user") return null;
    if (!needle) return { ...t, rows };
    const hay = [t.userText, t.userRow?.descriptor ?? "", t.userRow?.meta ?? "", gr.key, gr.descriptor ?? "", gr.meta ?? "", ...t.rows.flatMap((r) => [r.label, r.type, r.descriptor, r.meta ?? "", r.traceId])].join(" ").toLowerCase();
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

// Detail pane (inspector, live tail, entry points) lives in ui/traces-detail.js.
