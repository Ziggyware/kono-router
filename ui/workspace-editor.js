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
  // Root folder by default: always the first row (even when empty),
  // everything else nests under it — subfolders (src/, tests/, …)
  // and the root files themselves. Path "/" selects the root in the
  // inspector; it expands/collapses like any folder (collapsed state
  // persisted in wsp.collapsed) and is never draggable.
  const treeSig = wsp.sig ? `${wsp.sig}:${wsFiles.length}` : "";
  const tree = (treeSig && wsp._treeCache?.sig === treeSig)
    ? wsp._treeCache.tree
    : (wsp._treeCache = { sig: treeSig, tree: buildFileTree(wsFiles) }).tree;
  const rootOpen = !wsp.collapsed.has("/");
  rows.push({ dir: true, root: true, path: "/", name: "", d: 0, open: rootOpen, n: count(tree) });
  if (rootOpen) walk(tree, "", 1);
  return rows;
}
const wspSize = (b) => b >= 1048576 ? (b / 1048576).toFixed(1) + "M" : b >= 1024 ? (b / 1024).toFixed(1) + "k" : b + "B";
// Tree size with the unit letter in its own span, colored by unit
// (B grey, K dark grey, M red) via .sz-u-* in cli.css.
const wspSizeHTML = (b) => {
  const t = wspSize(b), unit = t.slice(-1).toUpperCase();
  return `${esc(t.slice(0, -1))}<span class="sz-u sz-u-${unit.toLowerCase()}">${unit}</span>`;
};
function wspRenderTree() {
  const tree = $("#wsp-tree");
  if (!tree) return;
  const rows = wspRows();
  wsp.rows = rows;
  const entry = wspEntry();
  const icon = (r) => globalThis.wspKit?.fileIcon?.(r) ?? (r.dir ? "📁" : "·");
  const html = rows.length ? rows.map((r) => `<button type="button" class="tr${r.dir ? " dir" : ""}${r.root ? " root" : ""}${wsp.flash.has(r.path) ? " flash" : ""}${wsp.editing === r.path ? " open-file" : ""}" role="treeitem" tabindex="-1" style="--d:${r.d}" data-p="${esc(r.path)}"${r.root ? "" : ` draggable="true" title="Drag to move · drop files here to upload"`} aria-level="${r.d + 1}" aria-selected="${wsp.sel === r.path}"${r.dir ? ` aria-expanded="${r.open}"` : ""}><span class="tw">${r.dir ? (r.open ? "▾" : "▸") : ""}</span>${icon(r)}<span class="nm">${esc(r.name)}${r.dir ? "/" : ""}</span>${!r.dir && r.path === entry ? `<span class="en" title="entry point">★</span>` : ""}<span class="sz">${r.dir ? (r.n || "") : wspSizeHTML(r.f.bytes)}</span>${r.root ? "" : `<span class="tr-more" data-file-menu="${esc(r.path)}" role="button" aria-label="Actions for ${esc(r.name)}" title="File actions">⋯</span>`}</button>`).join("")
    : (globalThis.wspKit?.treeEmptyHTML?.() ?? `<div class="wi-hint">empty — create a file below, or ask the chat to build something.</div>`);
  // Code view updates only when the files (or selection/filter/flash
  // state baked into this HTML) actually change: an identical rebuild
  // would drop focus, hover and scroll for nothing.
  if (tree._html !== html) { tree.innerHTML = html; tree._html = html; }
  wsp.flash.clear();
}
function wspToggleDir(path, open) {
  if (open ?? wsp.collapsed.has(path)) wsp.collapsed.delete(path); else wsp.collapsed.add(path);
  wspSave(); wspRenderTree();
}
$("#wsp-tree")?.addEventListener("click", (e) => {
  const menu = e.target.closest("[data-file-menu]");
  if (menu) { e.stopPropagation(); globalThis.wspKit?.fileMenu?.(menu.dataset.fileMenu); return; }
  const b = e.target.closest(".tr");
  if (!b) { if (e.target.closest("[data-tree-act]")) return; wspSelect(null); return; }
  const p = b.dataset.p;
  if (p === "/") { if (wsp.sel === p || e.target.closest(".tw")) wspToggleDir(p); wspSelect(p); return; }
  if (!p.endsWith("/")) { if (wsp.editing !== p) wspEdit(p); else { wspSelect(p); wspTab("edit"); if (wspIsMobile()) globalThis.wspKit?.tab?.("code"); } return; }
  if (wsp.sel === p || e.target.closest(".tw")) wspToggleDir(p);
  wspSelect(p);
});
$("#wsp-tree")?.addEventListener("contextmenu", (e) => {
  const b = e.target.closest(".tr");
  if (!b || b.dataset.p === "/") return;
  e.preventDefault();
  globalThis.wspKit?.fileMenu?.(b.dataset.p);
});
$("#wsp-tree")?.addEventListener("keydown", (e) => {
  const rows = wsp.rows ?? [];
  if (!rows.length) return;
  const i = rows.findIndex((r) => r.path === wsp.sel);
  const cur = rows[i];
  let to = null;
  if (e.key === "ArrowDown") to = rows[Math.min(rows.length - 1, i + 1)];
  else if (e.key === "ArrowUp") to = rows[Math.max(0, i - 1)];
  else if (e.key === "ArrowRight" && cur?.dir) { if (!cur.open) wspToggleDir(cur.path, true); else to = rows[i + 1]; }
  else if (e.key === "ArrowLeft" && cur) { if (cur.dir && cur.open) wspToggleDir(cur.path, false); else to = rows.find((r) => r.dir && (r.root || cur.path.startsWith(r.path)) && r.path !== cur.path && r.d === cur.d - 1); }
  else if (e.key === "Enter" && cur) { if (cur.dir) wspToggleDir(cur.path); else wspEdit(cur.path); }
  else if (e.key === "Delete" && cur && !cur.root) wspDelete(cur.path);
  else return;
  e.preventDefault();
  if (to) wspSelect(to.path, { focus: true });
});

