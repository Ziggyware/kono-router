// ---- file snapshots ------------------------------------------------------------
function wspOnFiles() {
  if (!wsp.open) return;
  const sigs = new Map(wsFiles.map((f) => [f.path, wspSig(f)]));
  const sig = [...sigs].map(([p, s]) => p + "=" + s).sort().join("|");
  const filesChanged = sig !== wsp.sig;
  // Code view updates only when code files change: a refresh that
  // finds the identical file set leaves entry/tree/inspector/editor
  // DOM untouched (selection/filter/entry changes render themselves
  // at their own call sites). First render (sigs unset) and a pending
  // editor reload still go through.
  if (!filesChanged && wsp.sigs && !wsp.reloadEditor) return;
  if (filesChanged) {
    if (wsp.sigs) for (const [p, s] of sigs) if (wsp.sigs.get(p) !== s) {
      wsp.flash.add(p);
      // Flag ancestor folders too, so a change inside a collapsed
      // directory still signals where it happened.
      const parts = p.split("/");
      for (let i = 1; i < parts.length; i++) wsp.flash.add(parts.slice(0, i).join("/") + "/");
      wsp.recent = [p, ...(wsp.recent || []).filter((x) => x !== p)].slice(0, 8);
      if (p === wsp.editing) { if (wsp.dirty) wsp.stale = p; else wsp.reloadEditor = true; }
    }
    wsp.sig = sig;
    wsp.sigs = sigs;
    wsp._treeCache = null;
    if (wsp.live) wspSchedule();
  } else { wsp.sig = sig; wsp.sigs = sigs; }
  wspRenderEntry();
  wspRenderTree();
  if (wsp.reloadEditor) { wsp.reloadEditor = false; wspEdit(wsp.editing, true); }
  else if (!wsp.editing || wsp.stale) wspInspect();
  globalThis.wspKit?.onTree?.();
}

