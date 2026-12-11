// Unified find / replace / find-in-files surface. Scope toggles between the
// current editor buffer and the whole workspace; results share one panel.
function kitFindUI(config = {}) {
  const pane = $("#wsp-ed"), ed = $("#wi-ed");
  if (!pane && !config.scope) { wiFind(); return; }
  $("#wsp-find-bar")?.remove();
  const selected = ed ? ed.value.slice(ed.selectionStart, ed.selectionEnd) : "";
  const word = selected && selected.length <= 500 && !/[\r\n]/.test(selected) ? selected : (typeof wiWordAtCaret === "function" ? wiWordAtCaret() : "");
  const savedFind = store.get('workspace.find.options', {});
  const savedOptions = savedFind && typeof savedFind === 'object' && !Array.isArray(savedFind) ? savedFind : {};
  const initialScope = config.scope || (config.workspace ? "workspace" : "file");
  const scope = (!ed && initialScope === "file") ? "workspace" : initialScope;
  const bar = document.createElement("div");
  bar.className = "wsp-find-bar"; bar.id = "wsp-find-bar";
  bar.innerHTML = `<div class="wf-scope" role="tablist" aria-label="Find scope">
      <button type="button" role="tab" data-fscope="file" aria-selected="${scope === "file"}" ${ed ? "" : "disabled"}>This file</button>
      <button type="button" role="tab" data-fscope="workspace" aria-selected="${scope === "workspace"}">Workspace</button>
      <span class="wf-scope-meta dim" id="wsp-find-scope-meta">${esc(ed && wsp.editing ? wsp.editing : "no file open")}</span>
    </div>
    <div class="wf-row">${wsIcon("search")}<input id="wsp-find-in" placeholder="Find (Enter: next · Ctrl/⌘+Enter: workspace)" value="${esc(config.query ?? word)}" maxlength="500" spellcheck="false" aria-label="Find text"><span class="wf-count" id="wsp-find-n">0/0</span><button type="button" data-fnav="-1" aria-label="Previous match" title="Previous match (Shift+Enter)">↑</button><button type="button" data-fnav="1" aria-label="Next match" title="Next match (Enter)">↓</button><button type="button" data-freplace-toggle aria-pressed="false" title="Toggle replace">Replace</button><button type="button" data-fx aria-label="Close find" title="Close (Esc)">✕</button></div>
    <div class="wf-row wf-replace" id="wsp-find-replace-row" hidden><span class="wf-repl-glyph" aria-hidden="true">↪</span><input id="wsp-find-repl" placeholder="Replace with…" maxlength="2000" spellcheck="false" aria-label="Replace text"><button type="button" data-freplace="one" title="Replace current match">Replace</button><button type="button" data-freplace="all" title="Replace all matches in this file">All</button></div>
    <div class="wf-options">
      <label><input id="wsp-find-case" type="checkbox"> Match case</label>
      <label><input id="wsp-find-word" type="checkbox"> Whole word</label>
      <label><input id="wsp-find-regex" type="checkbox"> Regex</label>
      <label class="wf-opt-grow">Exclude lines <input id="wsp-find-exclude" maxlength="500" placeholder="terms separated by ;"></label>
    </div>
    <div class="wf-row wf-workspace" id="wsp-find-ws-row"><label class="wf-files-label">Files / folders <input id="wsp-find-files" maxlength="2000" placeholder="foo/;*.ts;!dist/;!node_modules/" aria-describedby="wsp-find-help"></label><button type="button" class="wf-primary" data-fsearch title="Search all matching workspace files">Search workspace</button></div>
    <small id="wsp-find-help" class="wf-help">Separate filters with semicolons. End folders with <code>/</code>; prefix exclusions with <code>!</code>. Bare names match anywhere. Workspace search is literal by default and can use Regex.</small>
    <div class="wf-status-row"><span id="wsp-find-status" role="status" aria-live="polite"></span><span class="wf-status-actions"><button type="button" data-fcopy-results class="wf-link" title="Copy last workspace search results as a patch-style text block">Copy results</button></span></div>`;
  (pane || $("#wsp")).insertBefore(bar, pane ? ($(".wi-hl-wrap", pane) || pane.firstChild) : $("#wsp").firstChild);
  const inp = $("#wsp-find-in"), status = $("#wsp-find-status"), repl = $("#wsp-find-repl");
  $("#wsp-find-files").value = typeof savedOptions.filters === 'string' ? savedOptions.filters.slice(0, 2000) : '';
  $("#wsp-find-exclude").value = typeof savedOptions.exclude === 'string' ? savedOptions.exclude.slice(0, 500) : '';
  $("#wsp-find-case").checked = savedOptions.caseSensitive === true;
  $("#wsp-find-word").checked = savedOptions.wholeWord === true;
  $("#wsp-find-regex").checked = savedOptions.regex === true;
  if (config.replace) { $("#wsp-find-replace-row").hidden = false; bar.querySelector('[data-freplace-toggle]').setAttribute('aria-pressed', 'true'); }
  const persist = () => store.set('workspace.find.options', { filters: $("#wsp-find-files").value, exclude: $("#wsp-find-exclude").value, caseSensitive: $("#wsp-find-case").checked, wholeWord: $("#wsp-find-word").checked, regex: $("#wsp-find-regex").checked, scope: currentScope() });
  const currentScope = () => bar.querySelector('[data-fscope][aria-selected="true"]')?.dataset.fscope || "file";
  const opts = () => ({ caseSensitive: $("#wsp-find-case").checked, wholeWord: $("#wsp-find-word").checked, regex: $("#wsp-find-regex").checked, exclude: $("#wsp-find-exclude").value.split(';').map((s) => s.trim()).filter(Boolean) });
  const syncScope = () => {
    const ws = currentScope() === "workspace";
    bar.classList.toggle("ws-scope", ws);
    $("#wsp-find-scope-meta").textContent = ws ? `${wsFiles.length} file${wsFiles.length === 1 ? "" : "s"} indexed` : (wsp.editing || "no file open");
    status.textContent = ws ? "Workspace scope: Enter or Search workspace scans matching files." : (ed ? "File scope: Enter finds next match in the current file." : "Open a file to search within it, or use Workspace scope.");
  };
  const setScope = (next) => {
    if (next === "file" && !ed) next = "workspace";
    for (const b of bar.querySelectorAll('[data-fscope]')) b.setAttribute('aria-selected', String(b.dataset.fscope === next));
    syncScope(); persist();
  };
  const run = (dir = 0, optsOverride) => {
    const q = inp.value, options = optsOverride || opts();
    kit.findMatches = [];
    if (!ed) { $("#wsp-find-n").textContent = "0/0"; return { total: 0, error: null }; }
    const v = ed.value;
    let err = null;
    if (q && !/[\r\n]/.test(q)) {
      try {
        let offset = 0;
        for (const line of v.split('\n')) {
          for (const hit of findTextMatches(line, q, options)) if (kit.findMatches.length < 2000) kit.findMatches.push({ at: offset + hit.at, len: hit.len });
          offset += line.length + 1;
        }
      } catch (e) { err = e; }
    }
    const total = kit.findMatches.length;
    if (err) { $("#wsp-find-n").textContent = "err"; status.textContent = err.message; return { total: 0, error: err }; }
    if (!total) { $("#wsp-find-n").textContent = "0/0"; if (q) status.textContent = currentScope() === 'workspace' ? 'No matches in current file. Use Search workspace to scan all files.' : 'No matches in current file.'; else status.textContent = ''; return { total: 0, error: null }; }
    if (dir) kit.findIdx = (Math.max(0, kit.findIdx) + dir + total) % total;
    else { const after = kit.findMatches.findIndex((p) => p.at >= ed.selectionStart); kit.findIdx = after < 0 ? 0 : after; }
    const m = kit.findMatches[kit.findIdx];
    $("#wsp-find-n").textContent = `${kit.findIdx + 1}/${total}${total === 2000 ? '+' : ''}`;
    // Typing should not move focus from the query; navigation selects in editor.
    if (dir) {
      ed.focus({ preventScroll: true }); ed.setSelectionRange(m.at, m.at + m.len);
      const style = getComputedStyle(ed);
      const lh = parseFloat(style.lineHeight) || 19;
      const padTop = parseFloat(style.paddingTop) || 0;
      const padLeft = parseFloat(style.paddingLeft) || 0;
      const padRight = parseFloat(style.paddingRight) || 0;
      const wrapEl = ed.parentElement;
      const row = wrapEl?.classList.contains("wrap") ? wrapEl.querySelectorAll(".wi-line-row")[v.slice(0, m.at).split("\n").length - 1] : null;
      if (row) {
        // Wrapped mode: logical-line math is wrong; use the mirror row's
        // real (already scroll-adjusted) position.
        const delta = row.getBoundingClientRect().top - ed.getBoundingClientRect().top;
        ed.scrollTop = Math.max(0, ed.scrollTop + delta - padTop - 2 * lh);
      } else {
        const line = v.slice(0, m.at).split("\n").length;
        ed.scrollTop = Math.max(0, padTop + (line - 4) * lh);
      }
      // Reveal horizontally too, measuring the column like completion does.
      if (!wrapEl?.classList.contains("wrap")) {
        const lineStart = v.lastIndexOf("\n", m.at - 1) + 1;
        const colText = v.slice(lineStart, m.at);
        const tabSize = Math.max(1, parseInt(style.tabSize) || 2);
        let col = 0, expanded = "";
        for (const ch of colText) {
          if (ch === "\t") { const n = tabSize - (col % tabSize); expanded += " ".repeat(n); col += n; }
          else { expanded += ch; col++; }
        }
        const ctx = document.createElement("canvas").getContext("2d");
        if (ctx) {
          ctx.font = `${style.fontStyle || "normal"} ${style.fontWeight || "400"} ${style.fontSize} ${style.fontFamily}`;
          const caretX = padLeft + ctx.measureText(expanded).width;
          if (caretX < ed.scrollLeft || caretX > ed.scrollLeft + ed.clientWidth - padRight) {
            ed.scrollLeft = Math.max(0, caretX - padLeft - 40);
          }
        }
      }
      ed.dispatchEvent(new Event("scroll"));
    }
    status.textContent = currentScope() === 'workspace'
      ? `${total} match${total === 1 ? '' : 'es'} in current file. Search workspace to scan all files.`
      : `${total} match${total === 1 ? '' : 'es'} in current file.`;
    return { total, error: null };
  };
  bar._navigate = run;
  const search = async () => {
    const query = inp.value;
    if (!query) { status.textContent = 'Enter text to search.'; inp.focus(); return; }
    const filters = $("#wsp-find-files").value, options = opts();
    const button = bar.querySelector('[data-fsearch]'); button.disabled = true; status.textContent = 'Searching workspace…';
    const unchanged = () => bar.isConnected && inp.value === query && $("#wsp-find-files").value === filters && JSON.stringify(opts()) === JSON.stringify(options);
    try {
      const summary = await wiWorkspaceFind(query, filters, options, unchanged);
      if (bar.isConnected) status.textContent = summary || 'Search complete. Results are below the editor toolbar.';
    } catch (error) { if (bar.isConnected) status.textContent = error.message || String(error); }
    finally { button.disabled = false; }
  };
  const replaceOne = () => {
    if (!ed) return;
    const q = inp.value; if (!q) return;
    const r = run(0);
    if (!r.total) return;
    const m = kit.findMatches[kit.findIdx];
    if (!m) return;
    const replacement = repl.value;
    ed.focus({ preventScroll: true });
    ed.setSelectionRange(m.at, m.at + m.len);
    edReplace(ed, replacement, m.at + replacement.length, m.at + replacement.length, true);
    kit.findIdx = Math.max(0, kit.findIdx);
    run(0);
    status.textContent = `Replaced 1 match.`;
  };
  const replaceAll = () => {
    if (!ed) return;
    const q = inp.value; if (!q) return;
    const options = opts();
    let hits;
    try {
      const v = ed.value; hits = [];
      let offset = 0;
      for (const line of v.split('\n')) {
        for (const hit of findTextMatches(line, q, options)) hits.push({ at: offset + hit.at, len: hit.len });
        offset += line.length + 1;
      }
    } catch (e) { status.textContent = e.message; return; }
    if (!hits.length) { status.textContent = 'No matches to replace.'; return; }
    const replacement = repl.value;
    // Apply from end to start so offsets stay valid.
    let next = ed.value;
    for (let i = hits.length - 1; i >= 0; i--) {
      const h = hits[i];
      next = next.slice(0, h.at) + replacement + next.slice(h.at + h.len);
    }
    if (next === ed.value) { status.textContent = 'No changes.'; return; }
    ed.focus({ preventScroll: true });
    ed.setSelectionRange(0, ed.value.length);
    edReplace(ed, next, 0, 0, true);
    run(0);
    status.textContent = `Replaced ${hits.length} match${hits.length === 1 ? '' : 'es'} in ${wsp.editing || 'current file'}.`;
    toast(`replaced ${hits.length} match${hits.length === 1 ? '' : 'es'}`);
  };
  inp.addEventListener("input", () => { run(0); persist(); });
  for (const id of ['#wsp-find-case', '#wsp-find-word', '#wsp-find-regex', '#wsp-find-exclude', '#wsp-find-files']) $(id).addEventListener('change', () => { persist(); run(0); });
  $("#wsp-find-exclude").addEventListener('input', () => { run(0); persist(); });
  repl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); replaceOne(); }
    else if (e.key === 'Escape') { e.preventDefault(); bar.remove(); ed?.focus(); }
  });
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) search();
      else if (currentScope() === 'workspace' && !e.shiftKey && !kit.findMatches.length) search();
      else run(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") { e.preventDefault(); bar.remove(); ed?.focus(); }
  });
  bar.addEventListener("click", (e) => {
    const scopeBtn = e.target.closest('[data-fscope]');
    if (scopeBtn) { setScope(scopeBtn.dataset.fscope); return; }
    if (e.target.closest("[data-fx]")) { bar.remove(); ed?.focus(); return; }
    if (e.target.closest("[data-fnav]")) { run(Number(e.target.closest("[data-fnav]").dataset.fnav)); return; }
    if (e.target.closest("[data-fsearch]")) { search(); return; }
    if (e.target.closest("[data-freplace-toggle]")) {
      const row = $("#wsp-find-replace-row");
      const on = row.hidden;
      row.hidden = !on;
      e.target.closest('[data-freplace-toggle]').setAttribute('aria-pressed', String(on));
      if (on) repl.focus(); else inp.focus();
      return;
    }
    if (e.target.closest('[data-freplace="one"]')) { replaceOne(); return; }
    if (e.target.closest('[data-freplace="all"]')) { replaceAll(); return; }
    if (e.target.closest('[data-fcopy-results]')) {
      const box = $("#wi-results");
      const text = box && !box.hidden ? box.innerText : '';
      if (!text.trim()) { toast('No workspace search results to copy', true); return; }
      copyText(text, e.target.closest('[data-fcopy-results]'));
      return;
    }
  });
  setScope(scope);
  inp.focus(); inp.select();
  const initial = run(0);
  // If opened in workspace mode with a query, run the workspace search.
  if (currentScope() === 'workspace' && inp.value.trim() && config.autoSearch !== false) search();
  else if (initial.total === 0 && currentScope() === 'file' && inp.value.trim() && ed) status.textContent = 'No matches in current file.';
}

