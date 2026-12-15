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
  if (s.length <= limit) return { text: s, truncated: false };
  // Clip on a line boundary near the cap: a mid-tag/mid-entity/mid-fence
  // fragment parses as wrong text in the thinking renderer.
  let cut = s.slice(0, limit);
  const nl = cut.lastIndexOf("\n");
  if (nl > limit - 400) cut = cut.slice(0, nl);
  cut = cut.replace(/&[#A-Za-z0-9]*$/, "").replace(/<[^>]*$/, "").replace(/[\uD800-\uDBFF]$/, "");
  return { text: cut, truncated: true };
}

/** stdout/stderr/stdwarn streams for a call, when the executed record or
 *  its result JSON carries them separately. Plain results are stdout. */
function _toolStreams(t, text) {
  let parsed = null;
  if (typeof text === "string" && text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
  const str = (v) => typeof v === "string" && v ? v : null;
  const warnText = (v) => {
    if (typeof v === "string") return v || null;
    if (!Array.isArray(v) || !v.length) return null;
    const lines = v.map((w) => typeof w === "string" ? w : (w?.message ?? w?.text ?? JSON.stringify(w))).filter(Boolean);
    return lines.length ? lines.join("\n") : null;
  };
  return {
    stdout: str(t?.stdout) ?? str(parsed?.stdout),
    stderr: str(t?.stderr) ?? str(parsed?.stderr),
    stdwarn: warnText(t?.stdwarn ?? t?.warnings ?? t?.warning) ?? warnText(parsed?.stdwarn ?? parsed?.warnings ?? parsed?.warning),
  };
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
 *  Executed rows carry the full display record (name, arguments, result,
 *  error, ms, thinking — see ui/chat-persistence.js). Legacy timing-only
 *  rows (id/ms/ok/status/round, nothing else) are reconstructed by joining
 *  `m.tool_calls` (name/arguments) and the answered `role:"tool"` messages
 *  (result, and the name they were saved with) by call id. Whatever still
 *  cannot be reconstructed stays null/"" so the renderer can label it
 *  honestly instead of inventing a generic call. */
function toolRowsFor(m, i) {
  const k = m._m ?? {};
  const answered = new Map();
  for (const r of toolResultsFor(i)) answered.set(r.tool_call_id, textOf(r.content));
  const answeredById = new Map();
  for (let j = i + 1; j < conv.messages.length && conv.messages[j].role === "tool"; j++) {
    const msg = conv.messages[j];
    if (msg.tool_call_id) answeredById.set(msg.tool_call_id, textOf(msg.content));
  }
  const nameById = new Map();
  for (let j = i + 1; j < conv.messages.length && conv.messages[j].role === "tool"; j++) {
    const msg = conv.messages[j];
    if (msg.tool_call_id && msg.name) nameById.set(msg.tool_call_id, msg.name);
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
    // Legacy failed rows may carry no error field; the answered result
    // JSON usually does. Surface it rather than showing a bare failure.
    let error = t.error;
    if (!error && failed) {
      try { const p = JSON.parse(ansText ?? (typeof t.result === "string" ? t.result : "")); if (p && typeof p.error === "string") error = p.error; } catch { /* not JSON */ }
    }
    rows.push({
      key: toolKey(t, j),
      callId: t.id ?? "",
      name: t.tool ?? t.name ?? tc?.function?.name ?? tc?.name ?? (t.id ? nameById.get(t.id) : undefined) ?? "",
      request: t.arguments ?? t.function?.arguments ?? tc?.function?.arguments ?? null,
      response: t.result != null ? (typeof t.result === "string" ? t.result : prettyToolText(t.result)) : (ansText ?? null),
      resultTruncated: Boolean(t.result_truncated),
      hidden: Boolean(t.result_hidden),
      status: t.status ?? (t.ok === false ? "failed" : "completed"),
      ok: running ? null : t.ok !== false,
      running,
      round: t.round,
      ms: t.ms,
      parallelBatch: t.parallel_batch ?? null,
      parallelSize: t.parallel_size ?? null,
      startedAt: t.started_at ?? null,
      endedAt: t.ended_at ?? null,
      error,
      code: t.code,
      ..._toolStreams(t, ansText ?? (typeof t.result === "string" ? t.result : "")),
      thinking: typeof t.thinking === "string" && t.thinking ? t.thinking : null,
      thinkingTruncated: Boolean(t.thinking_truncated),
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
      name: t.function?.name ?? t.name ?? (t.id ? nameById.get(t.id) : undefined) ?? "",
      request: t.function?.arguments ?? null,
      response: known ?? null,
      status: known == null ? "waiting" : "completed",
      ok: known == null ? null : true,
      pending: known == null,
      round: null,
      ms: null,
      error: undefined,
      ..._toolStreams(t, known ?? ""),
      thinking: null,
      thinkingTruncated: false,
      ...info,
      diff: info.serverDiff && info.serverChanged !== false ? info.serverDiff : undefined,
    });
  }
  return rows;
}

/** What a legacy saved row could not reconstruct, as one honest line. */
function toolMissingNote(row) {
  if (row.running || row.pending) return "";
  const missing = [];
  if (!row.name) missing.push("tool name");
  if (row.request == null) missing.push("parameters");
  if (typeof row.response !== "string" && !row.error) missing.push("result");
  return missing.length ? `Not saved for this call: ${missing.join(", ")}.` : "";
}

/** One tool call: name, duration, and — expanded — thinking, parameters,
 *  result, and error. This is the fallback section (timeline off, or a
 *  pending client call to answer); the timeline renders the same fields. */
function toolRowHtml(row, open, cap, m) {
  const meta = [esc(row.status), Number.isFinite(row.ms) ? `${Math.round(row.ms)} ms` : ""].filter(Boolean).join(" · ");
  const refusal = typeof tlRefusalFor === "function" ? tlRefusalFor(row) : null;
  const blocked = refusal && m ? `<span class="dim err">Blocked by ${esc(tlModeLabels(m))}: ${esc(refusal.reason)}</span>` : "";
  const body = [];
  const diff = row.diff ? renderRawDiffHtml(row.diff, row.serverPath || row.name) : renderToolDiffHtml(row.name, row.request);
  if (diff) body.push(diff);
  if (row.thinking && cap !== 0) {
    const clip = clipToolText(row.thinking, Math.max(cap, TOOL_ARG_CHARS));
    body.push(`<div class="tc-lbl">thinking${row.thinkingTruncated || clip.truncated ? " · truncated" : ""}</div><pre class="tc-pre tc-thinking">${esc(clip.text)}</pre>`);
  }
  if (row.interim && cap !== 0) {
    const clip = clipToolText(row.interim, Math.max(cap, TOOL_ARG_CHARS));
    body.push(`<div class="tc-lbl">assistant${row.interimTruncated || clip.truncated ? " · truncated" : ""}</div><pre class="tc-pre">${esc(clip.text)}</pre>`);
  }
  if (cap === 0) body.push('<div class="tc-lbl">parameters</div><div class="tc-note">Parameters hidden by output settings.</div>');
  else if (row.request != null) {
    const file = typeof extractStreamingFile === "function" ? extractStreamingFile(row.request) : null;
    if (file) body.push(`<div class="tc-lbl">parameters${file.path ? ` · ${esc(file.path)}` : ""}</div>` + codeBlockHtml(file.content || "", file.lang, file.path || file.lang));
    else {
      const request = clipToolText(prettyToolText(row.request), TOOL_ARG_CHARS);
      body.push(`<div class="tc-lbl">parameters${request.truncated ? " · truncated" : ""}</div><pre class="tc-pre">${esc(request.text || "No parameters.")}</pre>`);
    }
  }
  if (row.pending) {
    body.push(`<div class="tc-lbl">result</div><textarea data-id="${esc(row.callId || row.key)}" data-name="${esc(row.name)}" aria-label="Result for ${esc(row.name)}" placeholder="result"></textarea>`);
  } else if (row.running) {
    body.push('<div class="tc-note">Waiting for tool response…</div>');
  } else if (typeof row.response === "string") {
    if (row.hidden || cap === 0) body.push('<div class="tc-lbl">result</div><div class="tc-note">Result hidden by output settings.</div>');
    else {
      let fileResult = null;
      try { const parsed = JSON.parse(row.response); if (parsed && typeof parsed.content === "string" && typeof parsed.path === "string" && !parsed.binary) fileResult = parsed; } catch { /* not a file result */ }
      if (fileResult) body.push(`<div class="tc-lbl">result · ${esc(fileResult.path)}</div>` + codeBlockHtml(fileResult.content, typeof langForPath === "function" ? langForPath(fileResult.path) : "", fileResult.path));
      else {
        const result = clipToolText(prettyToolText(row.response), cap);
        body.push(`<div class="tc-lbl">result${result.truncated || row.resultTruncated ? " · truncated" : ""}</div><pre class="tc-pre">${esc(result.text || "")}</pre>`);
      }
    }
  }
  if (row.error || row.ok === false) {
    const raw = typeof row.response === "string" && row.response ? row.response : (row.error ?? "");
    const text = typeof konoToolErrorText === "function"
      ? konoToolErrorText({ name: row.name, params: row.request, status: row.status, code: row.code, error: row.error, raw })
      : `tool: ${row.name}\nstatus: ${row.status}\nerror: ${row.error ?? ""}`;
    const clip = clipToolText(text, Math.max(cap, TOOL_ARG_CHARS));
    body.push(`<div class="tc-lbl err">tool error${clip.truncated ? " · truncated" : ""}</div><pre class="tc-pre err">${esc(clip.text)}</pre>`);
  }
  const missing = toolMissingNote(row);
  if (missing) body.push(`<div class="tc-note">${esc(missing)}</div>`);
  const label = toolDescriptor(row, { hidden: cap === 0 || row.hidden });
  const labelHtml = typeof tlLabelHtml === "function" ? tlLabelHtml(label, row, { cap }) : esc(label);
  const mark = row.running ? "…" : row.ok === false ? "✗" : row.ok === true ? "✓" : "";
  return `<details class="tc" data-tc="${esc(row.key)}"${open ? " open" : ""}><summary><b>${labelHtml}</b><span class="${row.ok === false ? "err" : "dim"}">${esc(mark)}</span><span class="dim">${meta}</span>${blocked}</summary><div class="tc-body">${body.join("")}</div></details>`;
}

/** The whole tool section of one assistant turn (empty string when it called nothing). */
function toolSectionHtml(m, i, prefs, opts) {
  const p = prefs ?? (typeof preferences !== "undefined" ? preferences : {});
  // onlyPending: beside a rendered timeline, the legacy section exists
  // solely for client-owned calls still awaiting an answer (their
  // textarea lives here) — completed rows already show in the
  // timeline and must not duplicate.
  const allRows = toolRowsFor(m, i);
  const rows = opts?.onlyPending ? allRows.filter((r) => r.pending) : allRows;
  if (!rows.length) return "";
  const k = m._m ?? {};
  const cap = Number.isFinite(p.toolOutputChars) ? p.toolOutputChars : TOOL_ARG_CHARS;
  const pending = rows.some((r) => r.pending);
  const groupOpen = k.tcOpen ?? (pending || p.toolCallsExpanded === true);
  const rowsOpen = p.toolOutputExpanded === true;
  const names = [...new Set(rows.map((r) => r.name).filter(Boolean))];
  const running = rows.filter((r) => r.running).length;
  const failed = rows.filter((r) => r.ok === false).length;
  const tail = running ? `${running} running` : failed ? `${failed} failed` : "";
  // A call the dashboard still has to answer opens itself so its result box is reachable.
  const list = rows.map((row) => toolRowHtml(row, k.tcRows?.[row.key] ?? (row.pending || rowsOpen), cap, m)).join("");
  const answer = pending
    ? `<div class="row"><button class="btn" data-act="results">send ${rows.length} result${rows.length > 1 ? "s" : ""}</button></div>`
    : "";
  return `<details class="tc-group" data-tools="${rows.length}"${groupOpen ? " open" : ""}><summary><span class="tcg-count">${rows.length} tool call${rows.length === 1 ? "" : "s"}</span><span class="dim">${esc(names.join(", ") || "names not saved")}</span>${tail ? `<span class="dim ${failed ? "err" : ""}">${esc(tail)}</span>` : ""}</summary><div class="tc-list">${list}${answer}</div></details>`;
}
// ---- end tool calls ----