// ---- layout ----------------------------------------------------------------------
const wspIsMobile = () => matchMedia("(max-width: 899px)").matches;
const wspSupported = () => !wspIsMobile();
function wspSave() {
  // Minimizing the phone studio must not erase the desktop split-pane preference.
  const desktopOpen = wspIsMobile() ? Boolean(store.get("wsp", {}).open) : wsp.open;
  store.set("wsp", { open: desktopOpen, entry: wsp.entry, live: wsp.live, vp: wsp.vp, chat: wsp.chat, tree: wsp.tree, treeH: wsp.treeH, con: wsp.con, pane: wsp.pane, collapsed: [...wsp.collapsed] });
}
function wspLayout() {
  const view = $("#v-chat");
  view.style.setProperty("--chat-w", (wsp.chat * 100).toFixed(2) + "%");
  view.style.setProperty("--tree-w", wsp.tree + "px");
  view.style.setProperty("--tree-h", (wsp.treeH * 100).toFixed(2) + "%");
  view.style.setProperty("--con-h", wsp.con + "px");
  view.style.setProperty("--pane-grow", (wsp.pane * 100).toFixed(2));
  $("#wsp-split-code")?.setAttribute("aria-valuenow", String(Math.round(wsp.pane * 100)));
  wspPanes();
  const stage = $("#wsp-stage");
  if (wsp.vp === "auto") { delete stage.dataset.vp; delete stage.dataset.scaled; stage.style.removeProperty("--vp"); stage.style.removeProperty("--vp-scale"); }
  else {
    const vp = Number(wsp.vp) || 390;
    stage.dataset.vp = wsp.vp;
    stage.style.setProperty("--vp", vp + "px");
    // A viewport wider than the stage scales down whole, instead of
    // clamping to the pane (which made Tablet/Desktop look identical).
    const avail = stage.clientWidth;
    const scale = avail > 0 && vp > avail ? avail / vp : 1;
    if (scale < 1) { stage.dataset.scaled = "1"; stage.style.setProperty("--vp-scale", scale.toFixed(4)); }
    else { delete stage.dataset.scaled; stage.style.removeProperty("--vp-scale"); }
  }
  $("#wsp-vp").value = wsp.vp;
  for (const b of $$("[data-vp-set]")) b.setAttribute("aria-pressed", String(b.dataset.vpSet === String(wsp.vp)));
  $("#wsp-live").setAttribute("aria-pressed", String(wsp.live));
}
function wspShow(on) {
  wsp.open = on;
  $("#v-chat").classList.toggle("wsp-on", on);
  $("#wsp").hidden = $("#wsp-split").hidden = !on;
  document.body.classList.toggle("wsp-mobile-open", Boolean(on && wspIsMobile() && current === "chat"));
  wspSave();
  // A folded chat only makes sense beside the workspace.
  if (!on) {
    wsWatch(false); $("#wsp-frame").srcdoc = ""; wsp.builtSig = ""; foldSet($("#chat-col"), false, false);
    globalThis.wspKit?.onShow?.(false);
    return;
  }
  if (wspIsMobile()) {
    foldSet($("#chat-col"), false, false);
    foldSet($("#wsp-left"), false, false);
    foldSet($("#wsp-insp-fold"), false, false);
  }
  wspLayout();
  wsp.sig = "";
  wsWatch(true);
  wspRenderTree();
  wspInspect();
  globalThis.wspKit?.onShow?.(true);
  wsRefresh(true).then(() => wspBuild(true));
}
// Chrome hit-tests out-of-process frames (the sandboxed live view) against the
// last compositor frame, so a shield added on press can lose the first moves
// and the release to the iframe. Frames are muted from hover on (arm), a
// full-viewport shield plus capture owns the drag, and a move with no button
// held ends a drag whose release was lost.
const wspW = () => $("#v-chat").clientWidth;
splitter($("#wsp-split"), {
  axis: "x",
  get: () => $(".chat", $("#v-chat")).getBoundingClientRect().width,
  set: (px) => { wsp.chat = px / wspW(); },
  min: () => 300, max: () => wspW() - 385,
  reset: () => { wsp.chat = 0.44; },
});
splitter($("#wsp-split-2"), {
  axis: "x",
  get: () => wsp.tree,
  set: (px) => { wsp.tree = px; },
  min: () => 120, max: () => Math.max(150, $("#wsp").clientWidth - 225),
  reset: () => { wsp.tree = 200; },
});
splitter($("#wsp-split-y"), {
  axis: "y",
  get: () => $("#wsp-tree").getBoundingClientRect().height,
  set: (px) => { wsp.treeH = px / Math.max(1, $("#wsp-left").clientHeight); },
  min: () => 48, max: () => Math.max(48, $("#wsp-left").clientHeight - 53),
  reset: () => { wsp.treeH = 0.58; },
});
// Code|output splitter: axis follows the pane mode (vertical = side by
// side, horizontal = stacked), so it binds dragShield directly instead
// of the fixed-axis splitter(). Ratio persists as wsp.pane.
{
  const handle = $("#wsp-split-code");
  if (handle) {
    const vertical = () => wspPaneMode() === "vertical";
    const span = () => {
      const r = $("#wsp-panes").getBoundingClientRect();
      return Math.max(1, (vertical() ? r.width : r.height) - 7);
    };
    const apply = (px) => {
      const s = span(), lo = Math.min(160, s / 2);
      wsp.pane = Math.min(s - lo, Math.max(lo, px)) / s;
      wspLayout();
    };
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const axis = vertical() ? "x" : "y";
      const start = axis === "x" ? e.clientX : e.clientY, v0 = wsp.pane * span();
      handle.classList.add("drag");
      dragShield(axis, (ev) => apply(v0 + (axis === "x" ? ev.clientX : ev.clientY) - start),
        () => { handle.classList.remove("drag"); wspSave(); }, handle, e.pointerId);
    });
    armSplit(handle);
    handle.addEventListener("keydown", (e) => {
      const step = (e.shiftKey ? 80 : 16) * (["ArrowRight", "ArrowDown"].includes(e.key) ? 1 : -1);
      if (e.key === "Home") apply(0);
      else if (e.key === "End") apply(span());
      else if (["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(e.key)) apply(wsp.pane * span() + step);
      else return;
      e.preventDefault();
      wspSave();
    });
    handle.addEventListener("dblclick", () => { wsp.pane = 0.5; wspLayout(); wspSave(); });
  }
}
// The console's top edge resizes it too: drag the header.
$("#wsp-con-h").addEventListener("pointerdown", (e) => {
  if (wspIsMobile() || $("#wsp-con-b").hidden || e.button !== 0 || e.target.closest("#wsp-con-clr, #wsp-con-fix")) return;
  const y0 = e.clientY, h0 = wsp.con, h = e.currentTarget;
  let moved = false;
  e.preventDefault();
  dragShield("y", (ev) => {
    if (Math.abs(ev.clientY - y0) > 3) moved = true;
    wsp.con = Math.round(Math.min(innerHeight * 0.7, Math.max(60, h0 - (ev.clientY - y0))));
    wspLayout();
  }, () => {
    if (!moved) return;
    wspSave();
    // A resize is not a toggle: swallow the click that follows the release.
    const swallow = (ev) => ev.stopImmediatePropagation();
    h.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => h.removeEventListener("click", swallow, { capture: true }), 0);
  }, h, e.pointerId);
});
armSplit($("#wsp-con-h"));

