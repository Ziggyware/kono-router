// Tool-call rendering for the chat transcript: the collapsed list under an
// answer and the per-call rows inside it. Diff previews live in
// ui/chat-render-diff.js, loaded right after this file.
// Loaded right after ui/chat-render.js, which calls into it at paint time.
// ---- tool calls (nested under the response) ----
// One assistant turn owns every tool call it made: the rounds the router ran
// (`k.executed`) and any call the dashboard still has to answer (`m.tool_calls`,
// answered or not). They render as one collapsed disclosure *below* the
// response text so the transcript reads as a conversation and the machine
// traffic stays one click away. Open/closed state lives on `m._m` so a repaint
// never changes what the reader opened.
const TOOL_ARG_CHARS = 4000;

/** Saved `role:"tool"` turns that answer the tool calls of message i. */
function toolResultsFor(i) {
  const ids = new Set((conv.messages[i]?.tool_calls ?? []).map((t) => t.id).filter(Boolean));
  const out = [];
  for (let j = i + 1; j < conv.messages.length && conv.messages[j].role === "tool"; j++) {
    if (ids.has(conv.messages[j].tool_call_id)) out.push(conv.messages[j]);
  }
  return out;
}

/** Indices of tool results that are painted nested under their assistant turn. */
function nestedToolIndices() {
  const nested = new Set();
  let pending = new Set();
  for (let i = 0; i < conv.messages.length; i++) {
    const m = conv.messages[i];
    if (m.role === "assistant") { pending = new Set((m.tool_calls ?? []).map((t) => t.id).filter(Boolean)); continue; }
    if (m.role === "tool" && pending.has(m.tool_call_id)) { nested.add(i); continue; }
    if (m.role !== "tool") pending = new Set();
  }
  return nested;
}

function toolKey(t, j) {
  return String(t.id || t.tool_call_id || `${t.tool ?? t.name ?? "tool"}#${j}`);
}