// ---- drag & drop --------------------------------------------------------------
// Drag a file/folder row onto a folder (or the root row / empty tree
// space) to move it; drop OS files onto a folder/root to upload them
// there. Moves reuse wspMove (read+write+delete, binary-safe).
let wspDragPath = null;
const wspDropDir = (e) => {
  const b = e.target.closest?.(".tr");
  if (!b) return "";
  const p = b.dataset.p;
  if (p === "/") return "";
  return p.endsWith("/") ? p : p.slice(0, p.lastIndexOf("/") + 1);
};
const wspDropClear = () => {
  for (const el of $$("#wsp-tree .tr.drop-on")) el.classList.remove("drop-on");
  $("#wsp-tree")?.classList.remove("drop-on");
};
$("#wsp-tree")?.addEventListener("dragstart", (e) => {
  const b = e.target.closest(".tr");
  if (!b || b.dataset.p === "/") { e.preventDefault(); return; }
  wspDragPath = b.dataset.p;
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("application/x-kono-path", wspDragPath);
  e.dataTransfer.setData("text/plain", wspDragPath);
});
$("#wsp-tree")?.addEventListener("dragend", () => { wspDragPath = null; wspDropClear(); });
$("#wsp-tree")?.addEventListener("dragover", (e) => {
  const types = [...(e.dataTransfer?.types ?? [])];
  if (!types.includes("application/x-kono-path") && !types.includes("Files")) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = types.includes("Files") && !wspDragPath ? "copy" : "move";
  wspDropClear();
  (e.target.closest?.(".tr") ?? $("#wsp-tree"))?.classList.add("drop-on");
});
$("#wsp-tree")?.addEventListener("dragleave", (e) => {
  if (!e.currentTarget.contains(e.relatedTarget)) wspDropClear();
});
$("#wsp-tree")?.addEventListener("drop", async (e) => {
  const dest = wspDropDir(e);
  const from = wspDragPath || e.dataTransfer?.getData("application/x-kono-path");
  const files = [...(e.dataTransfer?.files ?? [])];
  wspDragPath = null;
  wspDropClear();
  if (!from && !files.length) return;
  e.preventDefault();
  try {
    if (from) await wspDropMove(from, dest);
    else await wspDropUpload(files, dest);
  } catch (err) { toast("drop failed: " + (err.message || String(err)), true); }
});
async function wspDropMove(from, dest) {
  if (from === "/" || dest === from || (from.endsWith("/") && dest.startsWith(from))) return;
  const parent = from.replace(/\/$/, "").slice(0, from.replace(/\/$/, "").lastIndexOf("/") + 1);
  if (parent === dest) return;
  const base = from.replace(/\/$/, "").split("/").pop();
  const to = dest + base + (from.endsWith("/") ? "/" : "");
  const moving = from.endsWith("/") ? wsFiles.filter((f) => f.path.startsWith(from)) : wsFiles.filter((f) => f.path === from);
  if (!moving.length) return;
  if (moving.some((f) => wsFiles.some((g) => g.path === to.replace(/\/$/, "") + f.path.slice(from.replace(/\/$/, "").length) && !moving.includes(g)))) {
    toast(`${to} already exists`, true); return;
  }
  if (wsp.editing && moving.some((f) => f.path === wsp.editing) && wsp.dirty) {
    await wsExec("fs_write", { path: wsp.editing, content: $("#wi-ed")?.value ?? "" });
  }
  await wspMove(from, to);
  if (wsp.editing && moving.some((f) => f.path === wsp.editing)) {
    const moved = dest + base + wsp.editing.slice(from.replace(/\/$/, "").length);
    wsp.cache.set(moved, { ...wsp.cache.get(wsp.editing), content: $("#wi-ed")?.value ?? wsp.cache.get(wsp.editing)?.content ?? "", sig: "" });
    wsp.editing = moved; wsp.dirty = false; wsp.buffer = null;
  }
  if (dest) wsp.collapsed.delete(dest);
  wsp.sel = to;
  await wsRefresh(true);
  wspInspect();
  toast(`moved ${from} → ${to}`);
}
async function wspDropUpload(files, dest) {
  let done = 0, skipped = 0;
  for (const file of files) {
    const path = dest + file.name;
    if (wsFiles.some((f) => f.path === path)) { skipped++; continue; }
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    await wsExec("fs_write", { path, content: btoa(bin), encoding: "base64" });
    done++;
  }
  if (dest) wsp.collapsed.delete(dest);
  await wsRefresh(true);
  wspInspect();
  toast(`uploaded ${done} file${done === 1 ? "" : "s"}${dest ? " to " + dest : ""}${skipped ? ` · ${skipped} skipped (already exists)` : ""}`, skipped > 0 && done === 0);
}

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
  if (!box) return;
  const sel = wsp.sel;
  const ask = wsp.ask ? `<div class="wi-row"><input id="wi-in" spellcheck="false" aria-label="${esc(wsp.ask.label)}" placeholder="${esc(wsp.ask.label)}" value="${esc(wsp.ask.value ?? "")}"><button id="wi-ok">${esc(wsp.ask.verb)}</button><button id="wi-no">cancel</button></div>` : "";
  let html;
  if (!sel || (sel.endsWith("/") && !wsFiles.some((f) => f.path.startsWith(sel)))) {
    const bytes = wsFiles.reduce((a, f) => a + f.bytes, 0);
    html = `<div class="wi-h"><span class="p">/</span></div><div class="wi-kv"><span>files</span><b>${wsFiles.filter((f) => !/(^|\/)\.gitkeep$/.test(f.path)).length}</b><span>size</span><b>${wspSize(bytes)}</b><span>entry</span><b>${esc(wspEntry() || "none")}</b></div><div class="wi-acts"><button data-a="newfile">+ file</button><button data-a="newdir">+ folder</button><button data-a="refresh">↻ refresh</button></div>${ask}<div class="wi-hint">${wspIsMobile() ? "tap a file to edit · tap ⋯ or hold for rename, entry point, download & delete" : "select a file or folder · dbl-click / enter edits · ↑↓←→ navigate · del deletes"}</div>`;
  } else if (sel.endsWith("/")) {
    const inside = wsFiles.filter((f) => f.path.startsWith(sel) && !/(^|\/)\.gitkeep$/.test(f.path));
    html = `<div class="wi-h"><span class="p">${esc(sel)}</span></div><div class="wi-kv"><span>files</span><b>${inside.length}</b><span>size</span><b>${wspSize(inside.reduce((a, f) => a + f.bytes, 0))}</b></div><div class="wi-acts"><button data-a="newfile">+ file here</button><button data-a="newdir">+ folder here</button><button data-a="rename">rename</button><button class="bad" data-a="delete">delete</button></div>${ask}`;
  } else {
    const f = wsFiles.find((x) => x.path === sel);
    if (!f) { wsp.sel = null; wspInspect(); return; }
    const c = wsp.cache.get(sel);
    const runnable = WSP_RUN.test(sel);
    const isEntry = wspEntry() === sel;
    html = `<div class="wi-h"><span class="p">${esc(sel)}</span></div>
      <div class="wi-kv"><span>size</span><b>${f.bytes} B</b><span>lines</span><b>${f.lines ?? "—"}</b><span>type</span><b>${esc(f.mime || "")}</b><span>modified</span><b>${f.mtime ? esc(new Date(f.mtime).toLocaleString()) : "—"}</b></div>
      <div class="wi-acts">${wsp.editing === sel ? "" : `<button data-a="edit">open</button>`}${runnable ? `<button data-a="entry" aria-pressed="${isEntry}" title="Run this file in the live view">${isEntry ? "★ entry" : "set entry"}</button>` : ""}<button data-a="rename">rename</button><button data-a="download">download</button><button class="bad" data-a="delete">delete</button></div>${ask}`;
  }
  // Identical inspector HTML: leave the DOM (and any half-typed ask
  // input / focus) alone; the editor below guards itself the same way.
  const changed = box._html !== html;
  if (changed) { box.innerHTML = html; box._html = html; }
  wspRenderEditor();
  const input = changed ? $("#wi-in") : null;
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
function wspPaneMode() { return $("#wsp-layout")?.value || "tab"; } // split works at every width
function wspPanes() {
  const mode = wspPaneMode();
  const main = $("#wsp-panes")?.parentElement;
  if (main) {
    main.classList.toggle("mode-vertical", mode === "vertical");
    main.classList.toggle("mode-horizontal", mode === "horizontal");
  }
  const split = mode !== "tab";
  const mobileCode = !split && wspIsMobile() && wsp.mtab === "code";
  if (!wsp.editing && wsp.tab !== "preview" && !mobileCode) { wsp.tab = "preview"; queueMicrotask(wspBuild); }
  const pv = mobileCode ? false : (!split && wsp.tab === "preview");
  $("#wsp-ed").hidden = mobileCode ? false : (split ? !wsp.editing : pv);
  $("#wsp-view").hidden = mobileCode ? true : (split ? false : !pv);
  const codeSplit = $("#wsp-split-code");
  if (codeSplit) {
    codeSplit.hidden = !split || !wsp.editing;
    codeSplit.className = mode === "vertical" ? "split-x" : "split-y";
    codeSplit.setAttribute("aria-orientation", mode === "vertical" ? "vertical" : "horizontal");
  }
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
  if (typeof wspBuildIfStale === "function") queueMicrotask(wspBuildIfStale);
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
  if (t === "preview") { wspBuild(); requestAnimationFrame(() => wspLayout()); return; }
  if (t === was) return;
  else if ($("#wsp-view")?.hidden) $("#wsp-frame").srcdoc = ""; // split mode keeps the preview live
}
function wspCloseFile() {
  wspGuard(() => { wsp.editing = null; wsp.dirty = false; wsp.buffer = null; wsp.stale = null; wspTab("preview"); wspInspect(); });
}
function wspChoosePane(tab) {
  // Split layouts stay split: Code/Preview just focus that side.
  if (wspPaneMode() !== "tab") {
    wsp.tab = tab === "preview" ? "preview" : "edit";
    wspPanes();
    if (tab === "preview") { wspBuild(); requestAnimationFrame(() => wspLayout()); }
    else $("#wi-ed")?.focus({ preventScroll: true });
    return;
  }
  wspTab(tab);
}
$("#wsp-show-code")?.addEventListener("click", () => wspChoosePane("edit"));
$("#wsp-show-preview")?.addEventListener("click", () => wspChoosePane("preview"));
$("#wsp-tabs")?.addEventListener("click", (e) => {
  const t = e.target.closest("[data-t]")?.dataset.t;
  if (t === "close") wspCloseFile();
  else if (t) wspTab(t);
});
$("#wsp-tabs")?.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  e.preventDefault();
  wspTab(wsp.tab === "preview" ? "edit" : "preview");
  $(`#wsp-tabs [aria-selected="true"]`)?.focus();
});
// Configurable split panel: tab / vertical / horizontal, persisted.
$("#wsp-layout")?.addEventListener("change", () => {
  store.set("wsp.layout", wspPaneMode());
  if (wspPaneMode() !== "tab") {
    // Split needs both sides: open a file if none is open, and on phones
    // land on a pane that hosts the split instead of Files/Tools.
    if (!wsp.editing && typeof kitBestEditableFile === "function") {
      const p = kitBestEditableFile(); if (p) wspEdit(p);
    }
    if (wspIsMobile() && !["code", "preview"].includes(wsp.mtab)) globalThis.wspKit?.tab?.("preview");
  }
  wspPanes();
  if (wspPreviewVisible()) { wspBuild(); requestAnimationFrame(() => wspLayout()); }
  else if ($("#wsp-view")?.hidden) $("#wsp-frame").srcdoc = "";
});
const savedLayout = store.get("wsp.layout");
if (savedLayout) $("#wsp-layout").value = savedLayout;

