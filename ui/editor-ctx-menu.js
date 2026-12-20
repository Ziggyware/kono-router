// Editor context menu (right-click / long-press / Shift+F10): renders the
// pure model from editor-ctx-core.js, dispatches actions, owns the
// multi-file preview/apply dialog (hash-verified, rollback on failure).
function editorCtxAttach(ed, path) {
  if (!ed || ed.dataset.ctxMenu) return () => {};
  ed.dataset.ctxMenu = "1";
  const core = globalThis.ctxCore;
  let menuEl = null, pressTimer = null, suppressTimer = null, suppressClick = false, startX = 0, startY = 0;
  // Android long-press: the native word-selection handles + callout
  // race the 550ms menu timer. A still hold arms suppression at 250ms
  // (before the native ~500ms gesture, after quick taps/double-taps
  // are already over): .wi-ctx-pressing kills user-select/callout,
  // selectstart is swallowed, and a pre-existing selection the native
  // gesture overwrote is restored when the menu opens. Moving >12px
  // (scroll/drag-select) or lifting the finger ends suppression, so
  // normal selection is untouched. On-device handles remain a
  // residual: jsdom cannot prove Android Chrome honours this.
  let holdTimer = null, pressSel = null;
  const endPress = () => { clearTimeout(holdTimer); holdTimer = null; ed.classList.remove("wi-ctx-pressing"); };
  const onSelectStart = (e) => { if (ed.classList.contains("wi-ctx-pressing")) e.preventDefault(); };

  const closeMenu = (refocus = true) => {
    if (!menuEl) return;
    menuEl.remove(); menuEl = null;
    document.removeEventListener("pointerdown", onOutside, true);
    if (refocus) ed.focus({ preventScroll: true });
  };
  const onOutside = (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(false); };

  function openMenu(x, y, model) {
    clearTimeout(pressTimer); // native contextmenu: long-press timer must not re-open
    clearTimeout(holdTimer); // suppression class, if already on, ends on pointerup
    closeMenu(false);
    menuEl = document.createElement("div");
    menuEl.className = "wi-ctx-menu"; menuEl.setAttribute("role", "menu");
    menuEl.setAttribute("aria-label", "Editor context menu");
    globalThis.ctxMenuDom.render(model, menuEl, (id) => { closeMenu(false); runAction(id); });
    document.body.append(menuEl);
    const w = menuEl.offsetWidth, h = menuEl.offsetHeight;
    menuEl.style.left = `${Math.max(4, Math.min(x, innerWidth - w - 4))}px`;
    menuEl.style.top = `${Math.max(4, Math.min(y, innerHeight - h - 4))}px`;
    document.addEventListener("pointerdown", onOutside, true);
    menuEl.addEventListener("keydown", (e) => globalThis.ctxMenuDom.key(e, menuEl, closeMenu));
    menuEl.querySelector("button:not(:disabled)")?.focus();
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
      lang: core.ctxLangAt(path, ed.value, caret), hasSelection: ed.selectionStart !== ed.selectionEnd,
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
    pressSel = [ed.selectionStart, ed.selectionEnd];
    clearTimeout(pressTimer);
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => ed.classList.add("wi-ctx-pressing"), 250);
    pressTimer = setTimeout(() => {
      // Restore a real prior selection the native gesture replaced;
      // a caret-only snapshot keeps whatever word native selected.
      if (pressSel && pressSel[0] !== pressSel[1] &&
          (ed.selectionStart !== pressSel[0] || ed.selectionEnd !== pressSel[1])) {
        try { ed.setSelectionRange(pressSel[0], pressSel[1]); } catch { /* detached */ }
      }
      // Swallow Android's post-long-press contextmenu, but only briefly:
      // a stale flag must not eat the next real right-click.
      suppressClick = true;
      clearTimeout(suppressTimer);
      suppressTimer = setTimeout(() => { suppressClick = false; }, 700);
      openAt(startX, startY);
    }, 550);
  };
  const onPointerMove = (e) => {
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 12) { clearTimeout(pressTimer); endPress(); }
  };
  const onPointerUp = () => { clearTimeout(pressTimer); endPress(); };
  const onKey = (e) => {
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const r = ed.getBoundingClientRect();
      openAt(r.left + 24, r.top + 24);
    } else if (e.key === "F2") { e.preventDefault(); runAction("rename"); }
    else if (e.key === "F12") { e.preventDefault(); runAction("def"); }
  };
  ed.addEventListener("contextmenu", onContextMenu);
  ed.addEventListener("selectstart", onSelectStart);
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
      try {
        await wsExecMany(written.reverse().map((w) => ({ name: "fs_write", args: { path: w.path, content: w.before, ...(w.sha ? { expect_sha256: w.sha } : {}) } })), { settled: true });
      } catch { /* report below */ }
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
            const kind = id.slice(9);
            // The wrapper always gets real code: ask for the condition,
            // iterable or function name up front instead of writing
            // placeholder identifiers ("condition", "items") into the file.
            const ask = { if: ["Condition for the if:", "value != null"], while: ["Loop condition for the while:", "i < 10"], for: ["Iterable for the loop:", "items"], function: ["Function name:", "wrapped"] }[kind];
            let expr = "";
            if (ask) {
              expr = window.prompt(ask[0], ask[1]) ?? "";
              if (!expr.trim()) return;
            }
            const files = await filesWithBuffer();
            planOrToast(() => core.ctxPlanSurround(files, path, selS, selE, kind, expr.trim()));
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
    const sel = ed.selectionEnd > ed.selectionStart ? ed.value.slice(ed.selectionStart, ed.selectionEnd) : "";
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
    clearTimeout(pressTimer); clearTimeout(suppressTimer); endPress();
    closeMenu(false);
    ed.removeEventListener("contextmenu", onContextMenu);
    ed.removeEventListener("selectstart", onSelectStart);
    ed.removeEventListener("pointerdown", onPointerDown);
    ed.removeEventListener("pointermove", onPointerMove);
    ed.removeEventListener("pointerup", onPointerUp);
    ed.removeEventListener("pointercancel", onPointerUp);
    ed.removeEventListener("keydown", onKey);
    delete ed.dataset.ctxMenu;
  };
}
globalThis.editorCtxAttach = editorCtxAttach;