$("#wsp-entry").addEventListener("change", (e) => { wsp.entry = e.target.value; wsp.page = ""; wspSave(); wspRenderTree(); wspInspect(); wspBuild(); });
$("#wsp-reload").addEventListener("click", () => { wsp.cache.clear(); wsReadFailures.clear(); wsRefresh(true).then(wspBuild); });
$("#wsp-live").addEventListener("click", () => { wsp.live = !wsp.live; wspLayout(); wspSave(); if (wsp.live) wspBuild(); });
$("#wsp-vp").addEventListener("change", (e) => { wsp.vp = e.target.value; wspLayout(); wspSave(); });
$("#wsp-pop").addEventListener("click", async () => {
  if (wsp.tab === "preview") { if (wsp.doc) launchAppSandbox(wsp.doc, wsp.page || wspEntry()); else toast("nothing built yet", true); return; }
  try { const r = await wspDocNow(); if (r) launchAppSandbox(r.doc, r.page); else toast("no entry point", true); }
  catch (e) { toast("build failed: " + e.message, true); }
});
$("#wsp-more").addEventListener("click", () => wsDrawerOpen());
$("#wsp-close").addEventListener("click", () => wspGuard(() => { if (globalThis.wspKit?.minimize) globalThis.wspKit.minimize(); else wspShow(false); }));
addEventListener("resize", () => { if (wsp.open) { wspLayout(); globalThis.wspKit?.onViewport?.(); } });
addEventListener("beforeunload", (e) => { if (wsp.dirty) e.preventDefault(); });

async function wsOpen(path) {
  wsCur = path;
  $("#ws-editor-wrap").hidden = false;
  $("#ws-cur-path").textContent = path;
  $("#ws-stat").textContent = "loading…";
  try {
    const read = await wsReadFull(path);
    if (read.binary) {
      $("#ws-editor").value = "";
      $("#ws-editor").disabled = true;
      $("#ws-stat").textContent = `binary file (${read.bytes} B) — not editable here`;
    } else {
      $("#ws-editor").disabled = false;
      $("#ws-editor").value = read.content ?? "";
      $("#ws-stat").textContent = `${read.bytes} B`;
    }
  } catch (e) { $("#ws-stat").textContent = "open failed: " + e.message; }
  const tp = $("#ws-transpile");
  if (tp) tp.hidden = !/\.(ts|tsx|jsx|mts)$/i.test(path);
  renderWsFiles();
}