/** Tool arguments/results arrive as JSON strings; show them indented when they parse. */
function prettyToolText(value) {
  if (value == null) return "";
  if (typeof value === "string") {
    try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
  }
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function clipToolText(text, cap) {
  const s = String(text ?? "");
  const limit = Number.isFinite(cap) ? Math.max(0, cap) : TOOL_ARG_CHARS;
  return s.length > limit ? { text: s.slice(0, limit), truncated: true } : { text: s, truncated: false };
}

/** Parsed server result JSON for a tool call: {diff, changed, created, path}. */
function _toolServerInfo(text) {
  const empty = { serverDiff: "", serverChanged: null, serverCreated: false, serverPath: "" };
  if (typeof text !== "string" || !text) return empty;
  let p = null;
  try { p = JSON.parse(text); } catch { return empty; }
  if (!p || typeof p !== "object") return empty;
  return {
    serverDiff: typeof p.diff === "string" && p.diff.trim() ? p.diff : "",
    serverChanged: typeof p.changed === "boolean" ? p.changed : null,
    serverCreated: p.created === true,
    serverPath: typeof p.path === "string" ? p.path : "",
  };
}

/** Tool calls of one assistant turn, in order, as plain data.
 *  Restored turns carry timing-only `_m.executed` summaries (see
 *  ui/chat-persistence.js): a summary row has id/ms/ok/status/round and
 *  NOTHING else, so it must never shadow the matching `m.tool_calls`
 *  entry or the answered `role:"tool"` message. Names/arguments come from
 *  `tool_calls` by id when the executed row lacks them, the response from
 *  the answered tool message when the row carries no result; the duration
 *  always comes from the summary. */
function toolRowsFor(m, i) {
  const k = m._m ?? {};
  const answered = new Map();
  for (const r of toolResultsFor(i)) answered.set(r.tool_call_id, textOf(r.content));
  const answeredById = new Map();
  for (let j = i + 1; j < conv.messages.length && conv.messages[j].role === "tool"; j++) {
    const msg = conv.messages[j];
    if (msg.tool_call_id) answeredById.set(msg.tool_call_id, textOf(msg.content));
  }
  const tcById = new Map();
  for (const t of m.tool_calls ?? []) if (t?.id) tcById.set(t.id, t);
  const rows = [];
  const seen = new Set();
  for (const [j, t] of (k.executed ?? []).entries()) {
    if (t.id) seen.add(t.id);
    const running = t.status === "running";
    // Answered results keyed by call id directly: executed calls do not
    // always have a matching m.tool_calls entry (checkpoint restores), but
    // the following role:"tool" block still answers them by id.
    const ansText = t.id ? (answered.get(t.id) ?? answeredById.get(t.id)) : undefined;
    // Timing-only summary rows (restored turns) have no name/arguments/
    // result: overlay them from tool_calls and the answered message.
    const tc = t.id ? tcById.get(t.id) : undefined;
    const info = _toolServerInfo(ansText ?? (typeof t.result === "string" ? t.result : ""));
    const failed = t.ok === false || t.status === "failed";
    rows.push({
      key: toolKey(t, j),
      callId: t.id ?? "",
      name: t.tool ?? t.name ?? tc?.function?.name ?? tc?.name ?? "tool",
      request: t.arguments ?? t.function?.arguments ?? tc?.function?.arguments ?? "",
      response: t.result != null ? (typeof t.result === "string" ? t.result : prettyToolText(t.result)) : (ansText ?? null),
      resultTruncated: Boolean(t.result_truncated),
      hidden: Boolean(t.result_hidden),
      status: t.status ?? (t.ok === false ? "failed" : "completed"),
      ok: running ? null : t.ok !== false,
      running,
      round: t.round,
      ms: t.ms,
      error: t.error,
      interim: t.assistant_content,
      interimTruncated: Boolean(t.assistant_truncated),
      pending: false,
      // Real server diff lives on the answered role:"tool" message; fall
      // back to the (possibly clipped) display result when it is absent.
      ...info,
      // Legacy section renders the real server diff when the call actually
      // changed something; never when failed or changed:false.
      diff: info.serverDiff && info.serverChanged !== false && !failed ? info.serverDiff : undefined,
    });
  }
  for (const [j, t] of (m.tool_calls ?? []).entries()) {
    if (t.id && seen.has(t.id)) continue;
    const known = t.id ? (answered.get(t.id) ?? answeredById.get(t.id)) : undefined;
    const info = _toolServerInfo(known ?? "");
    rows.push({
      key: toolKey(t, rows.length + j),
      callId: t.id ?? "",
      name: t.function?.name ?? t.name ?? "tool",
      request: t.function?.arguments ?? "",
      response: known ?? null,
      status: known == null ? "waiting" : "completed",
      ok: known == null ? null : true,
      pending: known == null,
      round: null,
      ms: null,
      ...info,
      diff: info.serverDiff && info.serverChanged !== false ? info.serverDiff : undefined,
    });
  }
  return rows;
}

/** One tool call: a summary line that opens into its request and response. */
function toolRowHtml(row, open, cap, m) {
  const meta = [row.round ? `round ${esc(row.round)}` : "", esc(row.status), Number.isFinite(row.ms) ? ms(row.ms) : ""].filter(Boolean).join(" · ");
  const refusal = typeof tlRefusalFor === "function" ? tlRefusalFor(row) : null;
  const blocked = refusal && m ? `<span class="dim err">Blocked by ${esc(tlModeLabels(m))}: ${esc(refusal.reason)}</span>` : "";
  const body = [];
  // row.diff is the real server diff (raw text); render it like a preview.
  const diff = row.diff ? renderRawDiffHtml(row.diff, row.serverPath || row.name) : renderToolDiffHtml(row.name, row.request);
  if (diff) body.push(diff);
  // "0 characters" hides the bodies, request included: a write call carries the file text.
  if (row.interim && cap !== 0) {
    const clip = clipToolText(row.interim, Math.max(cap, TOOL_ARG_CHARS));
    body.push(`<div class="tc-lbl">assistant${row.interimTruncated || clip.truncated ? " · truncated" : ""}</div><pre class="tc-pre">${esc(clip.text)}</pre>`);
  }
  if (cap === 0) body.push('<div class="tc-lbl">request</div><div class="tc-note">Request hidden by output settings.</div>');
  else {
    const request = clipToolText(prettyToolText(row.request), TOOL_ARG_CHARS);
    body.push(`<div class="tc-lbl">request${request.truncated ? " · truncated" : ""}</div><pre class="tc-pre">${esc(request.text || "(no arguments)")}</pre>`);
  }
  if (row.pending) {
    body.push(`<div class="tc-lbl">response</div><textarea data-id="${esc(row.callId || row.key)}" data-name="${esc(row.name)}" aria-label="Result for ${esc(row.name)}" placeholder="result"></textarea>`);
  } else if (typeof row.response !== "string") {
    body.push(`<div class="tc-note">${row.running ? "Waiting for tool response…" : "Response unavailable for this saved call."}</div>`);
  } else if (row.hidden || cap === 0) {
    body.push('<div class="tc-lbl">response</div><div class="tc-note">Response hidden by output settings.</div>');
  } else {
    const result = clipToolText(prettyToolText(row.response), cap);
    body.push(`<div class="tc-lbl">response${result.truncated || row.resultTruncated ? " · truncated" : ""}</div><pre class="tc-pre">${esc(result.text || "(empty response)")}</pre>`);
  }
  if (row.error) body.push(`<div class="tc-note err">${esc(row.error)}</div>`);
  return `<details class="tc" data-tc="${esc(row.key)}"${open ? " open" : ""}><summary><b>${esc(row.name)}</b><span class="dim">${meta}</span>${blocked}</summary><div class="tc-body">${body.join("")}</div></details>`;
}

/** The whole tool section of one assistant turn (empty string when it called nothing). */
function toolSectionHtml(m, i, prefs) {
  const p = prefs ?? (typeof preferences !== "undefined" ? preferences : {});
  const rows = toolRowsFor(m, i);
  if (!rows.length) return "";
  const k = m._m ?? {};
  const cap = Number.isFinite(p.toolOutputChars) ? p.toolOutputChars : TOOL_ARG_CHARS;
  const pending = rows.some((r) => r.pending);
  const groupOpen = k.tcOpen ?? (pending || p.toolCallsExpanded === true);
  const rowsOpen = p.toolOutputExpanded === true;
  const names = [...new Set(rows.map((r) => r.name))];
  const running = rows.filter((r) => r.running).length;
  const failed = rows.filter((r) => r.ok === false).length;
  const tail = running ? `${running} running` : failed ? `${failed} failed` : "";
  // A call the dashboard still has to answer opens itself so its result box is reachable.
  const list = rows.map((row) => toolRowHtml(row, k.tcRows?.[row.key] ?? (row.pending || rowsOpen), cap, m)).join("");
  const answer = pending
    ? `<div class="row"><button class="btn" data-act="results">send ${rows.length} result${rows.length > 1 ? "s" : ""}</button></div>`
    : "";
  return `<details class="tc-group" data-tools="${rows.length}"${groupOpen ? " open" : ""}><summary><span class="tcg-count">${rows.length} tool call${rows.length === 1 ? "" : "s"}</span><span class="dim">${esc(names.join(", "))}</span>${tail ? `<span class="dim ${failed ? "err" : ""}">${esc(tail)}</span>` : ""}</summary><div class="tc-list">${list}${answer}</div></details>`;
}
// ---- end tool calls ----
