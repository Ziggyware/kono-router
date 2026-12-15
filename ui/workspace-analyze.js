// ---- advanced source-code analysis (per file type, cross-file) ------------
// A lightweight language-aware index over every text file in the workspace:
// find-in-files and go-to-definition work across file types; semantic rename
// is intentionally restricted to local JS/TS bindings in the open buffer; build-time diagnostics come from ws_check and run-time ones from the
// live preview report. Heavier checks (full TS checker) run server-side.
function langOf(path) {
  const p = String(path || "").toLowerCase();
  const base = p.split("/").pop();
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "makefile";
  const ext = base.includes(".") ? base.split(".").pop() : "";
  const map = { js:"js", mjs:"js", cjs:"js", jsx:"js", ts:"ts", tsx:"ts", mts:"ts", cs:"cs", csx:"cs", html:"html", htm:"html", xml:"xml", xaml:"xml", svg:"xml", csproj:"xml", config:"xml", props:"xml", targets:"xml", css:"css", scss:"scss", less:"less", json:"json", jsonc:"json", py:"python", sh:"bash", bash:"bash", zsh:"bash", sql:"sql", md:"markdown", markdown:"markdown", yml:"yaml", yaml:"yaml", ini:"ini", toml:"ini", java:"java", c:"c", h:"c", cpp:"cpp", hpp:"cpp", go:"go", rs:"rust", php:"php", rb:"ruby", swift:"swift", kt:"kotlin", kts:"kotlin", lua:"lua", pl:"perl", r:"r", scala:"scala", ps1:"powershell", graphql:"graphql", gql:"graphql", vb:"vbnet", m:"objectivec", dart:"dart", ex:"elixir", exs:"elixir", erl:"erlang", hs:"haskell", clj:"clojure", groovy:"groovy", diff:"diff", patch:"diff", glsl:"glsl", frag:"glsl", vert:"glsl", geom:"glsl", comp:"glsl", tesc:"glsl", tese:"glsl", wgsl:"glsl", hlsl:"hlsl", hlsli:"hlsl", fx:"hlsl", cg:"hlsl", cginc:"hlsl", shader:"glsl" };
  return map[ext] || "";
}
const ANALYZE_RE = /\.(m?js|jsx|tsx?|mts|cjs|py|html?|css|json|sh|sql|ya?ml|md|glsl|frag|vert|geom|comp|hlsl|hlsli|fx|cg|cginc|wgsl|shader)$/i;
async function wspAllText() {
  const todo = wsFiles.filter((f) => ANALYZE_RE.test(f.path) && (wsp.cache.get(f.path)?.sig !== wspSig(f) || !wsp.cache.has(f.path)));
  if (todo.length) await wspFetch(todo);
  const out = new Map();
  for (const f of wsFiles) {
    if (!ANALYZE_RE.test(f.path)) continue;
    const c = wsp.cache.get(f.path);
    if (c && !c.binary && typeof c.content === "string") out.set(f.path, c.content);
  }
  return out;
}
const DEF_RES = {
  js: /\b(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g,
  python: /\b(?:def|class)\s+([A-Za-z_]\w*)/g,
};
function wspSymbolIndex(files) {
  const idx = new Map();
  for (const [path, content] of files) {
    const lang = langOf(path);
    const re = DEF_RES[lang === "python" ? "python" : "js"];
    if (!/\.(m?js|jsx|tsx?|mts|cjs|py)$/.test(path)) continue;
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(lines[i]))) {
        const name = m[1];
        if (!idx.has(name)) idx.set(name, []);
        idx.get(name).push({ path, line: i + 1, kind: m[0].trim().split(/\s+/)[0] });
      }
    }
  }
  return idx;
}
function wiShowResults(title, rows) {
  let box = $("#wi-results");
  if (!box) {
    // When no file is open the editor didn't render a results container; create one.
    const edPane = $("#wsp-ed");
    if (!edPane) return;
    box = document.createElement('div');
    box.id = 'wi-results';
    box.className = 'wi-results';
    edPane.prepend(box);
  }
  box._rows = rows;
  if (!box._delegated) {
    box._delegated = true;
    box.addEventListener("click", (e) => {
      if (e.target.closest("#wi-res-x")) { box.hidden = true; return; }
      const b = e.target.closest(".wi-res");
      if (!b) return;
      const r = box._rows?.[Number(b.dataset.i)];
      if (r?.loc) wspGoto(r.loc);
    });
  }
  box.hidden = false;
  box.innerHTML = `<div class="wi-res-h"><b>${esc(title)}</b><span class="dim" style="margin-left:auto;font-size:11px">${rows.length} shown</span><button class="btn q" id="wi-res-x" title="Close">✕</button></div>` +
    (rows.length
      ? rows.map((r, i) => `<button class="wi-res" data-i="${i}" title="${esc(r.loc ? `${r.loc.path}:${r.loc.line || ""}` : r.text)}"><span class="${r.sev === "error" ? "no" : r.sev === "warning" ? "warn" : "dim"}">${r.sev === "error" ? "✖" : r.sev === "warning" ? "⚠" : "•"}</span> ${esc(r.text)}</button>`).join("")
      : `<div class="dim" style="padding:4px 4px;font-size:11.5px">no results</div>`);
}
async function wiFind() {
  const q = window.prompt("Find in all workspace files (case-insensitive):");
  if (!q) return;
  const files = await wspAllText();
  const ql = q.toLowerCase();
  const rows = [];
  for (const [path, content] of files) {
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(ql)) rows.push({ sev: "log", text: `${path}:${i + 1}  ${lines[i].trim().slice(0, 140)}`, loc: { path, line: i + 1 } });
    }
  }
  wiShowResults(`find “${q}” — ${rows.length} match${rows.length === 1 ? "" : "es"} in ${files.size} file(s)`, rows.slice(0, 300));
}
// Search the listed workspace with explicit bounds and report partial results.
async function wiWorkspaceFind(query, rawFilters, opts, active = () => true) {
  if (!query || query.length > 500 || /[\r\n]/.test(query)) throw new Error('Enter a single-line search text (up to 500 characters)');
  const filters = findParseFilters(rawFilters), session = sessionId(), base = apiBase();
  const editor = $("#wi-ed"), editedPath = wsp.editing, buffer = editor?.value;
  const listing = await wsExec('fs_list', { limit: 1000 });
  if (!active() || session !== sessionId() || base !== apiBase()) throw new Error('Search canceled: session or view changed');
  if (!Array.isArray(listing.files)) throw new Error('Workspace listing unavailable');
  const matching = listing.files.filter((f) => findMatchesPath(f.path, filters));
  const chosen = []; let bytes = 0, skipped = 0;
  for (const f of matching) {
    if (!Number.isSafeInteger(f.bytes) || f.bytes < 0 || bytes + f.bytes > 16_000_000) { skipped++; continue; }
    chosen.push(f); bytes += f.bytes;
  }
  await wspFetch(chosen.filter((f) => wsp.cache.get(f.path)?.sig !== wspSig(f)));
  if (!active() || session !== sessionId() || base !== apiBase() || wsp.editing !== editedPath || (editor && editor.value !== buffer)) throw new Error('Search canceled: editor, session or view changed');
  const rows = []; let matchedLines = 0, searched = 0, unavailable = 0, filesHit = 0;
  for (const f of chosen) {
    const cached = wsp.cache.get(f.path);
    if (!cached || cached.sig !== wspSig(f)) { unavailable++; continue; }
    if (cached.binary) continue;
    const content = f.path === editedPath && editor ? buffer : cached.content;
    if (typeof content !== 'string') { unavailable++; continue; }
    searched++;
    let fileHits = 0;
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const hits = findTextMatches(lines[i], query, opts);
      if (!hits.length) continue;
      matchedLines++;
      fileHits++;
      if (rows.length < 300) rows.push({ sev: 'log', text: `${f.path}:${i + 1}:${hits[0].at + 1}  ${lines[i].trim().slice(0, 160)}`, loc: { path: f.path, line: i + 1, col: hits[0].at + 1, len: hits[0].len } });
    }
    if (fileHits) filesHit++;
  }
  const unlisted = Number.isSafeInteger(listing.total_files) ? Math.max(0, listing.total_files - listing.files.length) : null;
  const warnings = [skipped ? `${skipped} file(s) skipped by 16 MB limit` : '', unavailable ? `${unavailable} file(s) unavailable` : '', unlisted === null ? 'listing completeness unknown' : unlisted ? `${unlisted} unlisted file(s)` : '', matchedLines > 300 ? 'first 300 matching lines shown' : ''].filter(Boolean);
  const summary = `Found ${matchedLines} matching line${matchedLines === 1 ? '' : 's'} in ${filesHit} file${filesHit === 1 ? '' : 's'} (searched ${searched}${warnings.length ? '; ' + warnings.join('; ') : ''}).`;
  if (!opts?.quiet) wiShowResults(`workspace find “${query}” — ${matchedLines} matching line${matchedLines === 1 ? '' : 's'} in ${filesHit} file${filesHit === 1 ? '' : 's'}${warnings.length ? ' · ' + warnings.join('; ') : ''}`, rows);
  opts?.onRows?.(rows, summary);
  return summary;
}
function wiWordAtCaret() {
  const ed = $("#wi-ed");
  if (!ed) return "";
  const s = ed.selectionStart, v = ed.value;
  const isW = (ch) => /[\w$]/.test(ch);
  let a = s, b = s;
  while (a > 0 && isW(v[a - 1])) a--;
  while (b < v.length && isW(v[b])) b++;
  return v.slice(a, b);
}
async function wiGoDef() {
  const w = wiWordAtCaret();
  if (!w) { toast("put the caret on a symbol first"); return; }
  const files = await wspAllText();
  const idx = wspSymbolIndex(files);
  const defs = idx.get(w) ?? [];
  const rows = defs.map((d) => ({ sev: "log", text: `${d.kind} ${w} — ${d.path}:${d.line}`, loc: { path: d.path, line: d.line } }));
  // fall back to every occurrence when no declaration was indexed
  if (!rows.length) {
    for (const [path, content] of files) {
      const re = new RegExp(`\\b${w.replace(/\$/g, "\\$")}\\b`, "g");
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        if (re.test(lines[i])) rows.push({ sev: "log", text: `${w} — ${path}:${i + 1}`, loc: { path, line: i + 1 } });
      }
    }
  }
  wiShowResults(`go to definition of “${w}” — ${rows.length} location${rows.length === 1 ? "" : "s"}`, rows.slice(0, 300));
}
function wiSemanticRefs() {
  const ed = $("#wi-ed");
  if (!ed) { toast("open a file first", true); return; }
  const path = wsp.editing, source = ed.value;
  const occurrences = globalThis.editorWordOccurrences?.(source, ed.selectionStart, 300) ?? [];
  if (!occurrences.length) { toast("put the caret on a word first", true); return; }
  const word = source.slice(occurrences[0].start, occurrences[0].end);
  const rows = occurrences.slice(0, 300).map((o) => {
    const line = source.slice(0, o.start).split('\n').length;
    const lineStart = source.lastIndexOf('\n', o.start - 1) + 1;
    const lineEnd = source.indexOf('\n', o.start);
    const text = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd).trim().slice(0, 140);
    return { sev: 'log', text: `${path}:${line} · ${text}`, loc: { path, line, col: o.start - lineStart + 1 } };
  });
  wiShowResults(`occurrences of “${word}” in open file — ${occurrences.length} (maximum 300 shown)`, rows);
}
async function wiRename() {
  const ed = $("#wi-ed"), path = wsp.editing;
  if (!ed || !path) return;
  const source = ed.value, offset = ed.selectionStart;
  const w = wiWordAtCaret();
  if (!w) { toast("put the caret inside a local identifier", true); return; }
  const nw = window.prompt(`Rename local symbol “${w}” in ${path} (preview before applying):`, w);
  if (nw === null || !nw.trim()) return;
  let worker, timer;
  try {
    const plan = await new Promise((resolve, reject) => {
      worker = new Worker('/ui/editor-refactor-worker.js');
      timer = setTimeout(() => reject(new Error("Rename analysis timed out.")), (globalThis.konoTiming?.('timing_workspace_analyze_1') ?? 30000));
      worker.onerror = () => reject(new Error("Rename analysis is unavailable."));
      worker.onmessage = ({ data }) => data.ok ? resolve(data.plan) : reject(new Error(data.error));
      worker.postMessage({ source, path, offset, newName: nw.trim() });
    });
    if (wsp.editing !== path || $("#wi-ed") !== ed || ed.value !== source) throw new Error("The editor changed during analysis; try again.");
    const lines = plan.lines.slice(0, 20).join(", ") + (plan.lines.length > 20 ? ", …" : "");
    const preview = plan.preview.map((p) => `Line ${p.line}:\n− ${p.before}\n+ ${p.after}`).join("\n\n");
    if (!window.confirm(`Rename ${plan.oldName} → ${plan.newName} in ${path}?\n\n${plan.count} occurrence(s), lines ${lines}.\n\n${preview}${plan.lines.length > plan.preview.length ? "\n\nAdditional changed lines omitted from preview." : ""}\n\nOnly the open buffer changes; save separately. Other files are not changed.`)) return;
    if (wsp.editing !== path || $("#wi-ed") !== ed || ed.value !== source) throw new Error("The editor changed before applying; try again.");
    ed.setRangeText(plan.next, 0, source.length, "preserve");
    ed.dispatchEvent(new Event("input", { bubbles: true }));
    ed.focus();
    toast(`Renamed ${plan.count} occurrence(s) in the buffer. Save to persist.`);
  } catch (e) { toast("rename: " + (e.message || String(e)), true); }
  finally { clearTimeout(timer); worker?.terminate(); }
}
/** Move the top-level value at the caret to another file, editing
 *  both: declaration lands exported in the target, source imports it
 *  back if still referenced. Both files are written; a failed second
 *  write rolls the first back. */
