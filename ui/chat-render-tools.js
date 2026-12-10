// Tool-call rendering for the chat transcript: the collapsed list under an
// answer, the per-call rows inside it, and the diff previews they carry.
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

/** Tool calls of one assistant turn, in order, as plain data. */
function toolRowsFor(m, i) {
  const k = m._m ?? {};
  const answered = new Map();
  for (const r of toolResultsFor(i)) answered.set(r.tool_call_id, textOf(r.content));
  const rows = [];
  const seen = new Set();
  for (const [j, t] of (k.executed ?? []).entries()) {
    if (t.id) seen.add(t.id);
    const running = t.status === "running";
    rows.push({
      key: toolKey(t, j),
      callId: t.id ?? "",
      name: t.tool ?? t.name ?? "tool",
      request: t.arguments ?? t.function?.arguments ?? "",
      response: typeof t.result === "string" || t.result == null ? t.result : prettyToolText(t.result),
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
    });
  }
  for (const [j, t] of (m.tool_calls ?? []).entries()) {
    if (t.id && seen.has(t.id)) continue;
    const known = t.id ? answered.get(t.id) : undefined;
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
    });
  }
  return rows;
}

/** One tool call: a summary line that opens into its request and response. */
function toolRowHtml(row, open, cap) {
  const meta = [row.round ? `round ${esc(row.round)}` : "", esc(row.status), Number.isFinite(row.ms) ? ms(row.ms) : ""].filter(Boolean).join(" · ");
  const body = [];
  const diff = row.diff ?? renderToolDiffHtml(row.name, row.request);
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
  return `<details class="tc" data-tc="${esc(row.key)}"${open ? " open" : ""}><summary><b>${esc(row.name)}</b><span class="dim">${meta}</span></summary><div class="tc-body">${body.join("")}</div></details>`;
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
  const list = rows.map((row) => toolRowHtml(row, k.tcRows?.[row.key] ?? (row.pending || rowsOpen), cap)).join("");
  const answer = pending
    ? `<div class="row"><button class="btn" data-act="results">send ${rows.length} result${rows.length > 1 ? "s" : ""}</button></div>`
    : "";
  return `<details class="tc-group" data-tools="${rows.length}"${groupOpen ? " open" : ""}><summary><span class="tcg-count">${rows.length} tool call${rows.length === 1 ? "" : "s"}</span><span class="dim">${esc(names.join(", "))}</span>${tail ? `<span class="dim ${failed ? "err" : ""}">${esc(tail)}</span>` : ""}</summary><div class="tc-list">${list}${answer}</div></details>`;
}
// ---- end tool calls ----
function _toolArgsObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}
function _unifiedDiffFromEdit(oldText, newText, path) {
  const a = String(oldText ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText ?? '').replace(/\r\n/g, '\n').split('\n');
  // Small LCS diff for readable preview; fall back to a simple replace hunk.
  const max = 4000;
  const A = a.length > max ? a.slice(0, max) : a;
  const B = b.length > max ? b.slice(0, max) : b;
  const n = A.length, m = B.length;
  let rows;
  if (n * m <= 250000) {
    const dp = Array(n + 1);
    for (let i = 0; i <= n; i++) { dp[i] = new Uint16Array(m + 1); }
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    rows = [];
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && A[i] === B[j]) { rows.push({ t: ' ', s: A[i] }); i++; j++; }
      else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) { rows.push({ t: '+', s: B[j++] }); }
      else { rows.push({ t: '-', s: A[i++] }); }
    }
  } else {
    rows = [];
    for (const s of A) rows.push({ t: '-', s });
    for (const s of B) rows.push({ t: '+', s });
  }
  // Trim long unchanged context, keep 3 lines around changes.
  const keep = new Array(rows.length).fill(false);
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].t === ' ') continue;
    for (let k = Math.max(0, i - 3); k <= Math.min(rows.length - 1, i + 3); k++) keep[k] = true;
  }
  const out = [];
  const p = String(path || 'file');
  out.push(`--- a/${p}`);
  out.push(`+++ b/${p}`);
  let i = 0;
  while (i < rows.length) {
    while (i < rows.length && !keep[i]) i++;
    if (i >= rows.length) break;
    let j = i;
    while (j < rows.length && keep[j]) j++;
    // Count old/new lines in hunk.
    let oldN = 0, newN = 0;
    for (let k = i; k < j; k++) { if (rows[k].t !== '+') oldN++; if (rows[k].t !== '-') newN++; }
    out.push(`@@ -${1} +${1} @@`);
    if (i > 0) out.push(' @@ ...');
    for (let k = i; k < j; k++) out.push(rows[k].t + rows[k].s);
    if (j < rows.length) out.push(' @@ ...');
    i = j;
  }
  if (a.length > max || b.length > max) out.push('... diff preview truncated (file too large for live preview)');
  return out.join('\n');
}
function toolDiffPreview(name, argsRaw) {
  const args = _toolArgsObj(argsRaw);
  if (!args) return '';
  const n = String(name || '');
  // Unified diff patch passed directly.
  if ((n === 'fs_patch' || n === 'patch' || n === 'apply_patch' || n === 'edit_file' || n === 'modify_file') && typeof args.patch === 'string' && args.patch.trim()) {
    const p = String(args.path || 'file');
    const patch = args.patch.includes('diff --git') || args.patch.startsWith('--- ') ? args.patch : `--- a/${p}\n+++ b/${p}\n${args.patch}`;
    return { kind: 'diff', path: p, diff: patch };
  }
  // Structured edits.
  if ((n === 'fs_patch' || n === 'patch' || n === 'edit_file' || n === 'apply_patch' || n === 'modify_file') && Array.isArray(args.edits) && args.edits.length) {
    const p = String(args.path || 'file');
    const parts = [];
    for (const e of args.edits.slice(0, 8)) {
      if (e && typeof e === 'object' && ('old' in e || 'new' in e) && ('start_line' in e === false)) {
        parts.push(_unifiedDiffFromEdit(String(e.old ?? ''), String(e.new ?? ''), p));
      } else if (e && typeof e === 'object' && ('start_line' in e || 'end_line' in e)) {
        parts.push(`--- a/${p}\n+++ b/${p}\n@@ -${e.start_line ?? '?'} +${e.start_line ?? '?'} @@\n+${String(e.new ?? '').split('\n').join('\n+')}`);
      } else {
        parts.push(`--- a/${p}\n+++ b/${p}\n@@\n+ ${esc(String(typeof e === 'string' ? e : JSON.stringify(e)).slice(0, 200))}`);
      }
    }
    return { kind: 'diff', path: p, diff: parts.join('\n') };
  }
  // File write/create: show as an all-addition patch preview.
  if ((n === 'fs_write' || n === 'write_file' || n === 'save_file' || n === 'create_file') && typeof args.content === 'string') {
    const p = String(args.path || 'file');
    const mode = String(args.mode || 'write');
    const lines = args.content.replace(/\r\n/g, '\n').split('\n');
    const cap = 120;
    const body = lines.slice(0, cap).map((l) => `+${l}`).join('\n');
    const more = lines.length > cap ? `\n+... (${lines.length - cap} more lines)` : '';
    return { kind: 'diff', path: p, diff: `--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${lines.length} @@ ${mode === 'append' ? '(append)' : '(write)'}\n${body}${more}` };
  }
  // Full-file rewrite via generic edit tools.
  if ((n === 'edit_file' || n === 'modify_file') && typeof args.new_text === 'string' && typeof args.old_text === 'string') {
    const p = String(args.path || 'file');
    return { kind: 'diff', path: p, diff: _unifiedDiffFromEdit(args.old_text, args.new_text, p) };
  }
  return '';
}
function renderToolDiffHtml(name, argsRaw) {
  const info = toolDiffPreview(name, argsRaw);
  if (!info || !info.diff) return '';
  // Reuse highlightCode for diff rendering.
  const highlighted = typeof highlightCode === 'function' ? highlightCode(info.diff, 'diff') : esc(info.diff);
  return `<div class="tc-diff code-block diff-block"><div class="code-bar"><span class="lang"><span class="code-dot"></span>diff · ${esc(info.path)}</span><div class="actions"><button class="btn q btn-copy-diff" title="Copy as patch/diff">Copy patch</button></div></div><pre><code class="language-diff">${highlighted}</code></pre></div>`;
}