// Per-file editor view: scroll + caret + selection survive every editor
// update (agent edit, save, reload, pane rebuild, file switch back).
// Caret/selection are REMAPPED through the content change (common
// prefix/suffix), never restored as raw offsets: an agent insert above
// the caret must move the caret with its text, not strand it mid-word.
function wspRemapOffset(oldText, newText, offset) {
  if (oldText == null || oldText === newText) return Math.min(offset, newText.length);
  let pre = 0; const maxPre = Math.min(oldText.length, newText.length);
  while (pre < maxPre && oldText.charCodeAt(pre) === newText.charCodeAt(pre)) pre++;
  let suf = 0; const maxSuf = Math.min(oldText.length - pre, newText.length - pre);
  while (suf < maxSuf && oldText.charCodeAt(oldText.length - 1 - suf) === newText.charCodeAt(newText.length - 1 - suf)) suf++;
  if (offset <= pre) return offset;
  if (offset >= oldText.length - suf) return offset + (newText.length - oldText.length);
  return pre + (newText.length - pre - suf); // inside replaced span: land after new text
}
function wspEditorViewCapture(ed, path) {
  if (!ed || !path) return;
  (wsp.editorViews ??= new Map()).set(path, {
    start: ed.selectionStart ?? 0, end: ed.selectionEnd ?? 0,
    dir: ed.selectionDirection || "none",
    scrollTop: ed.scrollTop, scrollLeft: ed.scrollLeft,
    focused: typeof document !== "undefined" && document.activeElement === ed,
    text: ed.value.length <= 1048576 ? ed.value : null,
  });
}
function wspEditorViewRestore(ed, path) {
  const v = wsp.editorViews?.get(path);
  if (!ed || !v) return false;
  const start = wspRemapOffset(v.text, ed.value, v.start);
  const end = Math.max(start, wspRemapOffset(v.text, ed.value, v.end));
  // Scroll follows the same remap: lines inserted/removed above the
  // caret shift the viewport by that many lines, keeping text stationary.
  let scrollTop = v.scrollTop;
  if (v.text != null && v.text !== ed.value) {
    const oldLines = v.text.slice(0, v.start).split("\n").length;
    const newLines = ed.value.slice(0, start).split("\n").length;
    const lh = parseFloat(getComputedStyle(ed).lineHeight) || 18;
    scrollTop = Math.max(0, v.scrollTop + (newLines - oldLines) * lh);
  }
  try { ed.setSelectionRange(start, end, v.dir); } catch { ed.setSelectionRange(start, end); }
  ed.scrollTop = scrollTop; ed.scrollLeft = v.scrollLeft;
  if (v.focused && typeof document !== "undefined" && document.activeElement !== ed) ed.focus({ preventScroll: true });
  ed.scrollTop = scrollTop; ed.scrollLeft = v.scrollLeft; // focus must not move it
  ed.dispatchEvent(new Event("scroll"));
  // Re-apply after paint: a rebuild can clamp scroll before layout, and
  // the highlight transform must land on the restored position or the
  // visible text shifts/disappears until the next scroll.
  requestAnimationFrame(() => {
    if (!ed.isConnected) return;
    if (ed.scrollTop !== scrollTop || ed.scrollLeft !== v.scrollLeft) {
      ed.scrollTop = scrollTop; ed.scrollLeft = v.scrollLeft;
      ed.dispatchEvent(new Event("scroll"));
    }
  });
  return true;
}
globalThis.wspEditorViewCapture = wspEditorViewCapture;
globalThis.wspEditorViewRestore = wspEditorViewRestore;
globalThis.wspRemapOffset = wspRemapOffset;
let detachEditor = () => {};
function wspRenderEditor(force = false) {
  wspPanes();
  const pane = $("#wsp-ed");
  const path = wsp.editing;
  if (!path) {
    const emptyHtml = wspIsMobile() ? (globalThis.wspKit?.editorEmptyHTML?.() ?? "") : "";
    if (pane.dataset.path === "" && pane._emptyHtml === emptyHtml) return;
    detachEditor();
    pane.dataset.path = "";
    pane._emptyHtml = emptyHtml;
    pane.innerHTML = emptyHtml;
    return;
  }
  if (pane.dataset.path === path) {
    if (!force) return;
    // Forced re-render of the same file with the same content is not a
    // file change: rebuilding would lose caret, scroll and undo. Only
    // rebuild when the buffer/cache content (or binary identity) moved.
    const c0 = wsp.cache.get(path);
    const ed0 = $("#wi-ed", pane);
    if (c0?.binary) { if (pane._binSig === (c0.sig ?? path)) return; }
    else if (ed0 && ed0.value === (wsp.buffer ?? c0?.content ?? "")) return;
  }
  wspEditorViewCapture($("#wi-ed", pane), pane.dataset.path);
  detachEditor();
  pane.dataset.path = path;
  const c = wsp.cache.get(path);
  pane._binSig = c?.binary ? (c.sig ?? path) : null;
  pane._emptyHtml = null;
  const body = c?.binary
    ? (/^image\//.test(c.mime) ? `<img class="wi-img" alt="${esc(path)}" src="${wspDataUrl(c)}">` : `<div class="wi-hint">binary · ${esc(c.mime || "unknown type")}</div>`)
    : `<div class="wi-hl-wrap${wsp.wrap ? " wrap" : ""}"><div class="wi-gutter-bg" aria-hidden="true"></div><pre class="wi-line-mirror" aria-hidden="true"></pre><pre class="wi-hl" id="wi-hl" aria-hidden="true"><code></code></pre><textarea class="wi-ed hl" id="wi-ed" spellcheck="false" autocapitalize="off" autocorrect="off" aria-label="Edit ${esc(path)}"></textarea></div>`;
  pane.innerHTML = `<div class="wi-acts">${c?.binary ? "" : `<button type="button" data-e="save">save</button><button type="button" data-e="revert">revert</button>${(wsp.buffer ?? c?.content ?? "") === "" && c?.content ? `<button type="button" data-e="restore-erased" title="Editor is empty but the saved file is not — restore it">restore erased file</button>` : ""}<div class="wi-menu-wrap"><button type="button" class="wi-menu-btn" id="wi-menu-btn" title="Editor actions" aria-haspopup="menu" aria-expanded="false" aria-controls="wi-menu">⋯</button><div class="wi-menu" id="wi-menu" role="menu" aria-label="Editor actions" hidden><button type="button" role="menuitem" data-e="find" title="Find in file or workspace (Ctrl/⌘+F)">find</button><button type="button" role="menuitem" data-e="def" title="Go to definition of the symbol at the caret">go to def</button><button type="button" role="menuitem" data-e="refs" title="Occurrences of the word at the caret in this file">references</button><button type="button" role="menuitem" data-e="rename" title="Preview a semantic rename of a function-local JS/TS binding in this file">rename</button><button type="button" role="menuitem" data-e="move" title="Move the top-level value at the caret to another file, editing both">move to file</button><button type="button" role="menuitem" data-e="lifecycle" title="Where this object is defined, constructed, cloned, mutated, referenced">lifecycle</button><button type="button" role="menuitem" data-e="diag" title="Build-time (ws_check) and run-time diagnostics">diagnostics</button><button type="button" role="menuitem" data-e="actions" aria-haspopup="menu" aria-expanded="false" title="Context actions for the caret or selection">actions</button><button type="button" role="menuitem" data-e="fold" title="Collapse brace blocks (Ctrl+Shift+[)">collapse braces</button><button type="button" role="menuitem" data-e="unfold" title="Expand all brace blocks (Ctrl+Shift+])">expand braces</button><button type="button" role="menuitem" data-e="wrap" aria-pressed="${wsp.wrap}" title="Toggle line wrap">wrap</button><button type="button" role="menuitem" data-e="ai" title="Ask the agent about this file or selection">✦ ask AI</button></div></div>`}<span class="ed-path" title="${esc(path)}">${esc(path)}</span></div>${c?.binary ? "" : `<div class="wi-results" id="wi-results" hidden></div>`}${body}${c?.binary ? "" : (globalThis.wspKit?.editorBarHTML?.(path) ?? "")}`;
  const ed = $("#wi-ed");
  if (!ed) return;
  ed.value = wsp.buffer ?? c?.content ?? "";
  // Cache miss + no buffer (rename, cache clear): never leave a blank
  // editor standing — fetch the file; wspEdit re-renders with content.
  const serverSize = typeof wsFiles !== "undefined" ? wsFiles.find((x) => x.path === path)?.bytes : undefined;
  if (ed.value === "" && !wsp.dirty && wsp.buffer == null && serverSize > 0 && pane._erasedSig !== `${path}:${serverSize}` && typeof wspEdit === "function") {
    // Erased/empty editor over a non-empty file is never the truth:
    // refetch from the server and restore the content.
    pane._erasedSig = `${path}:${serverSize}`;
    Promise.resolve(wspEdit(path, true)).finally(() => { if (pane._erasedSig === `${path}:${serverSize}` && $("#wi-ed")?.value) pane._erasedSig = null; });
  }
  if (wsp.buffer == null && !c && typeof wspEdit === "function" && !pane._fetching) {
    pane._fetching = path;
    Promise.resolve(wspEdit(path, true)).finally(() => { if (pane._fetching === path) pane._fetching = null; });
  }
  // Syntax highlighting overlay: a highlighted <pre> sits behind a transparent
  // textarea; both scroll together so the highlight always matches the text.
  const lines = editorLineNumbers(ed, ed.parentElement);
  const adorn = editorAdornAttach(ed, path);
  // Optional layers are guarded: a throw here previously left a
  // transparent textarea with a frozen highlight — typed text
  // invisible. The editor itself must always attach.
  const guardAttach = (fn) => { try { return fn() ?? (() => {}); } catch { return () => {}; } };
  const detachCompletion = guardAttach(() => editorCompletionAttach(ed, path));
  const detachCtxMenu = guardAttach(() => globalThis.editorCtxAttach?.(ed, path));
  const detachIde = guardAttach(() => globalThis.editorIdeAttach?.(ed, path, { savedContent: () => wsp.cache.get(path)?.content ?? "" }));
  const detachFold = guardAttach(() => globalThis.editorFoldAttach?.(ed, path));
  const hlSync = adorn.sync;
  hlSync();
  wspEditorViewRestore(ed, path);
  let autosaveTimer = 0;
  const onEditorInput = () => {
    wsp.buffer = globalThis.editorFoldFull ? editorFoldFull(ed) : ed.value; hlSync(); lines.sync();
    wspEditorViewCapture(ed, path);
    if (wsp.live && typeof wspSchedule === "function") wspSchedule(120); // immediate preview of modified buffer (split view)
    if (!wsp.dirty) { wsp.dirty = true; wspRenderEditor(); }
    globalThis.wspKit?.onEditor?.();
    // Opt-in autosave (Settings → Editor): idle debounce, never on a
    // stale buffer (server copy changed — explicit choice required).
    clearTimeout(autosaveTimer);
    const secs = typeof preferences !== "undefined" ? preferences.editorAutosaveSeconds : 0;
    if (secs > 0) autosaveTimer = setTimeout(() => {
      if (wsp.editing === path && wsp.dirty && wsp.stale !== path && ed.isConnected) wspSaveFile();
    }, secs * 1000);
  };
  const onEditorKeydown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); wspSaveFile(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !e.altKey) { e.preventDefault(); if (globalThis.wspKit?.findUI) globalThis.wspKit.findUI(); else wiFind(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "h" && !e.altKey) { e.preventDefault(); if (globalThis.wspKit?.findUI) globalThis.wspKit.findUI({ replace: true }); else wiFind(true); }
    else if (e.key === "F3" && $("#wsp-find-bar")?._navigate) { e.preventDefault(); $("#wsp-find-bar")._navigate(e.shiftKey ? -1 : 1); }
    else if (e.key === "Escape" && $("#wsp-find-bar")) { e.preventDefault(); $("#wsp-find-bar").remove(); ed.focus(); }
    else if (e.key === "Tab" && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (globalThis.wspKit?.indent?.(ed, e.shiftKey)) return;
      const unit = typeof kitIndentUnit === "function" ? kitIndentUnit() : "  ";
      if (e.shiftKey) { if (typeof kitIndent === "function") kitIndent(ed, true); return; }
      // A non-collapsed single-line selection is left alone rather than
      // being replaced by one indent unit (multi-line goes via kitIndent).
      if (ed.selectionStart !== ed.selectionEnd) return;
      // Caret in leading whitespace: advance to the next tab stop.
      if (ed.selectionStart === ed.selectionEnd) {
        const v = ed.value, ls = v.lastIndexOf("\n", ed.selectionStart - 1) + 1;
        const prefix = v.slice(ls, ed.selectionStart);
        if (/^[ \t]*$/.test(prefix)) {
          const tabSize = typeof kitTabSize === "function" ? kitTabSize() : unit.length;
          const col = typeof kitTabColumn === "function" ? kitTabColumn(prefix) : prefix.length;
          const ins = " ".repeat(tabSize - (col % tabSize));
          if (typeof edReplace === "function") edReplace(ed, ins, undefined, undefined, true);
          else { ed.setRangeText(ins, ed.selectionStart, ed.selectionEnd, "end"); ed.dispatchEvent(new Event("input", { bubbles: true })); }
          return;
        }
      }
      // execCommand insertText keeps the native undo stack; setRangeText does not.
      if (typeof edReplace === "function") edReplace(ed, unit, undefined, undefined, true);
      else { ed.setRangeText(unit, ed.selectionStart, ed.selectionEnd, "end"); ed.dispatchEvent(new Event("input", { bubbles: true })); }
    }
    else if (globalThis.wspKit?.editorKeydown?.(e, ed)) { /* pair / auto-indent handled */ }
  };
  // Smart paste: shift multi-line clipboard text so its relative indentation
  // lands correctly at the caret line, preserving the native undo stack.
  const onEditorPaste = (e) => {
    const text = e.clipboardData?.getData("text/plain");
    if (!text || !text.includes("\n")) return;
    const v = ed.value, s = ed.selectionStart, en = ed.selectionEnd;
    const ls = v.lastIndexOf("\n", s - 1) + 1;
    const lineEndIdx = v.indexOf("\n", ls);
    const lineText = v.slice(ls, lineEndIdx < 0 ? v.length : lineEndIdx);
    const caretIndent = /^[ \t]*/.exec(lineText)[0];
    const unitLen = typeof kitTabSize === "function" ? kitTabSize() : 2;
    const colOf = (ws) => typeof kitTabColumn === "function" ? kitTabColumn(ws) : ws.length;
    const pasted = text.replace(/\r\n?/g, "\n").split("\n");
    const firstIndent = /^[ \t]*/.exec(pasted[0])[0];
    const delta = colOf(caretIndent) - colOf(firstIndent);
    const inLeadingWs = /^[ \t]*$/.test(v.slice(ls, s));
    const shifted = pasted.map((l, idx) => {
      if (idx === 0) return inLeadingWs ? caretIndent + l.slice(firstIndent.length) : l;
      if (!l.trim()) return l;
      if (delta > 0) return " ".repeat(delta) + l;
      if (delta < 0) {
        let remove = -delta, out = l, col = 0;
        while (out && remove > 0 && /[ \t]/.test(out[0])) {
          const w = out[0] === "\t" ? unitLen - (col % unitLen) : 1;
          if (w > remove) { out = " ".repeat(w - remove) + out.slice(1); remove = 0; break; }
          remove -= w; col += w; out = out.slice(1);
        }
        return out;
      }
      return l;
    }).join("\n");
    e.preventDefault();
    if (inLeadingWs) ed.setSelectionRange(ls, en);
    if (typeof edReplace === "function") edReplace(ed, shifted, undefined, undefined, true);
    else { ed.setRangeText(shifted, ed.selectionStart, ed.selectionEnd, "end"); ed.dispatchEvent(new Event("input", { bubbles: true })); }
  };
  const captureView = () => wspEditorViewCapture(ed, path);
  ed.addEventListener("scroll", hlSync);
  ed.addEventListener("scroll", captureView);
  ed.addEventListener("select", captureView);
  ed.addEventListener("keyup", captureView);
  ed.addEventListener("click", captureView);
  ed.addEventListener("input", onEditorInput);
  ed.addEventListener("keydown", onEditorKeydown);
  ed.addEventListener("paste", onEditorPaste);
  detachEditor = () => {
    clearTimeout(autosaveTimer);
    wspEditorViewCapture(ed, path);
    ed.removeEventListener("scroll", hlSync);
    ed.removeEventListener("scroll", captureView);
    ed.removeEventListener("select", captureView);
    ed.removeEventListener("keyup", captureView);
    ed.removeEventListener("click", captureView);
    ed.removeEventListener("input", onEditorInput);
    ed.removeEventListener("keydown", onEditorKeydown);
    ed.removeEventListener("paste", onEditorPaste);
    lines.detach(); detachCompletion(); detachCtxMenu(); detachIde(); detachFold(); adorn.detach();
  };
}
$("#wsp-ed")?.addEventListener("click", (e) => {
  const menuBtn = e.target.closest("#wi-menu-btn");
  const menu = $("#wi-menu", $("#wsp-ed"));
  const closeMenu = () => { if (menu) menu.hidden = true; $("#wi-menu-btn")?.setAttribute("aria-expanded", "false"); };
  if (menuBtn && menu) {
    const opening = menu.hidden;
    menu.hidden = !opening;
    menuBtn.setAttribute("aria-expanded", String(opening));
    if (opening) menu.querySelector("[role='menuitem']")?.focus();
    return;
  }
  if (menu && !menu.hidden && !e.target.closest(".wi-menu")) closeMenu();
  const a = e.target.closest("[data-e]")?.dataset.e;
  if (!a) return;
  closeMenu();
  if (a === "save") wspSaveFile();
  else if (a === "revert") { wsp.dirty = false; wsp.buffer = null; wsp.stale = null; wspEdit(wsp.editing, true); }
  else if (a === "restore-erased") { const saved = wsp.cache.get(wsp.editing)?.content ?? ""; wsp.buffer = saved; wsp.dirty = false; wspRenderEditor(true); toast(`restored ${wsp.editing} (${saved.length} chars)`); }
  else if (a === "find") { if (globalThis.wspKit?.findUI) globalThis.wspKit.findUI(); else wiFind(); }
  else if (a === "def") wiGoDef();
  else if (a === "rename") wiRename();
  else if (a === "move") wiMoveValue();
  else if (a === "lifecycle") wiObjectLifecycle();
  else if (a === "refs") wiSemanticRefs();
  else if (a === "diag") wiDiagnostics();
  else if (a === "wrap") {
    wsp.wrap = !wsp.wrap; store.set("wsp.wrap", wsp.wrap);
    $(".wi-hl-wrap", $("#wsp-ed"))?.classList.toggle("wrap", wsp.wrap);
    e.target.closest("[data-e]").setAttribute("aria-pressed", String(wsp.wrap));
    // white-space change can leave stale scroll offsets on the overlay/mirror.
    $("#wi-ed")?.dispatchEvent(new Event("scroll"));
  }
  else if (a === "fold") globalThis.editorFoldAll?.($("#wi-ed"), true);
  else if (a === "unfold") globalThis.editorFoldAll?.($("#wi-ed"), false);
  else if (a === "ai") globalThis.wspKit?.askAboutFile?.();
  else if (a === "actions") { const ed = $("#wi-ed"); if (ed) globalThis.kitSmartActions?.(ed, wsp.editing); }
});

$("#wsp-ed")?.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const menu = $("#wi-menu", $("#wsp-ed"));
  if (menu && !menu.hidden) {
    e.preventDefault(); e.stopPropagation();
    menu.hidden = true;
    $("#wi-menu-btn")?.setAttribute("aria-expanded", "false");
    $("#wi-ed")?.focus({ preventScroll: true });
  }
}, true);