async function wiMoveValue() {
  const ed = $("#wi-ed"), path = wsp.editing;
  if (!ed || !path) return;
  const source = ed.value, offset = ed.selectionStart;
  const w = wiWordAtCaret();
  if (!w) { toast("put the caret inside a top-level declaration first", true); return; }
  const targetPath = window.prompt(`Move “${w}” from ${path} to which file? (existing or new path; both files are edited)`, "");
  if (targetPath === null || !targetPath.trim()) return;
  const dest = targetPath.trim().replace(/^\/+/, "");
  let worker, timer;
  try {
    const exists = wsFiles.some((f) => f.path === dest);
    const target = exists ? (await wsReadFull(dest)).content ?? "" : "";
    const plan = await new Promise((resolve, reject) => {
      worker = new Worker('/ui/editor-refactor-worker.js');
      timer = setTimeout(() => reject(new Error("Move analysis timed out.")), (globalThis.konoTiming?.('timing_workspace_analyze_1') ?? 30000));
      worker.onerror = () => reject(new Error("Move analysis is unavailable."));
      worker.onmessage = ({ data }) => data.ok ? resolve(data.plan) : reject(new Error(data.error));
      worker.postMessage({ op: "move", source, path, offset, target, targetPath: dest });
    });
    if (wsp.editing !== path || $("#wi-ed") !== ed || ed.value !== source) throw new Error("The editor changed during analysis; try again.");
    if (!window.confirm(`Move ${plan.kind} ${plan.name}: ${path} → ${dest}?\n\nBoth files are edited and saved.${plan.importedBack ? `\n${path} still uses ${plan.name}, so it gains an import from ${dest}.` : ""}${plan.deps.length ? `\n${dest} gains an import of ${plan.deps.join(", ")} from ${path}.` : ""}`)) return;
    await wsExec("fs_write", { path: dest, content: plan.nextTarget });
    try {
      await wsExec("fs_write", { path, content: plan.nextSource });
    } catch (e) {
      // Roll the target back so the value never exists in both/neither.
      if (exists) await wsExec("fs_write", { path: dest, content: target }).catch(() => {});
      else await wsExec("fs_delete", { path: dest }).catch(() => {});
      throw e;
    }
    wsp.cache.delete(path); wsp.cache.delete(dest);
    wsp.dirty = false; wsp.buffer = null;
    await wsRefresh(true);
    wspEdit(path, true);
    toast(`Moved ${plan.name} to ${dest} — both files saved.`);
  } catch (e) { toast("move: " + (e.message || String(e)), true); }
  finally { clearTimeout(timer); worker?.terminate(); }
}
/** Object lifecycle at the caret: defined / constructed / cloned /
 *  mutated / referenced, grouped in the results list. */
