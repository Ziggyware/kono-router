// Timeline diff rendering for the chat transcript: unified-diff previews
// for file-edit rows (synthesized from request args or rendered from the
// real server diff) and the tl-diff grid with gutters and collapsed hunks.
// Split out of ui/chat-render-tools.js to stay under the 24 KB cohesive
// ceiling; loaded right after it. Classic script: the functions are called
// at paint time by ui/chat-render.js, so load order against the tools slice
// only matters for the bundle markers, not for evaluation.
// ---- timeline diff ----
function _toolArgsObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}
/** Unified diff for one edit. `full` keeps every context line (timeline
 *  path, where the renderer collapses long runs itself); the default trims
 *  context to 3 lines around each change for the legacy tool section. */
function _unifiedDiffFromEdit(oldText, newText, path, full = false) {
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
  // Old/new 1-based line number at each row position, so hunk headers carry
  // the real starts instead of a hardcoded @@ -1 +1 @@.
  const oldAt = [0], newAt = [0];
  for (let k = 0; k < rows.length; k++) {
    oldAt.push(oldAt[k] + (rows[k].t !== '+' ? 1 : 0));
    newAt.push(newAt[k] + (rows[k].t !== '-' ? 1 : 0));
  }
  // Unified range: count 1 omits ",1"; count 0 anchors at the line before.
  const fmtRange = (start, count, before) => count === 0 ? `${before},0` : count === 1 ? `${start}` : `${start},${count}`;
  // Trim long unchanged context, keep 3 lines around changes.
  const keep = new Array(rows.length).fill(Boolean(full));
  if (!full) {
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].t === ' ') continue;
      for (let k = Math.max(0, i - 3); k <= Math.min(rows.length - 1, i + 3); k++) keep[k] = true;
    }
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
    out.push(`@@ -${fmtRange(oldAt[i] + 1, oldN, oldAt[i])} +${fmtRange(newAt[i] + 1, newN, newAt[i])} @@`);
    if (i > 0) out.push(' @@ ...');
    for (let k = i; k < j; k++) out.push(rows[k].t + rows[k].s);
    if (j < rows.length) out.push(' @@ ...');
    i = j;
  }
  if (a.length > max || b.length > max) out.push('... diff preview truncated (file too large for live preview)');
  return out.join('\n');
}
function toolDiffPreview(name, argsRaw, opts) {
  const args = _toolArgsObj(argsRaw);
  if (!args) return '';
  const n = String(name || '');
  const full = Boolean(opts?.full);
  // Unified diff patch passed directly. A gutter needs real @@ starts:
  // a headerless patch walks from line 1 in tlDiffLines, and those
  // numbers would be assumed, not real — so gutter stays off.
  if ((n === 'fs_patch' || n === 'patch' || n === 'apply_patch' || n === 'edit_file' || n === 'modify_file') && typeof args.patch === 'string' && args.patch.trim()) {
    const p = String(args.path || 'file');
    const patch = args.patch.includes('diff --git') || args.patch.startsWith('--- ') ? args.patch : `--- a/${p}\n+++ b/${p}\n${args.patch}`;
    return { kind: 'diff', path: p, diff: patch, gutter: /^@@ /m.test(patch), synth: 'patch' };
  }
  // Structured edits.
  if ((n === 'fs_patch' || n === 'patch' || n === 'edit_file' || n === 'apply_patch' || n === 'modify_file') && Array.isArray(args.edits) && args.edits.length) {
    const p = String(args.path || 'file');
    const parts = [];
    let gutter = true;
    for (const e of args.edits) {
      if (e && typeof e === 'object' && ('old' in e || 'new' in e) && ('start_line' in e === false)) {
        parts.push(_unifiedDiffFromEdit(String(e.old ?? ''), String(e.new ?? ''), p, full));
        gutter = false; // snippet diff: its line 1 is not the file's line 1
      } else if (e && typeof e === 'object' && ('start_line' in e || 'end_line' in e)) {
        parts.push(`--- a/${p}\n+++ b/${p}\n@@ -${e.start_line ?? '?'} +${e.start_line ?? '?'} @@\n+${String(e.new ?? '').split('\n').join('\n+')}`);
      } else {
        parts.push(`--- a/${p}\n+++ b/${p}\n@@\n+ ${esc(String(typeof e === 'string' ? e : JSON.stringify(e)).slice(0, 200))}`);
        gutter = false;
      }
    }
    return { kind: 'diff', path: p, diff: parts.join('\n'), gutter, synth: 'edits' };
  }
  // File write/create: show as an all-addition patch preview.
  if ((n === 'fs_write' || n === 'write_file' || n === 'save_file' || n === 'create_file') && typeof args.content === 'string') {
    const p = String(args.path || 'file');
    const mode = String(args.mode || 'write');
    const lines = args.content.replace(/\r\n/g, '\n').split('\n');
    const cap = 2000;
    const body = lines.slice(0, cap).map((l) => `+${l}`).join('\n');
    const more = lines.length > cap ? `\n+... (${lines.length - cap} more lines)` : '';
    return { kind: 'diff', path: p, diff: `--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${lines.length} @@ ${mode === 'append' ? '(append)' : '(write)'}\n${body}${more}`, gutter: true, synth: 'write' };
  }
  // Full-file rewrite via generic edit tools.
  if ((n === 'edit_file' || n === 'modify_file') && typeof args.new_text === 'string' && typeof args.old_text === 'string') {
    const p = String(args.path || 'file');
    return { kind: 'diff', path: p, diff: _unifiedDiffFromEdit(args.old_text, args.new_text, p, full), gutter: false, synth: 'rewrite' };
  }
  return '';
}
/** Render a raw unified diff as the legacy tool-section diff panel. */
function renderRawDiffHtml(diff, path) {
  const highlighted = typeof highlightCode === 'function' ? highlightCode(diff, 'diff') : esc(diff);
  return `<div class="tc-diff code-block diff-block"><div class="code-bar"><span class="lang"><span class="code-dot"></span>diff · ${esc(path)}</span><div class="actions"><button class="btn q btn-copy-diff" title="Copy as patch/diff">Copy patch</button></div></div><pre><code class="language-diff">${highlighted}</code></pre></div>`;
}
function renderToolDiffHtml(name, argsRaw) {
  const info = toolDiffPreview(name, argsRaw);
  if (!info || !info.diff) return '';
  return renderRawDiffHtml(info.diff, info.path);
}