$("#ws-files")?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-ws-open]");
  if (b) wsOpenAny(b.dataset.wsOpen);
});
$("#ws-refresh")?.addEventListener("click", wsRefresh);
$("#ws-analyze")?.addEventListener("click", () => analyzeWorkspace());
// ---- rename / move + folders ----------------------------------------------
// Rename goes through fs_move so file references (imports, href/src,
// CSS url, Markdown links) are rewritten to the new name; the editor
// buffer is saved first so unsaved edits move with the file.
$("#ws-rename")?.addEventListener("click", () => {
  if (!wsCur) return;
  $("#ws-rename-input").value = wsCur;
  $("#ws-rename-row").hidden = false;
  $("#ws-rename-input").focus();
});
$("#ws-rename-cancel")?.addEventListener("click", () => { $("#ws-rename-row").hidden = true; });
$("#ws-rename-apply")?.addEventListener("click", async () => {
  const from = wsCur;
  const to = $("#ws-rename-input").value.trim().replace(/^\/+/, "");
  if (!from || !to || to === from) { $("#ws-rename-row").hidden = true; return; }
  if (wsFiles.some((f) => f.path === to)) { toast(`"${to}" already exists`, true); return; }
  try {
    await wsExec("fs_write", { path: from, content: $("#ws-editor").value });
    const moveResult = await wsExec("fs_move", { from, to });
    wsCur = to;
    $("#ws-cur-path").textContent = to;
    $("#ws-rename-row").hidden = true;
    toast(`Moved ${from} → ${to}${moveResult?.reference_count ? ` · updated ${moveResult.reference_count} reference(s)` : ""}`);
    wsRefresh();
    renderWsFiles();
  } catch (e) { toast("Rename failed: " + e.message, true); }
});
$("#ws-folder-btn")?.addEventListener("click", async () => {
  const name = $("#ws-new-name").value.trim().replace(/^\/+|\/+$/g, "");
  if (!name) { toast("Type a folder name in the new-file box first", true); return; }
  try {
    await wsExec("fs_write", { path: name + "/.gitkeep", content: "" });
    $("#ws-new-name").value = "";
    toast(`Folder ${name}/ created`);
    wsRefresh();
  } catch (e) { toast("Folder create failed: " + e.message, true); }
});

