// ---- 12. event wiring & gestures -------------------------------------------------
// All workspace-kit-*.js slices have now evaluated: publish the cross-slice hooks
// before attaching listeners or allowing kitBoot() to run.
Object.assign(wspKit, {
  sync: kitSync,
  harvestBlocks: wspHarvestBlocks,
  formatCode: wspFormatCode,
  onFiles: kitOnFiles,
  onTree: kitOnTree,
  onConsole: kitOnConsole,
  onError: kitOnError,
  onEditor: kitOnEditor,
  onFrameMessage: kitOnFrameMessage,
  fileIcon: kitFileIcon,
  treeEmptyHTML: kitTreeEmptyHTML,
  editorEmptyHTML: kitEditorEmptyHTML,
  emptyPreviewHTML: kitEmptyPreviewHTML,
  fileMenu: kitFileMenu,
  editorBarHTML: kitEditorBarHTML,
  editorKeydown: kitEditorKeydown,
  indent: kitIndent,
  findUI: kitFindUI,
  askAboutFile: kitAskAboutFile,
});

$("#wsp-dock")?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-wtab]");
  if (b) kitTab(b.dataset.wtab, { user: true });
});
$("#wsp-agent-chip")?.addEventListener("click", () => {
  if (wspIsMobile()) { kitTab("chat", { user: true }); if (!chatCtl) $("#cinput").focus(); }
  else kitTab("chat", { user: true });
});
$("#wsp-agent-focus")?.addEventListener("click", () => { foldSet($("#chat-col"), false); $("#cinput").focus(); });
$("#wsp-save-top")?.addEventListener("click", () => wspSaveFile());
$("#wsp-kit-btn")?.addEventListener("click", () => {
  if (wspIsMobile()) kitTab(wsp.mtab === "tools" ? "files" : "tools", { user: true });
  else kitOpen($("#wsp-kit").hidden);
});
$("#wsp-kit-x")?.addEventListener("click", () => { if (wspIsMobile()) kitTab("files", { user: true }); else kitOpen(false); });
$("#ws-pill")?.addEventListener("click", () => openWorkspace(null, wspIsMobile() ? (liveWsFiles().length && wspEntry() && !chatCtl ? "preview" : "files") : undefined));

$("#wsp-fq")?.addEventListener("input", (e) => { wsp.filter = e.target.value; wspRenderTree(); });
$("#wsp-f-new")?.addEventListener("click", () => {
  const base = wsp.sel ? (wsp.sel.endsWith("/") ? wsp.sel : wspDir(wsp.sel)) : "";
  kitSheetPrompt("New file", "File path", base, "Create", async (v) => {
    const path = uniqueWsPath(v);
    await wsExec("fs_write", { path, content: "" }); await wsRefresh(true); wspEdit(path);
  });
});
$("#wsp-f-dir")?.addEventListener("click", () => {
  const base = wsp.sel ? (wsp.sel.endsWith("/") ? wsp.sel : wspDir(wsp.sel)) : "";
  kitSheetPrompt("New folder", "Folder path", base, "Create folder", async (v) => {
    const dir = v.replace(/\/+$/, "");
    await wsExec("fs_write", { path: dir + "/.gitkeep", content: "" });
    wsp.collapsed.delete(dir + "/"); wsp.sel = dir + "/"; await wsRefresh(true); wspInspect(); toast(`created ${dir}/`);
  });
});
$("#wsp-f-toggle")?.addEventListener("click", () => {
  // Collapse/expand the subfolders (src/, tests/, …); the root always
  // reopens so root files stay visible. Root itself collapses from
  // its own row/twisty. Folder list comes from the files, not the
  // visible rows, so it works while the root is collapsed too.
  const dirs = new Set();
  for (const f of wsFiles) {
    const parts = f.path.split("/").filter(Boolean);
    let prefix = "";
    for (const part of parts.slice(0, -1)) { prefix += part + "/"; dirs.add(prefix); }
  }
  const anyOpen = [...dirs].some((d) => !wsp.collapsed.has(d));
  for (const d of dirs) { if (anyOpen) wsp.collapsed.add(d); else wsp.collapsed.delete(d); }
  wsp.collapsed.delete("/");
  wspSave(); wspRenderTree();
});
$("#wsp-recent")?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-recent]");
  if (b) wspEdit(b.dataset.recent);
});

// Empty-state buttons inside tree, editor and preview share data-tree-act.
for (const root of [$("#wsp-tree"), $("#wsp-ed"), $("#wsp-empty")]) {
  root?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-tree-act]");
    if (!b) return;
    const act = b.dataset.treeAct;
    if (act.startsWith("tpl:")) kitCreateTemplate(act.slice(4));
    else if (act === "harvest") kitHarvestReply();
    else if (act === "builder") openAppBuilder();
    else if (act === "agent") kitTab("chat", { user: true });
    else if (act === "clear-filter") { wsp.filter = ""; $("#wsp-fq").value = ""; wspRenderTree(); }
    else if (act.startsWith("open:")) wspEdit(act.slice(5));
  });
}