// Tools that change a file, for timeline edit rows.
const EDIT_TOOL_NAMES = new Set(["fs_patch", "patch", "apply_patch", "edit_file", "modify_file", "fs_write", "write_file", "save_file", "create_file"]);

/** +N/−M/×H counted from the RENDERED diff lines (---/+++ headers and the
 *  "+... (N more lines)" cap marker are not additions/removals). */
function tlDiffStats(diff) {
  const text = String(diff ?? "");
  if (!text.trim()) return { added: 0, removed: 0, hunks: 0, truncated: false };
  const lines = text.split("\n");
  let added = 0, removed = 0, hunks = 0;
  for (const line of lines) {
    if (/^@@ /.test(line)) { hunks++; continue; }
    if (line.startsWith("+") && !line.startsWith("+++") && !/^\+... \(\d+ more lines\)/.test(line)) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  const truncated = text.includes("diff preview truncated") || /\+... \(\d+ more lines\)/.test(text) || text.trim() === "(diff too large)";
  return { added, removed, hunks, truncated };
}

/** Parse a unified diff into classified lines with old/new numbers.
 *  Headerless whole-file lineDiffs walk from line 1; @@ headers set the
 *  real starts. Never fabricates numbers: a line with no number gets "". */
function tlDiffLines(text) {
  const raw = String(text ?? "").split("\n");
  if (raw.length && raw[raw.length - 1] === "") raw.pop();
  const lines = [];
  const hunks = [];
  let oldLine = 1, newLine = 1;
  for (const t of raw) {
    const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(t);
    if (hm) {
      const oldStart = Number(hm[1]), oldCount = hm[2] == null ? 1 : Number(hm[2]);
      const newStart = Number(hm[3]), newCount = hm[4] == null ? 1 : Number(hm[4]);
      hunks.push({ index: lines.length, oldStart, oldCount, newStart, newCount });
      lines.push({ kind: "hunk", text: t, old: "", new: "" });
      oldLine = oldCount === 0 ? oldStart + 1 : oldStart;
      newLine = newCount === 0 ? newStart + 1 : newStart;
      continue;
    }
    if (/^--- |^\+\+\+ |^diff --git |^index |^(?:new|deleted) file mode|^similarity index |^rename (?:from|to) |^(?:old|new) mode |^\\ No newline/.test(t)) {
      lines.push({ kind: "meta", text: t, old: "", new: "" });
      continue;
    }
    if (/^ @@ \.\.\./.test(t)) { lines.push({ kind: "sep", text: t, old: "", new: "" }); continue; }
    if (/^\+... \(\d+ more lines\)/.test(t) || /^\.\.\. diff preview truncated/.test(t) || t === "(diff too large)") {
      lines.push({ kind: "note", text: t, old: "", new: "" });
      continue;
    }
    if (t.startsWith("+")) { lines.push({ kind: "add", text: t, old: "", new: String(newLine) }); newLine++; continue; }
    if (t.startsWith("-")) { lines.push({ kind: "del", text: t, old: String(oldLine), new: "" }); oldLine++; continue; }
    lines.push({ kind: "ctx", text: t, old: String(oldLine), new: String(newLine) });
    oldLine++; newLine++;
  }
  // Dropped-line counts for legacy ' @@ ...' separators, from the real
  // hunk headers around them; null when the count cannot be derived.
  for (let idx = 0; idx < lines.length; idx++) {
    if (lines[idx].kind !== "sep") continue;
    let hi = -1;
    for (let h = 0; h < hunks.length; h++) if (hunks[h].index <= idx) hi = h;
    const hunk = hunks[hi];
    if (!hunk) { lines[idx].dropped = null; continue; }
    let at = hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart;
    let consumed = false;
    for (let k = hunk.index + 1; k < idx; k++) {
      if (lines[k].kind === "del" || lines[k].kind === "ctx") { at++; consumed = true; }
    }
    if (!consumed) lines[idx].dropped = Math.max(0, hunk.oldStart - 1);
    else if (hunks[hi + 1]) lines[idx].dropped = Math.max(0, hunks[hi + 1].oldStart - at);
    else lines[idx].dropped = null;
  }
  let max = 1;
  for (const l of lines) {
    if (l.old) max = Math.max(max, Number(l.old));
    if (l.new) max = Math.max(max, Number(l.new));
  }
  const width = String(max).length;
  const pad = (v) => v === "" ? " ".repeat(width) : String(v).padStart(width, " ");
  for (const l of lines) l.gutter = `${pad(l.old)} ${pad(l.new)}`;
  return lines;
}

function tlDiffSegmentHtml(lines, showGutter, hidden, hunkId) {
  const code = lines.map((l) => l.text).join("\n");
  const highlighted = typeof highlightCode === "function" ? highlightCode(code, "diff") : esc(code);
  const hiddenAttr = hidden ? ` hidden data-tl-hunk="${esc(hunkId)}"` : "";
  const gutter = showGutter
    ? `<pre class="tl-gutter"${hiddenAttr}>${lines.map((l) => esc(l.gutter)).join("\n")}</pre>`
    : "";
  return `${gutter}<pre${hiddenAttr}><code class="language-diff">${highlighted}</code></pre>`;
}

/** Render a unified diff as a tl-diff-grid: old/new gutter column OUTSIDE
 *  <pre><code> (so highlightCode's exact-text guarantee holds), long
 *  context runs collapsed into "… N more lines" buttons whose lines stay
 *  hidden in the DOM, legacy ' @@ ...' separators replaced by the same
 *  buttons. No gutter at all when the starts are not real or the diff was
 *  truncated — numbers are never fabricated. */
function tlDiffHtml(diff, opts) {
  const text = String(diff ?? "");
  if (!text.trim()) return "";
  const showGutter = Boolean(opts?.gutter) && !opts?.truncated;
  const key = String(opts?.key ?? "diff");
  const parsed = tlDiffLines(text);
  const rows = [];
  let hunkSeq = 0, sepSeq = 0;
  let i = 0;
  while (i < parsed.length) {
    const line = parsed[i];
    if (line.kind === "sep") {
      sepSeq++;
      rows.push({ kind: "sep", id: `${key}-sep${sepSeq}`, n: line.dropped ?? null });
      i++;
      continue;
    }
    if (line.kind === "ctx") {
      let j = i;
      while (j < parsed.length && parsed[j].kind === "ctx") j++;
      const run = parsed.slice(i, j);
      if (run.length > 6) {
        rows.push({ kind: "lines", lines: run.slice(0, 3) });
        hunkSeq++;
        rows.push({ kind: "hidden", id: `${key}-h${hunkSeq}`, n: run.length - 6, lines: run.slice(3, run.length - 3) });
        rows.push({ kind: "lines", lines: run.slice(run.length - 3) });
      } else {
        rows.push({ kind: "lines", lines: run });
      }
      i = j;
      continue;
    }
    // Consecutive non-context lines share one segment (one gutter/code pair).
    let j = i;
    while (j < parsed.length && parsed[j].kind !== "ctx" && parsed[j].kind !== "sep") j++;
    rows.push({ kind: "lines", lines: parsed.slice(i, j) });
    i = j;
  }
  const out = ['<div class="tl-diff-grid">'];
  for (const row of rows) {
    if (row.kind === "sep") {
      const label = row.n != null ? `… ${row.n} more lines` : "… more lines";
      out.push(`<div role="button" tabindex="0" class="tl-hunk" data-tl-hunk="${esc(row.id)}" aria-expanded="false"${row.n != null ? ` data-tl-n="${row.n}"` : ""}>${esc(label)}</div>`);
      continue;
    }
    if (row.kind === "hidden") {
      out.push(`<div role="button" tabindex="0" class="tl-hunk" data-tl-hunk="${esc(row.id)}" aria-expanded="false" data-tl-n="${row.n}">… ${row.n} more lines</div>`);
      out.push(tlDiffSegmentHtml(row.lines, showGutter, true, row.id));
      continue;
    }
    out.push(tlDiffSegmentHtml(row.lines, showGutter, false, null));
  }
  out.push("</div>");
  return out.join("");
}

/** Resolve a call row's edit display. Priority: (1) real server diff from
 *  the answered role:"tool" message, (2) honest synthesis from the request
 *  args, (3) null — plain "Used <name>" row, no Edit form. */
function tlEditInfoForRow(row) {
  if (!row || !EDIT_TOOL_NAMES.has(String(row.name || ""))) return null;
  if (row.ok === false) return null; // failed: error state, no diff
  const args = _toolArgsObj(row.request);
  const argPath = args && typeof args.path === "string" ? args.path : "";
  const path = row.serverPath || argPath || String(row.name || "");
  if (row.serverChanged === false) return { kind: "nochange", path, diff: "", truncated: false, gutter: false, note: "" };
  if (row.serverDiff) {
    return { kind: "server", path, diff: row.serverDiff, truncated: tlDiffStats(row.serverDiff).truncated, gutter: true, note: "" };
  }
  const preview = toolDiffPreview(row.name, row.request, { full: true });
  if (!preview || typeof preview !== "object" || !preview.diff) return null;
  const stats = tlDiffStats(preview.diff);
  const created = row.serverCreated === true || String(row.name || "") === "create_file" || (args && String(args.mode || "") === "create");
  let note = "";
  if (preview.synth === "write") note = created ? "New file" : "Previous content not recorded — showing added lines only";
  else note = row.resultTruncated ? "Preview from request (result truncated)" : "Preview from request";
  return { kind: "synth", path: preview.path || path, diff: preview.diff, truncated: stats.truncated, gutter: Boolean(preview.gutter), note };
}
// ---- end timeline diff ----
