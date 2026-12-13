// Editor context menu (right-click / long-press / Shift+F10): renders
// the pure model from editor-ctx-core.js, dispatches actions, and owns
// the multi-file preview/apply dialog. Mutating refactors always
// preview every touched file; apply re-reads targets, verifies all
// content hashes before the first write, writes with expect_sha256,
// and rolls back already-written files if a later write fails.
function editorCtxAttach(ed, path) {
  if (!ed || ed.dataset.ctxMenu) return () => {};
  ed.dataset.ctxMenu = "1";
  const core = globalThis.ctxCore;
  let menuEl = null, pressTimer = null, suppressClick = false, startX = 0, startY = 0;

  const closeMenu = (refocus = true) => {
    if (!menuEl) return;
    menuEl.remove(); menuEl = null;
    document.removeEventListener("pointerdown", onOutside, true);
    if (refocus) ed.focus({ preventScroll: true });
  };
  const onOutside = (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(false); };

  function renderItems(items, container, depth) {
    for (const it of items) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "wi-ctx-item"; b.setAttribute("role", "menuitem");
      b.disabled = !it.enabled;
      b.innerHTML = `<span class="wi-ctx-label"></span>${it.hint ? `<span class="wi-ctx-hint"></span>` : ""}${it.children ? `<span class="wi-ctx-arrow" aria-hidden="true">▸</span>` : ""}`;
      b.querySelector(".wi-ctx-label").textContent = it.label;
      if (it.hint) b.querySelector(".wi-ctx-hint").textContent = it.hint;
      if (it.children) b.setAttribute("aria-haspopup", "menu");
      container.append(b);
      if (it.children) {
        const sub = document.createElement("div");
        sub.className = "wi-ctx-sub"; sub.setAttribute("role", "menu"); sub.hidden = true;
        renderItems(it.children, sub, depth + 1);
        container.append(sub);
        b.addEventListener("click", () => {
          const open = sub.hidden;
          container.querySelectorAll(":scope > .wi-ctx-sub").forEach((s) => { s.hidden = true; });
          sub.hidden = !open;
          b.setAttribute("aria-expanded", String(open));
          if (open) sub.querySelector("button:not(:disabled)")?.focus();
        });
      } else {
        b.addEventListener("click", () => { const id = it.id; closeMenu(false); runAction(id); });
      }
    }
  }
  function openMenu(x, y, model) {
    closeMenu(false);
    menuEl = document.createElement("div");
    menuEl.className = "wi-ctx-menu"; menuEl.setAttribute("role", "menu");
    menuEl.setAttribute("aria-label", "Editor context menu");
    renderItems(model, menuEl, 0);
    document.body.append(menuEl);
    const w = menuEl.offsetWidth, h = menuEl.offsetHeight;
    menuEl.style.left = `${Math.max(4, Math.min(x, innerWidth - w - 4))}px`;
    menuEl.style.top = `${Math.max(4, Math.min(y, innerHeight - h - 4))}px`;
    document.addEventListener("pointerdown", onOutside, true);
    menuEl.addEventListener("keydown", onMenuKey);
    menuEl.querySelector("button:not(:disabled)")?.focus();
  }
  function onMenuKey(e) {
    const buttons = [...menuEl.querySelectorAll("button:not(:disabled)")].filter((b) => b.offsetParent !== null);
    const idx = buttons.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); closeMenu(true); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      buttons[(idx + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    } else if (e.key === "ArrowRight") { e.preventDefault(); document.activeElement?.click(); }
    else if (e.key === "ArrowLeft") {
      e.preventDefault();
      const sub = document.activeElement?.closest(".wi-ctx-sub");
      if (sub) { sub.hidden = true; sub.previousElementSibling?.focus(); }
    } else if (/^[a-z]$/i.test(e.key)) {
      const hit = buttons.find((b) => b.textContent.trim().toLowerCase().startsWith(e.key.toLowerCase()));
      hit?.focus();
    }
  }
  function menuContext() {
    const caret = ed.selectionStart;
    const line = core.ctxLineCol(ed.value, caret).line;
    let diagnostics = 0;
    try {
      const findings = globalThis.editorRulesRun?.(ed.value, path, {}) ?? [];
      diagnostics = findings.filter((f) => f.line === line).length;
    } catch { /* rules are advisory */ }
    return {
      lang: core.ctxLang(path), hasSelection: ed.selectionStart !== ed.selectionEnd,
      symbol: core.ctxSymbolAt(ed.value, caret), diagnosticsAtCursor: diagnostics,
    };
  }
  const openAt = (x, y) => openMenu(x, y, core.ctxMenuModel(menuContext()));

  const onContextMenu = (e) => {
    e.preventDefault();
    if (suppressClick) { suppressClick = false; return; }
    const r = ed.getBoundingClientRect();
    openAt(e.clientX || r.left + 24, e.clientY || r.top + 24);
  };
  const onPointerDown = (e) => {
    if (e.pointerType === "mouse") return;
    startX = e.clientX; startY = e.clientY;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => { suppressClick = true; openAt(startX, startY); }, 550);
  };
  const onPointerMove = (e) => {
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 12) clearTimeout(pressTimer);
  };
  const onPointerUp = () => clearTimeout(pressTimer);
  const onKey = (e) => {
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const r = ed.getBoundingClientRect();
      openAt(r.left + 24, r.top + 24);
    } else if (e.key === "F2") { e.preventDefault(); runAction("rename"); }
    else if (e.key === "F12") { e.preventDefault(); runAction("def"); }
  };
  ed.addEventListener("contextmenu", onContextMenu);
  ed.addEventListener("pointerdown", onPointerDown);
  ed.addEventListener("pointermove", onPointerMove);
  ed.addEventListener("pointerup", onPointerUp);
  ed.addEventListener("pointercancel", onPointerUp);
  ed.addEventListener("keydown", onKey);

  // ---- preview + all-or-nothing apply ------------------------------------
  function previewPlan(plan) {
    document.querySelector(".wi-ctx-preview")?.remove();
    const box = document.createElement("div");
    box.className = "wi-ctx-preview"; box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", plan.title);
    const fileHtml = plan.files.map((f) => {
      const diff = f.diff.map((d) =>
        `<div class="wi-ctx-diff ${d.sign === "+" ? "add" : d.sign === "-" ? "del" : ""}">${esc(d.sign + " " + d.text)}</div>`).join("");
      return `<div class="wi-ctx-file"><div class="wi-ctx-file-h">${esc(f.path)}</div><div class="wi-ctx-diffwrap">${diff}</div></div>`;
    }).join("");
    box.innerHTML = `<div class="wi-ctx-prev-h"><b></b><span class="wi-ctx-prec"></span></div>
      <div class="wi-ctx-prev-body">${fileHtml}</div>
      <div class="wi-ctx-prev-acts"><button type="button" class="btn" data-p="cancel">Cancel</button>
      <button type="button" class="btn" data-p="apply">Apply to ${plan.files.length} file(s)</button></div>`;
    box.querySelector(".wi-ctx-prev-h b").textContent = plan.title;
    box.querySelector(".wi-ctx-prec").textContent = plan.precision;
    document.body.append(box);
    const close = () => { box.remove(); document.removeEventListener("keydown", onEsc, true); ed.focus({ preventScroll: true }); };
    const onEsc = (e) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
    document.addEventListener("keydown", onEsc, true);
    box.querySelector('[data-p="cancel"]').addEventListener("click", close);
    box.querySelector('[data-p="apply"]').addEventListener("click", async () => { close(); await applyPlan(plan); });
    box.querySelector('[data-p="apply"]').focus();
  }
  async function applyPlan(plan) {
    const current = new Map(), shas = new Map();
    try {
      for (const f of plan.files) {
        if (f.path === path && ed.isConnected) { current.set(f.path, ed.value); continue; }
        try {
          const r = await wsReadFull(f.path);
          current.set(f.path, r.content ?? ""); shas.set(f.path, r.sha256);
        } catch { current.set(f.path, ""); } // new file (move-to-file target)
      }
      core.ctxVerifyPlan(plan, current); // throws before any write
    } catch (e) { toast(e.message, true); return; }
    const written = [];
    try {
      for (const f of plan.files) {
        if (f.path === path && ed.isConnected) continue;
        const r = await wsExec("fs_write", { path: f.path, content: f.after, ...(shas.get(f.path) ? { expect_sha256: shas.get(f.path) } : {}) });
        written.push({ path: f.path, before: f.before, sha: r.sha256 });
        wsp.cache.set(f.path, { sig: "", sha: r.sha256, content: f.after, binary: false, mime: wsp.cache.get(f.path)?.mime || "" });
      }
      const openChange = plan.files.find((f) => f.path === path);
      if (openChange && ed.isConnected) {
        const caret = Math.min(ed.selectionStart, openChange.after.length);
        ed.setRangeText(openChange.after, 0, ed.value.length, "preserve");
        ed.setSelectionRange(caret, caret);
        ed.dispatchEvent(new Event("input", { bubbles: true }));
      }
      toast(`${plan.title} — applied. Save the open file to persist it.`);
      globalThis.wsRefresh?.(true);
    } catch (e) {
      // Roll back files already written; the open buffer was not touched
      // unless every server write succeeded.
      for (const w of written.reverse()) {
        try { await wsExec("fs_write", { path: w.path, content: w.before, ...(w.sha ? { expect_sha256: w.sha } : {}) }); } catch { /* report below */ }
      }
      toast(`apply failed, rolled back ${written.length} file(s): ${e.message}`, true);
    }
  }
  const planOrToast = (make) => { try { previewPlan(make()); } catch (e) { toast(e.message, true); } };
  const filesWithBuffer = async () => {
    const files = await wspAllText();
    files.set(path, ed.value); // buffer is truth for the open file
    return files;
  };
  const showRows = (title, rows) => globalThis.wiShowResults?.(title, rows.slice(0, 300));
  const locRow = (text, d) => ({ sev: "log", text, loc: { path: d.path, line: d.line, col: d.col || 1 } });

  async function runAction(id) {
    const caret = ed.selectionStart, selS = ed.selectionStart, selE = ed.selectionEnd;
    const sym = core.ctxSymbolAt(ed.value, caret);
    const needSym = () => { if (!sym || sym.keyword) { toast("put the caret on a symbol first"); return false; } return true; };
    try {
      switch (id) {
        case "def": case "peek": case "impl": case "typedef": case "refs": case "callh": case "typeh": {
          if (!needSym()) return;
          const files = await filesWithBuffer();
          if (id === "def" || id === "peek") {
            const defs = core.ctxDefinitions(files, sym.name);
            if (id === "def" && defs.length === 1) { wspGoto({ path: defs[0].path, line: defs[0].line }); return; }
            const rows = [];
            for (const d of defs) {
              rows.push(locRow(`${d.kind} ${sym.name} — ${d.path}:${d.line}`, d));
              if (id === "peek") {
                const lines = (files.get(d.path) || "").split("\n");
                for (let i = d.line; i < Math.min(lines.length, d.line + 10); i++) rows.push({ sev: "log", text: `    ${lines[i].slice(0, 140)}` });
              }
            }
            showRows(`${id === "peek" ? "peek" : "definition"} of “${sym.name}” — ${defs.length} (name-based)`, rows);
          } else if (id === "refs") {
            const refs = core.ctxReferences(files, sym.name, sym.context);
            showRows(`references to “${sym.name}” — ${refs.length} in workspace (name-based, context-filtered)`,
              refs.map((r) => locRow(`${r.path}:${r.line}:${r.col}  ${r.text}`, r)));
          } else if (id === "impl") {
            const impls = core.ctxImplementations(files, sym.name);
            showRows(`implementations of “${sym.name}” — ${impls.length}`, impls.map((d) => locRow(`${d.text} — ${d.path}:${d.line}`, d)));
          } else if (id === "typedef") {
            const typeName = core.ctxTypeOf(ed.value, sym);
            if (!typeName) { toast(`no type annotation found for ${sym.name}`); return; }
            const defs = core.ctxDefinitions(files, typeName);
            showRows(`type ${typeName} — ${defs.length} definition(s)`, defs.map((d) => locRow(`${d.kind} ${typeName} — ${d.path}:${d.line}`, d)));
          } else if (id === "callh") {
            const h = core.ctxCallHierarchy(files, sym.name);
            showRows(`call hierarchy of “${sym.name}” — ${h.callers.length} caller(s), ${h.callees.length} callee(s)`,
              [...h.callers.map((r) => locRow(r.text, r)), ...h.callees.map((r) => locRow(r.text, r))]);
          } else {
            const h = core.ctxTypeHierarchy(files, sym.name);
            showRows(`type hierarchy of “${sym.name}”`,
              [...h.supertypes.map((r) => locRow(r.text, r)), ...h.subtypes.map((d) => locRow(`${d.name} — ${d.path}:${d.line}`, d))]);
          }
          return;
        }
        case "line": {
          const v = window.prompt("Go to line:", String(core.ctxLineCol(ed.value, caret).line));
          const n = parseInt(v, 10);
          if (Number.isFinite(n)) wspGoto({ path, line: n, col: 1 });
          return;
        }
        case "symfile": case "symws": {
          const q = window.prompt(id === "symfile" ? "Symbol in file:" : "Symbol in workspace:", sym?.name || "");
          if (!q) return;
          const files = id === "symfile" ? new Map([[path, ed.value]]) : await filesWithBuffer();
          const rows = [];
          for (const [p, content] of files) {
            for (const d of core.ctxDefinitions(new Map([[p, content]]), q.trim())) rows.push(locRow(`${d.kind} ${q.trim()} — ${d.path}:${d.line}`, d));
            // Also partial-name definitions for discoverability.
            const re = new RegExp(`\\b(function|class|interface|type|enum|const|let|var)\\s+([A-Za-z_$][\\w$]*${q.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\w$]*)`, "g");
            let m; const lines = content.split("\n");
            lines.forEach((line, i) => { re.lastIndex = 0; while ((m = re.exec(line))) if (m[2] !== q.trim()) rows.push(locRow(`${m[1]} ${m[2]} — ${p}:${i + 1}`, { path: p, line: i + 1 })); });
          }
          showRows(`symbols matching “${q.trim()}” — ${rows.length}`, rows);
          return;
        }
        case "rename": {
          if (!needSym()) return;
          const nw = window.prompt(`Rename “${sym.name}” across the workspace (preview first):`, sym.name);
          if (!nw?.trim()) return;
          const files = await filesWithBuffer();
          planOrToast(() => core.ctxPlanRename(files, path, caret, nw.trim()));
          return;
        }
        case "rename-local": globalThis.wiRename?.(); return;
        case "extract-fn": {
          const name = window.prompt("Extract function name:", "extracted");
          if (!name?.trim()) return;
          const files = await filesWithBuffer();
          planOrToast(() => core.ctxPlanExtractFunction(files, path, selS, selE, name.trim()));
          return;
        }
        case "extract-var": globalThis.kitExtractToConst?.(ed); return;
        case "inline": { const files = await filesWithBuffer(); planOrToast(() => core.ctxPlanInlineVariable(files, path, caret)); return; }
        case "organize": { const files = await filesWithBuffer(); planOrToast(() => core.ctxPlanOrganizeImports(files, path)); return; }
        case "signature": {
          if (!needSym()) return;
          const param = window.prompt(`Add parameter to ${sym.name} — name:`, "options");
          if (!param?.trim()) return;
          const dflt = window.prompt(`Default value for ${param.trim()} (also appended at call sites):`, "undefined");
          if (dflt === null) return;
          const files = await filesWithBuffer();
          planOrToast(() => core.ctxPlanChangeSignature(files, path, caret, param.trim(), dflt.trim() || "undefined"));
          return;
        }
        case "move-file": {
          if (!needSym()) return;
          const target = window.prompt(`Move ${sym.name} to file:`, path.replace(/(\.[^.]+)$/, "-part$1"));
          if (!target?.trim() || target.trim() === path) return;
          const files = await filesWithBuffer();
          planOrToast(() => core.ctxPlanMoveToFile(files, path, caret, target.trim().replace(/^\/+/, "")));
          return;
        }
        case "gen-ctor": case "gen-accessors": case "gen-interface": case "implement": case "override": {
          const files = await filesWithBuffer();
          const what = { "gen-ctor": "constructor", "gen-accessors": "accessors", "gen-interface": "interface" }[id];
          planOrToast(() => what ? core.ctxPlanGenerate(files, path, caret, what)
            : core.ctxPlanImplement(files, path, caret, id));
          return;
        }
        case "quickfix": return quickFixMenu(caret, sym);
        case "format-doc": globalThis.kitFormatEditor?.(); return;
        case "format-sel": {
          const text = ed.value.slice(selS, selE);
          const r = globalThis.wspFormatCode?.(text, globalThis.langOf?.(path) || "");
          if (!r || r.error) { toast("format selection: " + (r?.error || "formatter unavailable"), true); return; }
          if (typeof kitReplaceRange === "function") kitReplaceRange(ed, selS, selE, r.code, selS + r.code.length);
          return;
        }
        case "comment": globalThis.kitToggleComment?.(ed, path); return;
        case "duplicate": globalThis.kitDuplicateLines?.(ed); return;
        case "find": if (globalThis.wspKit?.findUI) globalThis.wspKit.findUI(); else globalThis.wiFind?.(); return;
        case "copy-ref": {
          const { line, col } = core.ctxLineCol(ed.value, caret);
          const ref = `${path}:${line}:${col}${sym ? ` ${sym.name}` : ""}`;
          try { await navigator.clipboard.writeText(ref); toast(`copied ${ref}`); }
          catch { toast(ref); }
          return;
        }
        case "reveal": {
          wsp.sel = path; globalThis.wspRenderTree?.(); globalThis.wspInspect?.();
          if (globalThis.wspIsMobile?.()) globalThis.kitTab?.("files", { user: true });
          return;
        }
        default: {
          if (id.startsWith("surround-")) {
            const files = await filesWithBuffer();
            planOrToast(() => core.ctxPlanSurround(files, path, selS, selE, id.slice(9)));
            return;
          }
          if (id.startsWith("ai-")) return aiAction(id, sym);
        }
      }
    } catch (e) { toast(e.message || String(e), true); }
  }
  function quickFixMenu(caret, sym) {
    const items = [];
    const line = core.ctxLineCol(ed.value, caret).line;
    let findings = [];
    try { findings = (globalThis.editorRulesRun?.(ed.value, path, {}) ?? []).filter((f) => f.line === line); } catch { /* advisory */ }
    for (const f of findings) items.push({ id: `fix:${f.rule}`, label: `Fix: ${f.message}`, enabled: true });
    if (core.ctxLang(path) === "js") items.push({ id: "organize", label: "Organize imports (remove unused)", enabled: true });
    if (sym && !sym.keyword) items.push({ id: "add-import", label: `Add import for ${sym.name}…`, enabled: true });
    if (!items.length) { toast("no quick fixes at the caret"); return; }
    const r = ed.getBoundingClientRect();
    openMenu(r.left + 24, r.top + 24, items.map((it) => ({ ...it })));
    // Rewire clicks for fix ids the main dispatcher doesn't know.
    menuEl.querySelectorAll("button").forEach((b, i) => {
      const id = items[i].id;
      if (!id.startsWith("fix:") && id !== "add-import") return;
      b.addEventListener("click", async () => {
        if (id === "add-import") {
          const files = await filesWithBuffer();
          const defs = core.ctxDefinitions(files, sym.name).filter((d) => d.path !== path);
          if (!defs.length) { toast(`no workspace definition of ${sym.name} to import`); return; }
          const rel = core.ctxRelativeImport(path, defs[0].path);
          planOrToast(() => core.ctxPlan(`Add import { ${sym.name} } from "${rel}"`, "First workspace definition found; verify it is the right module.",
            [{ path, before: ed.value, after: `import { ${sym.name} } from "${rel}";\n` + ed.value }]));
          return;
        }
        const rule = id.slice(4);
        let after = ed.value;
        if (rule === "trailing-whitespace") after = after.replace(/[ \t]+$/gm, "");
        else if (rule === "missing-final-newline") after = after.replace(/\n*$/, "\n");
        else if (rule === "todo-marker") { toast("TODO markers need a human decision, not an auto-fix"); return; }
        else { toast(`no automatic fix for ${rule}; use Ask AI → Fix`); return; }
        planOrToast(() => core.ctxPlan(`Fix ${rule}`, "Deterministic whitespace fix.", [{ path, before: ed.value, after }]));
      }, { once: true });
    });
  }
  function aiAction(id, sym) {
    const sel = ed.selectionEnd > ed.selectionStart ? ed.value.slice(ed.selectionStart, ed.selectionEnd).slice(0, 3500) : "";
    const { line, col } = core.ctxLineCol(ed.value, ed.selectionStart);
    const where = `workspace file \`${path}\` (caret line ${line}, column ${col}${sym ? `, symbol \`${sym.name}\`` : ""})`;
    const ctx = sel ? `\n\nSelected code:\n\`\`\`${globalThis.langOf?.(path) || ""}\n${sel}\n\`\`\`` : ` Read it with fs_read first.`;
    const prompts = {
      "ai-explain": `Explain ${sel ? "this selected code" : `the code at the caret`} in ${where}: what it does, edge cases, and anything surprising.${ctx}`,
      "ai-fix": `Find and fix problems at the caret in ${where}. Check diagnostics (ws_check), fix root causes with fs_patch using expect_sha256, and verify.${ctx}`,
      "ai-tests": `Generate focused tests for ${sel ? "this selection" : `the symbol at the caret`} in ${where}, following the repo's existing test patterns. Run them and report results.${ctx}`,
      "ai-doc": `Document ${sel ? "this selection" : `the symbol at the caret`} in ${where} with a concise comment/docstring matching the file's style, applied with fs_patch.${ctx}`,
      "ai-refactor": `Refactor this selection in ${where} for clarity without changing behavior. Preview the diff, apply with fs_patch using expect_sha256, verify with ws_check.${ctx}`,
      "ai-run-tests": `Run the tests relevant to ${where} and report pass/fail with the exact command and output summary. Do not change code unless a test failure is caused by an obvious bug you can prove.`,
    };
    if (typeof stagePrompt === "function") stagePrompt(prompts[id]);
    else toast("agent composer unavailable", true);
  }
  return () => {
    closeMenu(false);
    ed.removeEventListener("contextmenu", onContextMenu);
    ed.removeEventListener("pointerdown", onPointerDown);
    ed.removeEventListener("pointermove", onPointerMove);
    ed.removeEventListener("pointerup", onPointerUp);
    ed.removeEventListener("pointercancel", onPointerUp);
    ed.removeEventListener("keydown", onKey);
    delete ed.dataset.ctxMenu;
  };
}
globalThis.editorCtxAttach = editorCtxAttach;