// Long-press a file row on touch to open its action sheet.
let holdTimer = 0, holdFired = false;
$("#wsp-tree")?.addEventListener("pointerdown", (e) => {
  if (e.pointerType !== "touch") return;
  const b = e.target.closest(".tr");
  holdFired = false;
  clearTimeout(holdTimer);
  if (b) holdTimer = setTimeout(() => { holdFired = true; kitFileMenu(b.dataset.p); }, (globalThis.konoTiming?.('timing_workspace_kit_wiring_1') ?? 480));
});
for (const ev of ["pointerup", "pointercancel", "pointermove"]) $("#wsp-tree")?.addEventListener(ev, () => clearTimeout(holdTimer), { passive: true });
$("#wsp-tree")?.addEventListener("click", (e) => { if (holdFired) { e.stopImmediatePropagation(); e.preventDefault(); holdFired = false; } }, true);

// Editor CLI: commands dispatch to the same actions the old button row
// called. Ctrl+Z undo, Ctrl+Shift+Z redo, Ctrl+` focuses the prompt.
function kitCliRun(raw) {
  const out = $("#wsp-cli-out");
  const say = (t) => { if (out) out.textContent = t; };
  const [cmd, ...rest] = String(raw || "").trim().split(/\s+/);
  const ed = $("#wi-ed");
  if (!cmd) return;
  if (cmd === "help") return say("save find format undo redo comment goto <line> snippet");
  if (cmd === "goto") { const n = Number(rest[0]); if (n > 0) wspGoto({ path: wsp.editing, line: n, col: 1 }); return say("line " + n); }
  const sym = { save: "save", w: "save", find: "find", format: "format", undo: "undo", redo: "redo", comment: "comment", snippet: "snippet" }[cmd];
  if (!sym || !ed) return say("unknown: " + cmd);
  kitSymAction(ed, sym);
  say(cmd + " ✓");
}
function kitSymAction(ed, sym) {
  if (!ed) return;
  haptic(4);
  if (sym === "undo" || sym === "redo") { ed.focus({ preventScroll: true }); try { document.execCommand(sym); } catch { toast(sym + " unavailable", true); } }
  else if (sym === "tab") { if (!kitIndent(ed, false)) kitInsertToken(ed, typeof kitIndentUnit === "function" ? kitIndentUnit() : "  "); }
  else if (sym === "untab") kitIndent(ed, true);
  else if (sym === "comment") kitToggleComment(ed, wsp.editing || "");
  else if (sym === "save") wspSaveFile();
  else if (sym === "find") kitFindUI();
  else if (sym === "format") kitFormatEditor();
  else if (sym === "snippet") { if (wspIsMobile()) kitTab("tools", { user: true }); else kitOpen(true); kit.cat = "snip"; $("#wsp-kit-q").value = ""; renderKit(); }
  else kitInsertToken(ed, sym);
}
$("#wsp-ed")?.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "`") { e.preventDefault(); $("#wsp-cli-in")?.focus(); return; }
  if (e.target.id === "wsp-cli-in") {
    if (e.key === "Enter") { e.preventDefault(); kitCliRun(e.target.value); e.target.value = ""; }
    if (e.key === "Escape") $("#wi-ed")?.focus();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
    e.preventDefault();
    const ed = $("#wi-ed"); if (!ed) return;
    ed.focus({ preventScroll: true });
    try { document.execCommand(e.shiftKey ? "redo" : "undo"); } catch { /* native stack unavailable */ }
  }
});

// Preview sub-bar helpers.
for (const b of $$("[data-vp-set]")) b.addEventListener("click", () => {
  wsp.vp = b.dataset.vpSet;
  wspLayout(); wspSave(); haptic(5);
  requestAnimationFrame(() => wspLayout());
});
$("#wsp-inspect-btn")?.addEventListener("click", () => {
  if (!$("#wsp-frame").srcdoc) { toast("load the preview first, then tap Inspect", true); return; }
  kit.inspect = !kit.inspect;
  $("#wsp-inspect-btn").setAttribute("aria-pressed", String(kit.inspect));
  $("#wsp-stage").classList.toggle("inspecting", kit.inspect);
  $("#wsp-inspect-card").hidden = true;
  $("#wsp-frame").contentWindow?.postMessage({ __wsp: "inspect", on: kit.inspect }, "*");
  if (kit.inspect) toast("tap any element in the preview to inspect or restyle it");
});