$("#ws-transpile")?.addEventListener("click", async () => {
  if (!wsCur) return;
  const target = wsCur.replace(/\.(tsx?|jsx|mts)$/i, ".js");
  toast(`Transpiling ${wsCur}…`);
  const r = await sbxTranspile($("#ws-editor").value, wsCur);
  if (r.error) { toast("Transpile failed: " + r.error, true); return; }
  try {
    await wsExec("fs_write", { path: target, content: r.code });
    toast(`Transpiled → ${target}`);
    wsRefresh();
  } catch (e) { toast("Transpile write failed: " + e.message, true); }
});
$("#ws-new-btn")?.addEventListener("click", async () => {
  const name = $("#ws-new-name").value.trim().replace(/^\/+/, "");
  if (!name) { toast("name the new file first", true); return; }
  try {
    await wsExec("fs_write", { path: name, content: "" });
    $("#ws-new-name").value = "";
    await wsRefresh();
    wsOpenAny(name);
  } catch (e) { toast("create failed: " + e.message, true); }
});
$("#ws-save")?.addEventListener("click", async () => {
  if (!wsCur) return;
  $("#ws-stat").textContent = "saving…";
  try {
    const r = await wsExec("fs_write", { path: wsCur, content: $("#ws-editor").value });
    $("#ws-stat").textContent = `saved · ${r.bytes} B`;
    wsRefresh();
  } catch (e) { $("#ws-stat").textContent = "save failed: " + e.message; }
});
// Run the workspace project, not just the open buffer: an HTML file's
// relative <link>/<script src> references are inlined from the workspace
// (marked with data-sbx so debug origins name the real file, and with
// data-sbx-ts when the sibling is TypeScript), and a JS/TS file runs
// wrapped as its own app so it transpiles and debugs under its own name.
async function wsRunProject() {
  if (!wsCur) return;
  const code = $("#ws-editor").value;
  const dir = wsCur.includes("/") ? wsCur.slice(0, wsCur.lastIndexOf("/") + 1) : "";
  if (/\.(tsx?|jsx|mjs)$/i.test(wsCur)) {
    const isTs = /\.(tsx?|mts)$/i.test(wsCur) || /\.jsx$/i.test(wsCur);
    const tag = "<" + "script" + ` data-sbx="${esc(wsCur)}"${isTs ? ' data-sbx-ts="1"' : ""}>\n${code.replace(/<\/script/gi, "<\\/script")}\n` + "<" + "/script>";
    launchAppSandbox(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(wsCur)}</title></head><body>${tag}</body></html>`, wsCur);
    return;
  }
  if (!/\.html?$/i.test(wsCur)) { toast("Run works for HTML and JS/TS files", true); return; }
  const missing = [];
  const resolveRef = (ref) => {
    if (/^(https?:)?\/\//i.test(ref) || ref.startsWith("data:") || ref.startsWith("/")) return null;
    return dir + ref.replace(/^\.\//, "");
  };
  const readSibling = async (path) => {
    try { const r = await wsReadFull(path); return r.binary ? null : (r.content ?? ""); }
    catch { return null; }
  };
  let doc = code;
  // script srcs, replaced back-to-front so offsets stay valid
  const sRe = /<[s]cript([^>]*?)src=["']([^"']+)["']([^>]*)>\s*<\/[s]cript>/gi;
  const sTags = [];
  let sm;
  while ((sm = sRe.exec(code))) sTags.push({ full: sm[0], src: sm[2], at: sm.index });
  for (let i = sTags.length - 1; i >= 0; i--) {
    const t = sTags[i];
    const path = resolveRef(t.src);
    if (!path) continue;
    const content = await readSibling(path);
    if (content === null) { missing.push(t.src); continue; }
    const isTs = /\.(tsx?|mts)$/i.test(path) || /\.jsx$/i.test(path);
    const tag = "<" + "script" + ` data-sbx="${esc(path)}"${isTs ? ' data-sbx-ts="1"' : ""}>\n${content.replace(/<\/script/gi, "<\\/script")}\n` + "<" + "/script>";
    doc = doc.slice(0, t.at) + tag + doc.slice(t.at + t.full.length);
  }
  // stylesheet links
  const lRe = /<link[^>]*href=["']([^"']+)["'][^>]*>/gi;
  const lTags = [];
  let lm;
  while ((lm = lRe.exec(doc))) lTags.push({ full: lm[0], href: lm[1], at: lm.index });
  for (let i = lTags.length - 1; i >= 0; i--) {
    const t = lTags[i];
    if (!/\.css($|\?)/i.test(t.href)) continue;
    const path = resolveRef(t.href);
    if (!path) continue;
    const content = await readSibling(path);
    if (content === null) { missing.push(t.href); continue; }
    doc = doc.slice(0, t.at) + `<style data-sbx="${esc(path)}">\n${content}\n</style>` + doc.slice(t.at + t.full.length);
  }
  if (missing.length) toast("Not in the workspace (left as-is): " + missing.join(", "));
  launchAppSandbox(doc, wsCur);
}

$("#ws-run")?.addEventListener("click", () => { if (wsCur) wsRunProject(); });
$("#ws-dl")?.addEventListener("click", () => {
  if (!wsCur) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([$("#ws-editor").value], { type: "text/plain" }));
  a.download = wsCur.split("/").pop() || "file.txt";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), (globalThis.konoTiming?.('timing_workspace_layout_1') ?? 4000));
});
$("#ws-del")?.addEventListener("click", async () => {
  if (!wsCur) return;
  try {
    await wsExec("fs_delete", { path: wsCur });
    toast(`deleted ${wsCur}`);
    wsCur = null;
    $("#ws-editor-wrap").hidden = true;
    wsRefresh();
  } catch (e) { toast("delete failed: " + e.message, true); }
});

