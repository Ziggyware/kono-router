// ---- tree --------------------------------------------------------------------
function wspRows() {
  const rows = [];
  const q = (wsp.filter || "").trim().toLowerCase();
  if (q) {
    for (const f of wsFiles.slice().sort((a, b) => a.path.localeCompare(b.path))) {
      if (f.path.endsWith(".gitkeep") || !f.path.toLowerCase().includes(q)) continue;
      const parts = f.path.split("/");
      let prefix = "";
      for (let d = 0; d < parts.length - 1; d++) {
        prefix += parts[d] + "/";
        if (!rows.some((r) => r.path === prefix)) rows.push({ dir: true, path: prefix, name: parts[d], d, open: true, n: 0 });
      }
      rows.push({ dir: false, path: f.path, name: parts.at(-1), d: parts.length - 1, f });
    }
    return rows;
  }
  const count = (n) => n.files.filter((f) => !/(^|\/)\.gitkeep$/.test(f.path)).length + [...n.dirs.values()].reduce((a, c) => a + count(c), 0);
  const walk = (node, prefix, d) => {
    for (const [name, child] of [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const path = prefix + name + "/";
      const open = !wsp.collapsed.has(path);
      rows.push({ dir: true, path, name, d, open, n: count(child) });
      if (open) walk(child, path, d + 1);
    }
    for (const f of node.files.slice().sort((a, b) => a.path.localeCompare(b.path))) {
      if (/(^|\/)\.gitkeep$/.test(f.path)) continue;
      rows.push({ dir: false, path: f.path, name: f.path.split("/").pop(), d, f });
    }
  };
  walk(buildFileTree(wsFiles), "", 0);
  return rows;
}
const wspSize = (b) => b >= 1048576 ? (b / 1048576).toFixed(1) + "M" : b >= 1024 ? (b / 1024).toFixed(1) + "k" : b + "B";
function wspRenderTree() {
  const tree = $("#wsp-tree");
  const rows = wspRows();
  wsp.rows = rows;
  const entry = wspEntry();
  const icon = (r) => globalThis.wspKit?.fileIcon?.(r) ?? (r.dir ? "📁" : "·");
  tree.innerHTML = rows.length ? rows.map((r) => `<button type="button" class="tr${r.dir ? " dir" : ""}${wsp.flash.has(r.path) ? " flash" : ""}${wsp.editing === r.path ? " open-file" : ""}" role="treeitem" tabindex="-1" style="--d:${r.d}" data-p="${esc(r.path)}" aria-level="${r.d + 1}" aria-selected="${wsp.sel === r.path}"${r.dir ? ` aria-expanded="${r.open}"` : ""}><span class="tw">${r.dir ? (r.open ? "▾" : "▸") : ""}</span>${icon(r)}<span class="nm">${esc(r.name)}${r.dir ? "/" : ""}</span>${!r.dir && r.path === entry ? `<span class="en" title="entry point">★</span>` : ""}<span class="sz">${r.dir ? (r.n || "") : wspSize(r.f.bytes)}</span><span class="tr-more" data-file-menu="${esc(r.path)}" role="button" aria-label="Actions for ${esc(r.name)}" title="File actions">⋯</span></button>`).join("")
    : (globalThis.wspKit?.treeEmptyHTML?.() ?? `<div class="wi-hint">empty — create a file below, or ask the chat to build something.</div>`);
  wsp.flash.clear();
}
function wspToggleDir(path, open) {
  if (open ?? wsp.collapsed.has(path)) wsp.collapsed.delete(path); else wsp.collapsed.add(path);
  wspSave(); wspRenderTree();
}
$("#wsp-tree").addEventListener("click", (e) => {
  const menu = e.target.closest("[data-file-menu]");
  if (menu) { e.stopPropagation(); globalThis.wspKit?.fileMenu?.(menu.dataset.fileMenu); return; }
  const b = e.target.closest(".tr");
  if (!b) { if (e.target.closest("[data-tree-act]")) return; wspSelect(null); return; }
  const p = b.dataset.p;
  if (!p.endsWith("/")) { if (wsp.editing !== p) wspEdit(p); else { wspSelect(p); wspTab("edit"); if (wspIsMobile()) globalThis.wspKit?.tab?.("code"); } return; }
  if (wsp.sel === p || e.target.closest(".tw")) wspToggleDir(p);
  wspSelect(p);
});
$("#wsp-tree").addEventListener("contextmenu", (e) => {
  const b = e.target.closest(".tr");
  if (!b) return;
  e.preventDefault();
  globalThis.wspKit?.fileMenu?.(b.dataset.p);
});
$("#wsp-tree").addEventListener("keydown", (e) => {
  const rows = wsp.rows ?? [];
  if (!rows.length) return;
  const i = rows.findIndex((r) => r.path === wsp.sel);
  const cur = rows[i];
  let to = null;
  if (e.key === "ArrowDown") to = rows[Math.min(rows.length - 1, i + 1)];
  else if (e.key === "ArrowUp") to = rows[Math.max(0, i - 1)];
  else if (e.key === "ArrowRight" && cur?.dir) { if (!cur.open) wspToggleDir(cur.path, true); else to = rows[i + 1]; }
  else if (e.key === "ArrowLeft" && cur) { if (cur.dir && cur.open) wspToggleDir(cur.path, false); else to = rows.find((r) => r.dir && cur.path.startsWith(r.path) && r.path !== cur.path && r.d === cur.d - 1); }
  else if (e.key === "Enter" && cur) { if (cur.dir) wspToggleDir(cur.path); else wspEdit(cur.path); }
  else if (e.key === "Delete" && cur) wspDelete(cur.path);
  else return;
  e.preventDefault();
  if (to) wspSelect(to.path, { focus: true });
});

// ---- inspector ---------------------------------------------------------------
function wspGuard(next, actionLabel = "Discard") {
  if (!wsp.dirty) { next(); return; }
  confirmDialog(`Discard unsaved edits to ${wsp.editing}?`, () => { wsp.dirty = false; wsp.editing = null; next(); }, actionLabel);
}
function wspSelect(path, { focus = false } = {}) {
  wsp.sel = path;
  wsp.ask = null;
  wspRenderTree();
  wspInspect();
  if (focus) $(`#wsp-tree .tr[aria-selected="true"]`)?.focus();
}
function wspInspect() {
  const box = $("#wsp-insp");
  const sel = wsp.sel;
  const ask = wsp.ask ? `<div class="wi-row"><input id="wi-in" spellcheck="false" aria-label="${esc(wsp.ask.label)}" placeholder="${esc(wsp.ask.label)}" value="${esc(wsp.ask.value ?? "")}"><button id="wi-ok">${esc(wsp.ask.verb)}</button><button id="wi-no">cancel</button></div>` : "";
  if (!sel || (sel.endsWith("/") && !wsFiles.some((f) => f.path.startsWith(sel)))) {
    const bytes = wsFiles.reduce((a, f) => a + f.bytes, 0);
    box.innerHTML = `<div class="wi-h"><span class="p">/</span></div><div class="wi-kv"><span>files</span><b>${wsFiles.filter((f) => !/(^|\/)\.gitkeep$/.test(f.path)).length}</b><span>size</span><b>${wspSize(bytes)}</b><span>entry</span><b>${esc(wspEntry() || "none")}</b></div><div class="wi-acts"><button data-a="newfile">+ file</button><button data-a="newdir">+ folder</button><button data-a="refresh">↻ refresh</button></div>${ask}<div class="wi-hint">${wspIsMobile() ? "tap a file to edit · tap ⋯ or hold for rename, entry point, download & delete" : "select a file or folder · dbl-click / enter edits · ↑↓←→ navigate · del deletes"}</div>`;
  } else if (sel.endsWith("/")) {
    const inside = wsFiles.filter((f) => f.path.startsWith(sel) && !/(^|\/)\.gitkeep$/.test(f.path));
    box.innerHTML = `<div class="wi-h"><span class="p">${esc(sel)}</span></div><div class="wi-kv"><span>files</span><b>${inside.length}</b><span>size</span><b>${wspSize(inside.reduce((a, f) => a + f.bytes, 0))}</b></div><div class="wi-acts"><button data-a="newfile">+ file here</button><button data-a="newdir">+ folder here</button><button data-a="rename">rename</button><button class="bad" data-a="delete">delete</button></div>${ask}`;
  } else {
    const f = wsFiles.find((x) => x.path === sel);
    if (!f) { wsp.sel = null; wspInspect(); return; }
    const c = wsp.cache.get(sel);
    const runnable = WSP_RUN.test(sel);
    const isEntry = wspEntry() === sel;
    box.innerHTML = `<div class="wi-h"><span class="p">${esc(sel)}</span></div>
      <div class="wi-kv"><span>size</span><b>${f.bytes} B</b><span>lines</span><b>${f.lines ?? "—"}</b><span>type</span><b>${esc(f.mime || "")}</b><span>modified</span><b>${f.mtime ? esc(new Date(f.mtime).toLocaleString()) : "—"}</b></div>
      <div class="wi-acts">${wsp.editing === sel ? "" : `<button data-a="edit">open</button>`}${runnable ? `<button data-a="entry" aria-pressed="${isEntry}" title="Run this file in the live view">${isEntry ? "★ entry" : "set entry"}</button>` : ""}<button data-a="rename">rename</button><button data-a="download">download</button><button class="bad" data-a="delete">delete</button></div>${ask}`;
  }
  wspRenderEditor();
  const input = $("#wi-in");
  if (input) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); wspAskApply(); } else if (e.key === "Escape") { wsp.ask = null; wspInspect(); } });
  }
}
// ---- editor column ----------------------------------------------------------------
// Re-rendered whole only when the open file changes (or on reload); otherwise
// only its header updates, so the caret and scroll survive tree activity.
// The panel right of the tree holds two tabs: the open file and the live
// preview. The preview only builds (and its app only runs) while showing.
// Editor/preview layout: "tab" (one at a time), "vertical" (side by side),
// "horizontal" (stacked) — a configurable split panel.
function wspPaneMode() { return wspIsMobile() ? "tab" : ($("#wsp-layout")?.value || "tab"); }
function wspPanes() {
  const mode = wspPaneMode();
  const main = $("#wsp-panes")?.parentElement;
  if (main) {
    main.classList.toggle("mode-vertical", mode === "vertical");
    main.classList.toggle("mode-horizontal", mode === "horizontal");
  }
  const split = mode !== "tab";
  const mobileCode = wspIsMobile() && wsp.mtab === "code";
  if (!wsp.editing && wsp.tab !== "preview" && !mobileCode) { wsp.tab = "preview"; queueMicrotask(wspBuild); }
  const pv = mobileCode ? false : (!split && wsp.tab === "preview");
  $("#wsp-ed").hidden = mobileCode ? false : (split ? !wsp.editing : pv);
  $("#wsp-view").hidden = mobileCode ? true : (split ? false : !pv);
  const pvControls = wspIsMobile() ? wsp.mtab === "preview" : (split || pv);
  for (const id of ["wsp-reload", "wsp-live", "wsp-vp", "wsp-inspect-btn", "wsp-pop"]) $("#" + id).hidden = !pvControls;
  for (const b of $$("[data-vp-set]")) b.hidden = !pvControls;
  const p = wsp.editing;
  const name = p ? p.split("/").pop() : "";
  $("#wsp-tabs").innerHTML = (p ? `<button type="button" role="tab" id="wsp-tab-edit" data-t="edit" aria-selected="${!pv}" aria-controls="wsp-ed" tabindex="${pv ? -1 : 0}" title="${esc(p)}">${globalThis.wspKit?.fileIcon?.({ dir: false, name, path: p }) ?? ""}<span class="nm">${esc(name)}</span>${wsp.dirty ? `<span class="dirty" title="unsaved">●</span>` : ""}${wsp.stale === p ? `<span class="note">changed on disk</span>` : ""}<span class="x" data-t="close" role="button" aria-label="Close ${esc(name)}" title="Close">×</span></button>` : "")
    + `<button type="button" role="tab" id="wsp-tab-preview" data-t="preview" aria-selected="${pv}" aria-controls="wsp-view" tabindex="${pv ? 0 : -1}">preview</button>`;
  const selected = mobileCode ? "edit" : wsp.tab;
  const codeButton = $("#wsp-show-code"), previewButton = $("#wsp-show-preview");
  if (codeButton) { codeButton.setAttribute("aria-pressed", String(selected !== "preview")); codeButton.disabled = !p; }
  previewButton?.setAttribute("aria-pressed", String(selected === "preview"));
  globalThis.wspKit?.onEditor?.();
}
function wspTab(t) {
  if (t === "edit" && !wsp.editing) return;
  const mobileTarget = t === "preview" ? "preview" : "code";
  if (wspIsMobile() && globalThis.wspKit?.tab && wsp.mtab !== mobileTarget) {
    wsp.tab = t;
    globalThis.wspKit.tab(mobileTarget);
    return;
  }
  const was = wsp.tab;
  wsp.tab = t;
  wspPanes();
  if (t === was) return;
  if (t === "preview") wspBuild();
  else if ($("#wsp-view")?.hidden) $("#wsp-frame").srcdoc = ""; // split mode keeps the preview live
}
function wspCloseFile() {
  wspGuard(() => { wsp.editing = null; wsp.dirty = false; wsp.buffer = null; wsp.stale = null; wspTab("preview"); wspInspect(); });
}
function wspChoosePane(tab) {
  if (wspPaneMode() !== "tab") {
    $("#wsp-layout").value = "tab";
    $("#wsp-layout").dispatchEvent(new Event("change", { bubbles: true }));
  }
  wspTab(tab);
}
$("#wsp-show-code")?.addEventListener("click", () => wspChoosePane("edit"));
$("#wsp-show-preview")?.addEventListener("click", () => wspChoosePane("preview"));
$("#wsp-tabs").addEventListener("click", (e) => {
  const t = e.target.closest("[data-t]")?.dataset.t;
  if (t === "close") wspCloseFile();
  else if (t) wspTab(t);
});
$("#wsp-tabs").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  e.preventDefault();
  wspTab(wsp.tab === "preview" ? "edit" : "preview");
  $(`#wsp-tabs [aria-selected="true"]`)?.focus();
});
// Configurable split panel: tab / vertical / horizontal, persisted.
$("#wsp-layout").addEventListener("change", () => {
  store.set("wsp.layout", wspPaneMode());
  wspPanes();
  if (wspPreviewVisible()) wspBuild();
  else if ($("#wsp-view")?.hidden) $("#wsp-frame").srcdoc = "";
});
const savedLayout = store.get("wsp.layout");
if (savedLayout) $("#wsp-layout").value = savedLayout;
// The transparent mirror wraps exactly like the editor, so each logical line's
// number stays beside its first visual row even when a long line wraps.
function editorLineNumbers(ed, wrap) {
  const mirror = wrap.querySelector('.wi-line-mirror');
  let source = null, digits = 1, gutter = 0, rowEls = null, hlBasePad = undefined;
  const canvas = document.createElement('canvas');
  let context = null;
  try { context = canvas.getContext?.('2d') || null; } catch { /* use the conservative font-size fallback */ }
  const sync = () => {
    if (source !== ed.value) {
      const next = ed.value;
      const lines = next.split('\n');
      digits = String(lines.length).length;
      if (rowEls && lines.length === rowEls.length) {
        // Same line count: patch only rows whose text changed instead of
        // rebuilding the mirror DOM subtree on every keystroke.
        lines.forEach((line, index) => {
          const text = line || '\u200b';
          if (rowEls[index].textContent !== text) rowEls[index].textContent = text;
        });
      } else {
        const fragment = document.createDocumentFragment();
        rowEls = lines.map((line, index) => {
          const row = document.createElement('span');
          row.className = 'wi-line-row'; row.dataset.line = String(index + 1);
          row.textContent = line || '\u200b'; fragment.append(row);
          return row;
        });
        mirror.replaceChildren(fragment);
      }
      source = next;
    }
    // Measure the widest digit in the actual editor font, including custom
    // families. A size-based fallback is deliberately conservative when
    // canvas is unavailable. Leave room on both sides of the longest number.
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(ed) : null;
    const size = parseFloat(style?.fontSize) || 12;
    let digitWidth = size;
    if (context && style) {
      context.font = `${style.fontStyle || 'normal'} ${style.fontWeight || '400'} ${size}px ${style.fontFamily || 'monospace'}`;
      digitWidth = Math.max(...'0123456789'.split('').map((digit) => context.measureText(digit).width)) || size;
    }
    const spacing = Math.max(0, parseFloat(style?.letterSpacing) || 0);
    const width = Math.ceil(digits * (digitWidth + spacing) + 12);
    if (width !== gutter) { gutter = width; wrap.style.setProperty('--wi-gutter-width', `${width}px`); }
    mirror.style.width = `${ed.clientWidth}px`;
    mirror.style.transform = `translateY(${-ed.scrollTop}px)`;
    // The textarea's classic scrollbar narrows its client width, but the
    // highlight <pre> (overflow hidden/scroll) may not reserve the same
    // width, so wrapped lines broke at different columns. Widen the <pre>'s
    // right padding by the difference so both layers wrap identically.
    const hl = wrap.querySelector?.('.wi-hl');
    if (hl && hl !== mirror) {
      const sb = Math.max(0, (ed.offsetWidth || 0) - (ed.clientWidth || 0)) - Math.max(0, (hl.offsetWidth || 0) - (hl.clientWidth || 0));
      if (sb > 0) {
        if (hlBasePad === undefined) hlBasePad = typeof getComputedStyle === 'function' ? parseFloat(getComputedStyle(hl).paddingRight) : NaN;
        if (Number.isFinite(hlBasePad)) hl.style.paddingRight = `${hlBasePad + sb}px`;
      } else if (hlBasePad !== undefined) hl.style.paddingRight = '';
    }
  };
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
  resize?.observe(ed);
  const theme = typeof MutationObserver === 'function' ? new MutationObserver(sync) : null;
  if (theme && document.documentElement) theme.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-theme', 'data-editor-theme'] });
  theme?.observe(ed, { attributes: true, attributeFilter: ['style', 'class'] });
  document.fonts?.addEventListener('loadingdone', sync);
  ed.addEventListener('scroll', sync);
  sync();
  return { sync, detach: () => { resize?.disconnect(); theme?.disconnect(); document.fonts?.removeEventListener('loadingdone', sync); ed.removeEventListener('scroll', sync); } };
}
function wspRenderEditor(force = false) {
  wspPanes();
  const pane = $("#wsp-ed");
  const path = wsp.editing;
  if (!path) {
    editorDetach();
    delete pane.dataset.path;
    pane.innerHTML = wspIsMobile() ? (globalThis.wspKit?.editorEmptyHTML?.() ?? "") : "";
    return;
  }
  if (!force && pane.dataset.path === path) return;
  editorDetach();
  pane.dataset.path = path;
  const c = wsp.cache.get(path);
  const body = c?.binary
    ? (/^image\//.test(c.mime) ? `<img class="wi-img" alt="${esc(path)}" src="${wspDataUrl(c)}">` : `<div class="wi-hint">binary · ${esc(c.mime || "unknown type")}</div>`)
    : `<div class="wi-hl-wrap${wsp.wrap ? " wrap" : ""}"><div class="wi-gutter-bg" aria-hidden="true"></div><pre class="wi-line-mirror" aria-hidden="true"></pre><pre class="wi-hl" id="wi-hl" aria-hidden="true"><code></code></pre><textarea class="wi-ed hl" id="wi-ed" spellcheck="false" autocapitalize="off" autocorrect="off" aria-label="Edit ${esc(path)}"></textarea></div>`;
  pane.innerHTML = `<div class="wi-acts">${c?.binary ? "" : `<button type="button" data-e="save">save</button><button type="button" data-e="revert">revert</button><button type="button" data-e="find" title="Find in file or workspace (Ctrl/⌘+F)">find</button><button type="button" data-e="def" title="Go to definition of the symbol at the caret">go to def</button><button type="button" data-e="refs" title="Find references to the resolved symbol in the open file">references</button><button type="button" data-e="rename" title="Preview a semantic rename of a function-local JS/TS binding in this file">rename</button><button type="button" data-e="diag" title="Build-time (ws_check) and run-time diagnostics">diagnostics</button><button type="button" data-e="wrap" aria-pressed="${wsp.wrap}" title="Toggle line wrap">wrap</button><button type="button" data-e="autofix" id="wi-autofix" aria-pressed="${wsp.autofix ? "true" : "false"}" title="Automatically fix errors when they appear">auto-fix ${wsp.autofix ? "on" : "off"}</button><button type="button" data-e="ai" title="Ask the agent about this file or selection">✦ ask AI</button>`}<span class="ed-path" title="${esc(path)}">${esc(path)}</span></div>${c?.binary ? "" : `<div class="wi-results" id="wi-results" hidden></div>`}${body}${c?.binary ? "" : (globalThis.wspKit?.editorBarHTML?.(path) ?? "")}`;
  const ed = $("#wi-ed");
  if (!ed) return;
  ed.value = wsp.buffer ?? c?.content ?? "";
  // Syntax highlighting overlay: a highlighted <pre> sits behind a transparent
  // textarea; both scroll together so the highlight always matches the text.
  const lines = editorLineNumbers(ed, ed.parentElement);
  const hlSync = editorAttach(ed, path);
  const detachSemantic = editorDetach, detachCompletion = editorCompletionAttach(ed, path);
  editorDetach = () => { lines.detach(); detachCompletion(); detachSemantic(); };
  ed.addEventListener("scroll", hlSync);
  hlSync();
  globalThis.improvementUI?.(ed, path);
  ed.addEventListener("input", () => { wsp.buffer = ed.value; hlSync(); lines.sync(); if (!wsp.dirty) { wsp.dirty = true; wspRenderEditor(); } globalThis.wspKit?.onEditor?.(); });
  ed.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); wspSaveFile(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !e.altKey) { e.preventDefault(); if (globalThis.wspKit?.findUI) globalThis.wspKit.findUI(); else wiFind(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "h" && !e.altKey) { e.preventDefault(); if (globalThis.wspKit?.findUI) globalThis.wspKit.findUI({ replace: true }); else wiFind(true); }
    else if (e.key === "F3" && $("#wsp-find-bar")?._navigate) { e.preventDefault(); $("#wsp-find-bar")._navigate(e.shiftKey ? -1 : 1); }
    else if (e.key === "Escape" && $("#wsp-find-bar")) { e.preventDefault(); $("#wsp-find-bar").remove(); ed.focus(); }
    else if (e.key === "Tab" && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (globalThis.wspKit?.indent?.(ed, e.shiftKey)) return;
      const unit = typeof kitIndentUnit === "function" ? kitIndentUnit() : "  ";
      if (e.shiftKey) return;
      // execCommand insertText keeps the native undo stack; setRangeText does not.
      if (typeof edReplace === "function") edReplace(ed, unit, undefined, undefined, true);
      else { ed.setRangeText(unit, ed.selectionStart, ed.selectionEnd, "end"); ed.dispatchEvent(new Event("input")); }
    }
    else if (globalThis.wspKit?.editorKeydown?.(e, ed)) { /* pair / auto-indent handled */ }
  });
}
$("#wsp-ed").addEventListener("click", (e) => {
  const a = e.target.closest("[data-e]")?.dataset.e;
  if (!a) return;
  if (a === "save") wspSaveFile();
  else if (a === "revert") { wsp.dirty = false; wsp.buffer = null; wsp.stale = null; wspEdit(wsp.editing, true); }
  else if (a === "find") { if (globalThis.wspKit?.findUI) globalThis.wspKit.findUI(); else wiFind(); }
  else if (a === "def") wiGoDef();
  else if (a === "rename") wiRename();
  else if (a === "refs") wiSemanticRefs();
  else if (a === "diag") wiDiagnostics();
  else if (a === "wrap") {
    wsp.wrap = !wsp.wrap; store.set("wsp.wrap", wsp.wrap);
    $(".wi-hl-wrap", $("#wsp-ed"))?.classList.toggle("wrap", wsp.wrap);
    e.target.closest("[data-e]").setAttribute("aria-pressed", String(wsp.wrap));
    // white-space change can leave stale scroll offsets on the overlay/mirror.
    $("#wi-ed")?.dispatchEvent(new Event("scroll"));
  }
  else if (a === "ai") globalThis.wspKit?.askAboutFile?.();
  else if (a === "autofix") {
    wsp.autofix = !wsp.autofix;
    store.set("wsp.autofix", wsp.autofix);
    if (!wsp.autofix) wsp.fixArmed = 0;
    const b = $("#wi-autofix");
    if (b) { b.setAttribute("aria-pressed", String(wsp.autofix)); b.textContent = `auto-fix ${wsp.autofix ? "on" : "off"}`; }
    const p = $("#pauto-fix"); if (p) { p.checked = wsp.autofix; if (typeof saveParams === "function") saveParams(); }
    toast(wsp.autofix ? "auto-fix on — new build/runtime errors are sent to the fixer automatically" : "auto-fix off");
  }
});