// Console REPL form + history.
$("#wsp-repl")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const inp = $("#wsp-repl-in");
  const v = inp.value;
  inp.value = "";
  kitReplRun(v);
});
$("#wsp-repl-in")?.addEventListener("keydown", (e) => {
  if (e.key === "ArrowUp" && kit.replHist.length) { e.preventDefault(); kit.replIdx = Math.min(kit.replHist.length - 1, kit.replIdx + 1); e.target.value = kit.replHist[kit.replIdx]; }
  else if (e.key === "ArrowDown" && kit.replHist.length) { e.preventDefault(); kit.replIdx = Math.max(-1, kit.replIdx - 1); e.target.value = kit.replIdx < 0 ? "" : kit.replHist[kit.replIdx]; }
});

// Toolkit search, category pills, cards and output actions.
$("#wsp-kit-q")?.addEventListener("input", renderKit);
$("#wsp-kit")?.addEventListener("click", (e) => {
  const cat = e.target.closest("[data-kcat]");
  if (cat) { kit.cat = cat.dataset.kcat; renderKit(); return; }
  const c = e.target.closest("[data-kact]");
  if (c) { kitAction(c.dataset.kact, c.dataset.id)?.catch?.((err) => toast(err.message, true)); return; }
  const ko = e.target.closest("[data-ko]");
  if (!ko) return;
  const a = ko.dataset.ko;
  if (a === "close") kitOutClose();
  else if (a === "goto") { const p = ko.dataset.p; if (p) wspGoto({ path: p, line: Number(ko.dataset.l) || 1, col: Number(ko.dataset.c) || 1 }); }
  else if (a === "fix") wspFix();
  else if (a === "console") kitTab("console", { user: true });
  else if (a === "retest") kitRunTests();
  else if (a === "gentests") kitAction("ai", "tests");
  else if (a === "fixtests") wspFix({ tests: true });
  else if (a === "qtool") kitQuickToolForm(ko.dataset.n);
  else if (a === "sendres" && kit.lastToolResult) stagePrompt(`Use this ${kit.lastToolResult.name} result for "${kit.lastToolResult.query}":\n\n\`\`\`json\n${JSON.stringify(kit.lastToolResult.result, null, 2).slice(0, 5000)}\n\`\`\`\n\n`);
  else if (a === "copyres" && kit.lastToolResult) copyText(JSON.stringify(kit.lastToolResult.result, null, 2));
});

// Horizontal swipe on non-editor panels moves through the mobile dock;
// a downward pull on the workspace grab handle minimizes back to chat.
let swipe = null;
const SWIPE_PANELS = new Set(["chat", "files", "code", "preview", "console", "tools"]);
function swipeTargetOk(e) {
  if (e.target.closest("#wsp-bar, #wsp-dock")) return false;
  if (e.target.closest("input, textarea, select, iframe, pre, .wsp-symbar, .wsp-recent, .kit-cats, .ko-tabs, [contenteditable]")) return false;
  if (wsp.mtab === "preview") return false; // live app owns its touches
  return SWIPE_PANELS.includes(wsp.mtab);
}
$("#v-chat")?.addEventListener("touchstart", (e) => {
  if (!wsp.open || !wspIsMobile() || e.touches.length !== 1) { swipe = null; return; }
  const t = e.touches[0];
  if (e.target.closest("#wsp-bar")) swipe = { x: t.clientX, y: t.clientY, bar: true };
  else if (swipeTargetOk(e)) swipe = { x: t.clientX, y: t.clientY, bar: false };
  else swipe = null;
}, { passive: true });
$("#v-chat")?.addEventListener("touchend", (e) => {
  if (!swipe || !e.changedTouches.length) return;
  const t = e.changedTouches[0], dx = t.clientX - swipe.x, dy = t.clientY - swipe.y;
  const wasBar = swipe.bar;
  swipe = null;
  if (wasBar && dy > 72 && Math.abs(dy) > Math.abs(dx) * 1.4) { kitMinimize(); return; }
  if (wasBar || Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
  const i = WSP_TABS.indexOf(wsp.mtab);
  const next = WSP_TABS[(i + (dx < 0 ? 1 : WSP_TABS.length - 1)) % WSP_TABS.length];
  kitTab(next, { user: true });
}, { passive: true });

// Keep build status text mirrored into badges and device pills.
new MutationObserver(() => kitSync()).observe($("#wsp-stat"), { childList: true, characterData: true, subtree: true });

// Escape closes the toolkit overlay / inspector before anything else.
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !wsp.open) return;
  if (kit.inspect) { kitSetInspect(false); e.stopPropagation(); }
  else if (!wspIsMobile() && !$("#wsp-kit").hidden) { kitOpen(false); e.stopPropagation(); }
}, true);

cmd("workspace toolkit", () => { openWorkspace(null, "tools"); }, "builder");
cmd("workspace run tests", () => { openWorkspace(null, "tools"); kitRunTests(); }, "builder");
cmd("workspace check project", () => { openWorkspace(null, "tools"); kitStaticCheck(); }, "builder");
cmd("save reply code to workspace", () => { openWorkspace(null, "files"); kitHarvestReply(); }, "builder");
kitRenderRecent();
kitSync();