async function wiObjectLifecycle() {
  const ed = $("#wi-ed"), path = wsp.editing;
  if (!ed || !path) return;
  if (!wiWordAtCaret()) { toast("put the caret inside an identifier first", true); return; }
  let worker, timer;
  try {
    const plan = await new Promise((resolve, reject) => {
      worker = new Worker('/ui/editor-refactor-worker.js');
      timer = setTimeout(() => reject(new Error("Lifecycle analysis timed out.")), (globalThis.konoTiming?.('timing_workspace_analyze_1') ?? 30000));
      worker.onerror = () => reject(new Error("Lifecycle analysis is unavailable."));
      worker.onmessage = ({ data }) => data.ok ? resolve(data.plan) : reject(new Error(data.error));
      worker.postMessage({ op: "lifecycle", source: ed.value, path, offset: ed.selectionStart });
    });
    const order = ["defined", "constructed", "cloned", "mutated", "referenced"];
    const rows = order.flatMap((kind) => plan.entries.filter((e) => e.kind === kind)
      .map((e) => ({ sev: "log", text: `${kind} — ${path}:${e.line} · ${e.text}`, loc: { path, line: e.line, col: e.col } })));
    const summary = order.filter((k) => plan.counts[k]).map((k) => `${k} ${plan.counts[k]}`).join(" · ");
    wiShowResults(`lifecycle of “${plan.name}” — ${summary}`, rows.slice(0, 300));
  } catch (e) { toast("lifecycle: " + (e.message || String(e)), true); }
  finally { clearTimeout(timer); worker?.terminate(); }
}
async function wiDiagnostics() {
  const rows = [];
  try {
    const r = await wsExec("ws_check", { limit: 60 });
    for (const d of r.diagnostics ?? []) rows.push({ sev: d.severity === "error" ? "error" : "warning", text: `[build] ${d.path}:${d.line}:${d.col} — ${d.message}`, loc: { path: d.path, line: d.line, col: d.col } });
  } catch (e) { rows.push({ sev: "warning", text: `[build] ws_check unavailable: ${e.message}` }); }
  const run = wsp.run;
  if (run) {
    for (const e of run.errors.values()) rows.push({ sev: "error", text: `[runtime]${e.path ? ` ${e.path}${e.line ? ":" + e.line : ""}` : ""} — ${e.message}${e.count > 1 ? ` (×${e.count})` : ""}`, loc: e.path ? { path: e.path, line: e.line, col: e.col } : null });
    for (const w of run.warnings.values()) rows.push({ sev: "warning", text: `[runtime]${w.path ? ` ${w.path}${w.line ? ":" + w.line : ""}` : ""} — ${w.message}${w.count > 1 ? ` (×${w.count})` : ""}`, loc: w.path ? { path: w.path, line: w.line, col: w.col } : null });
  }
  wiShowResults(`diagnostics — ${rows.length} item(s) · build-time + run-time`, rows.slice(0, 300));
  if (!rows.length) toast("clean: no build-time or run-time diagnostics");
}
$("#wsp-insp")?.addEventListener("click", (e) => {
  if (e.target.id === "wi-ok") { wspAskApply(); return; }
  if (e.target.id === "wi-no") { wsp.ask = null; wspInspect(); return; }
  const a = e.target.closest("[data-a]")?.dataset.a;
  if (!a) return;
  const sel = wsp.sel;
  const base = sel && sel !== "/" ? (sel.endsWith("/") ? sel : wspDir(sel)) : "";
  if (a === "newfile") { wsp.ask = { kind: "newfile", label: "new file path", verb: "create", value: base }; wspInspect(); }
  else if (a === "newdir") { wsp.ask = { kind: "newdir", label: "new folder path", verb: "create", value: base }; wspInspect(); }
  else if (a === "rename") { wsp.ask = { kind: "rename", label: "new path", verb: "move", value: sel }; wspInspect(); }
  else if (a === "refresh") wsRefresh(true);
  else if (a === "delete") wspDelete(sel);
  else if (a === "edit") wspEdit(sel);
  else if (a === "entry") { wsp.entry = wspEntry() === sel && wsp.entry === sel ? "" : sel; wsp.page = ""; wspSave(); wspRenderTree(); wspInspect(); wspBuild(); }
  else if (a === "download") wspDownload(sel);
});
async function wspEdit(path, reload = false, at = null) {
  wspGuard(async () => {
    const seq = (wsp._editSeq = (wsp._editSeq || 0) + 1);
    wsp.sel = path; wsp.editing = path; wsp.dirty = false; wsp.buffer = null; wsp.stale = null; wsp.ask = null;
    const f = wsFiles.find((x) => x.path === path);
    if (reload || !f || wsp.cache.get(path)?.sig !== wspSig(f)) {
      try {
        const r = await wsReadFull(path);
        wsp.cache.set(path, { sig: f ? wspSig(f) : "", sha: r.sha256, content: r.content ?? "", binary: Boolean(r.binary), mime: r.mime || "" });
        if (seq !== wsp._editSeq) return;
      } catch (e) {
        if (seq !== wsp._editSeq) return;
        wsp.editing = null; toast("open failed: " + e.message, true); wspPanes(); return;
      }
    }
    if (wspIsMobile()) globalThis.wspKit?.tab?.("code");
    wspRenderTree(); wspInspect(); wspRenderEditor(true); wspTab("edit");
    const ed = $("#wi-ed");
    if (!ed) return;
    // Deliberate open/reload: view-state must not resurrect the old
    // caret/scroll/dirty text over the freshly loaded file.
    globalThis.konoViewState?.accept?.(ed);
    // Editor update/reopen: scroll, caret and selection come back exactly
    // where they were for this file; only a first-ever open starts at top.
    if (!at?.line) {
      if (globalThis.wspEditorViewRestore?.(ed, path)) { if (!wspIsMobile() && document.activeElement !== ed) ed.focus({ preventScroll: true }); globalThis.wspEditorViewRestore(ed, path); return; }
      ed.setSelectionRange(0, 0); if (!wspIsMobile()) ed.focus({ preventScroll: true }); ed.scrollTop = ed.scrollLeft = 0; return;
    }
    const lines = ed.value.split("\n");
    const n = Math.min(Math.max(1, at.line), lines.length);
    const start = lines.slice(0, n - 1).reduce((a, l) => a + l.length + 1, 0);
    ed.focus();
    ed.setSelectionRange(start + Math.max(0, Math.min((at.col || 1) - 1, lines[n - 1].length)), start + lines[n - 1].length);
    const lh = parseFloat(getComputedStyle(ed).lineHeight) || 18;
    const padTop = parseFloat(getComputedStyle(ed).paddingTop) || 0;
    ed.scrollTop = Math.max(0, padTop + (n - 4) * lh);
  });
}
async function wspSaveFile() {
  if (globalThis.improvementSaving?.()) { toast("wait for automatic validation/recovery to finish", true); return; }
  const path = wsp.editing;
  const ed = $("#wi-ed");
  if (!path || !ed) return;
  const saving = (wsp._saving ??= new Set());
  if (saving.has(path)) { (wsp._saveQueued ??= new Set()).add(path); return; }
  globalThis.editorFoldAll?.(ed, false); // never save the folded view
  // EditorConfig + save prefs (trim/final-newline/EOL), applied to the
  // buffer itself so what you see is what was saved; caret clamped.
  if (typeof editorApplySaveTransforms === "function") {
    const cfg = globalThis.editorConfigForPath?.path === path ? globalThis.editorConfigForPath.config : {};
    const next = editorApplySaveTransforms(ed.value, cfg, {
      path,
      trimTrailingWhitespace: typeof preferences !== "undefined" && preferences.editorTrimTrailingWhitespace,
      insertFinalNewline: typeof preferences !== "undefined" && preferences.editorInsertFinalNewline,
    });
    if (next !== ed.value) {
      const sel = [ed.selectionStart, ed.selectionEnd];
      ed.value = next;
      ed.setSelectionRange(Math.min(sel[0], next.length), Math.min(sel[1], next.length));
      wsp.buffer = next;
      // Programmatic set bypasses the highlight layer; dispatch so the
      // visible copy resyncs instead of showing pre-transform text.
      ed.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  const snapshot = ed.value;
  const savedContent = wsp.cache.get(path)?.content ?? "";
  if (snapshot === "" && savedContent !== "" && wsp._emptySaveArmed !== path) {
    // Erased editor must not silently overwrite a non-empty file.
    wsp._emptySaveArmed = path;
    toast(`${path} is empty in the editor but ${savedContent.length} chars on the server — restore it, or save again to really erase`, true);
    return;
  }
  wsp._emptySaveArmed = null;
  saving.add(path);
  try {
    const sha = wsp.cache.get(path)?.sha;
    const r = await wsExec("fs_write", { path, content: snapshot, ...(sha && wsp.stale !== path ? { expect_sha256: sha } : {}) });
    // Typing during the save must stay dirty: only clear when the
    // buffer still equals what was written.
    if (wsp.editing === path && $("#wi-ed")?.value === snapshot) {
      wsp.dirty = false; wsp.buffer = null;
    } else if (wsp.editing === path) {
      wsp.dirty = true; wsp.buffer = $("#wi-ed")?.value ?? wsp.buffer;
    }
    wsp.stale = null;
    wsp.cache.set(path, { sig: "", sha: r.sha256, content: snapshot, binary: false, mime: wsp.cache.get(path)?.mime || "" });
    const d = r.diagnostics?.[0];
    toast(`saved ${path} · ${r.bytes} B${d ? ` · ${r.diagnostics.length} problem${r.diagnostics.length > 1 ? "s" : ""}: line ${d.line}: ${d.message}` : ""}`, Boolean(d && d.severity === "error"));
    // Re-run the app behind the editor so the console reflects the save.
    await (wsp.live ? wspProbe() : wsRefresh(true));
    wspInspect();
  } catch (e) {
    // Someone (usually the agent) changed the file after it was opened: keep the buffer, flag it stale.
    if (/changed since you read it/.test(e.message)) { wsp.stale = path; wspInspect(); toast(`${path} changed on the server since you opened it — save again to overwrite, or revert to load it`, true); return; }
    toast("save failed: " + e.message, true);
  } finally {
    saving.delete(path);
    if (wsp._saveQueued?.delete(path) && wsp.editing === path && wsp.dirty) queueMicrotask(wspSaveFile);
  }
}
async function wspMove(from, to) {
  // fs_move rewrites file references (imports, href/src, CSS url,
  // Markdown links) to the new name and recomputes relative
  // references inside moved files for their new directory.
  const r = await wsExec("fs_move", { from: from.replace(/\/+$/, ""), to: to.replace(/\/+$/, "") });
  if (wsp.entry === from || wsp.entry?.startsWith(from)) wsp.entry = to + wsp.entry.slice(from.length);
  return r;
}
function wspRefNote(r) {
  return r?.reference_count ? ` · updated ${r.reference_count} reference${r.reference_count === 1 ? "" : "s"}` : "";
}
async function wspAskApply() {
  const ask = wsp.ask;
  const v = ($("#wi-in")?.value ?? "").trim().replace(/^\/+/, "");
  if (!ask) return;
  if (typeof ask.onApply === "function") { const cb = ask.onApply; wsp.ask = null; cb(v); return; }
  try {
    if (ask.kind === "newfile") {
      if (!v || v.endsWith("/")) { toast("name the file", true); return; }
      if (wsFiles.some((f) => f.path === v)) { toast(`${v} already exists`, true); return; }
      await wsExec("fs_write", { path: v, content: "" });
      wsp.ask = null;
      await wsRefresh(true);
      wspEdit(v);
    } else if (ask.kind === "newdir") {
      const dir = v.replace(/\/+$/, "");
      if (!dir) { toast("name the folder", true); return; }
      await wsExec("fs_write", { path: dir + "/.gitkeep", content: "" });
      wsp.ask = null; wsp.collapsed.delete(dir + "/"); wsp.sel = dir + "/";
      await wsRefresh(true);
      wspInspect();
    } else if (ask.kind === "rename") {
      const from = ask.value;
      let moveResult = null;
      if (!v || v === from) { wsp.ask = null; wspInspect(); return; }
      if (from.endsWith("/")) {
        const to = v.replace(/\/*$/, "/");
        const moving = wsFiles.filter((f) => f.path.startsWith(from));
        if (moving.some((f) => wsFiles.some((g) => g.path === to + f.path.slice(from.length)))) { toast("target folder has clashing files", true); return; }
        $("#wsp-stat").textContent = `moving ${moving.length} files…`;
        if (wsp.editing?.startsWith(from) && wsp.dirty) await wsExec("fs_write", { path: wsp.editing, content: $("#wi-ed").value });
        moveResult = await wspMove(from, to);
        if (wsp.editing?.startsWith(from)) {
          const moved = to + wsp.editing.slice(from.length);
          wsp.cache.set(moved, { ...wsp.cache.get(wsp.editing), content: $("#wi-ed")?.value ?? wsp.cache.get(wsp.editing)?.content ?? "", sig: "" });
          wsp.editing = moved; wsp.dirty = false; wsp.buffer = null;
        }
        wsp.sel = to;
      } else {
        if (wsFiles.some((f) => f.path === v)) { toast(`${v} already exists`, true); return; }
        const text = wsp.editing === from ? $("#wi-ed")?.value : null;
        if (text != null && wsp.dirty) await wsExec("fs_write", { path: from, content: text });
        moveResult = await wspMove(from, v);
        if (wsp.editing === from) { wsp.cache.set(v, { ...wsp.cache.get(from), content: text ?? wsp.cache.get(from)?.content ?? "", sig: "" }); wsp.editing = v; }
        wsp.dirty = false; wsp.buffer = null;
        wsp.sel = v;
      }
      wsp.ask = null;
      wspSave();
      await wsRefresh(true);
      wspInspect();
      toast(`moved${wspRefNote(moveResult)}`);
    }
  } catch (e) { toast(`${ask.kind} failed: ${e.message}`, true); }
}
function wspDelete(path) {
  if (!path) { toast("select a file to delete", true); return; }
  const files = path.endsWith("/") ? wsFiles.filter((f) => f.path.startsWith(path)) : wsFiles.filter((f) => f.path === path);
  if (!files.length) { toast(`nothing to delete at ${path} — refreshing file list`, true); wsRefresh(true); return; }
  confirmDialog(`Delete ${path}${files.length > 1 ? ` (${files.length} files)` : ""}? This cannot be undone.`, async () => {
    try {
      // One batched execute (chunked at server cap 16), same error
      // unwrap as wsExec; all deletes attempted, first error reported.
      await wsExecMany(files.map((f) => ({ name: "fs_delete", args: { path: f.path } })));
      for (const f of files) wsp.cache.delete(f.path);
      if (wsp.editing && files.some((f) => f.path === wsp.editing)) { wsp.editing = null; wsp.dirty = false; wsp.buffer = null; }
      if (wsp.entry && files.some((f) => f.path === wsp.entry)) wsp.entry = "";
      wsp.sel = null;
      wspSave();
      await wsRefresh(true);
      wspInspect();
      toast(`deleted ${path}`);
    } catch (e) { toast("delete failed: " + e.message, true); wsRefresh(true); }
  }, "Delete");
}
async function wspDownload(path) {
  try {
    const f = wsp.cache.get(path) ?? await wsReadFull(path);
    const blob = f.binary ? new Blob([Uint8Array.from(atob(f.content), (ch) => ch.charCodeAt(0))], { type: f.mime || "application/octet-stream" }) : new Blob([wsp.editing === path ? $("#wi-ed").value : f.content], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = path.split("/").pop() || "file";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), (globalThis.konoTiming?.('timing_workspace_analyze_2') ?? 4000));
  } catch (e) { toast("download failed: " + e.message, true); }
}

