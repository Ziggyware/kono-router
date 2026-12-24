// Visual Studio 2019+ editor functionality layer:
//  - multi-file document tabs (persisted, close, Ctrl+PageUp/Down cycle)
//  - breadcrumb + symbol navigation bar (VS nav bar) above the editor
//  - minimap / scrollbar overview (click-drag to scroll)
//  - Go to Line (Ctrl+G), Go to Symbol (Ctrl+Shift+O), next error (F8)
//  - Error List / Output tool-window tabs over the console
//  - Options dialog search ("Show settings for:")
// Find/replace, go-to-definition, references and diagnostics already exist
// (workspace-kit-editor-find.js, editor-ctx-nav.js); this layer adds the
// missing VS surfaces around them without touching their internals.
(function vsStudio() {
  if (typeof document === "undefined" || !$("#wsp")) return;
  const on = (el, ev, fn, opt) => el?.addEventListener(ev, fn, opt);

  /* ---------- Options search ---------- */
  const search = $("#settings-search");
  // Arrow-key navigation across the visible category pills (tab stops stay sane).
  const navButtons = () => $$(".settings-nav button[data-settings-target]").filter((b) => !b.hidden);
  on($(".settings-nav"), "keydown", (e) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    if (e.target?.tagName === "INPUT") return;
    const items = navButtons();
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    e.preventDefault();
    let next = 0;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "ArrowRight") next = i < 0 ? 0 : (i + 1) % items.length;
    else next = i < 0 ? items.length - 1 : (i - 1 + items.length) % items.length;
    items[next].focus();
  });
  on(search, "input", () => {
    const q = search.value.trim().toLowerCase();
    for (const b of $$(".settings-nav button[data-settings-target]")) {
      const group = document.getElementById(b.dataset.settingsTarget);
      const hay = (b.textContent + " " + (group?.textContent || "")).toLowerCase();
      b.hidden = Boolean(q) && !hay.includes(q);
    }
    for (const adv of $$(".set-advanced")) {
      if (q && adv.textContent.toLowerCase().includes(q)) adv.open = true;
    }
    for (const cat of $$(".settings-nav .settings-cat")) {
      let n = cat.nextElementSibling, any = false;
      while (n && !n.classList.contains("settings-cat")) {
        if (n.matches("button") && !n.hidden) any = true;
        n = n.nextElementSibling;
      }
      cat.hidden = !any;
    }
  });

  /* ---------- document tabs ---------- */
  let openTabs = [];
  try { openTabs = (store.get("wsp.openTabs", []) || []).filter((p) => typeof p === "string"); } catch { openTabs = []; }
  const saveTabs = () => { try { store.set("wsp.openTabs", openTabs.slice(0, 24)); } catch { /* storage unavailable */ } };
  let tabSig = "";
  function renderTabs() {
    const strip = $("#wsp-tabs");
    if (!strip || typeof wsp === "undefined") return;
    if (wsp.editing && !openTabs.includes(wsp.editing)) { openTabs.push(wsp.editing); saveTabs(); }
    if (typeof wsFiles !== "undefined" && wsFiles.length) {
      const live = new Set(wsFiles.map((f) => f.path));
      const kept = openTabs.filter((p) => live.has(p) || p === wsp.editing);
      if (kept.length !== openTabs.length) { openTabs = kept; saveTabs(); }
    }
    const pv = wsp.tab === "preview" && !(typeof wspIsMobile === "function" && wspIsMobile() && wsp.mtab === "code");
    const sig = [openTabs.join("|"), wsp.editing || "", wsp.dirty ? "d" : "", wsp.stale || "", pv ? "pv" : "ed"].join("§");
    if (sig === tabSig && strip.querySelector("[data-vs-tab],[data-t='preview']")) return;
    tabSig = sig;
    const fileTab = (p) => {
      const name = p.split("/").pop();
      const active = p === wsp.editing && !pv;
      return `<button type="button" role="tab" data-vs-tab="${esc(p)}" aria-selected="${active}" tabindex="${active ? 0 : -1}" title="${esc(p)}">`
        + `${globalThis.wspKit?.fileIcon?.({ dir: false, name, path: p }) ?? ""}<span class="nm">${esc(name)}</span>`
        + `${p === wsp.editing && wsp.dirty ? `<span class="dirty" title="unsaved changes">●</span>` : ""}`
        + `${p === wsp.editing && wsp.stale === p ? `<span class="note">changed on disk</span>` : ""}`
        + `<span class="x" data-vs-close="${esc(p)}" role="button" aria-label="Close ${esc(name)}" title="Close (Ctrl+W)">×</span></button>`;
    };
    strip.innerHTML = openTabs.map(fileTab).join("")
      + `<button type="button" role="tab" id="wsp-tab-preview" data-t="preview" aria-selected="${pv}" aria-controls="wsp-view" tabindex="${pv ? 0 : -1}">preview</button>`;
  }
  function closeTab(path) {
    const i = openTabs.indexOf(path);
    if (i < 0) return;
    const wasActive = wsp.editing === path;
    const finish = () => {
      openTabs = openTabs.filter((p) => p !== path); saveTabs(); tabSig = "";
      if (wasActive) {
        const next = openTabs[Math.min(i, openTabs.length - 1)];
        if (next) wspEdit(next); else wspCloseFile();
      }
      renderTabs();
    };
    if (wasActive && wsp.dirty) wspGuard(finish, "Close without saving");
    else finish();
  }
  on($("#wsp-tabs"), "click", (e) => {
    const close = e.target.closest("[data-vs-close]");
    if (close) { e.stopPropagation(); closeTab(close.dataset.vsClose); return; }
    const tab = e.target.closest("[data-vs-tab]");
    if (!tab) return;
    e.stopPropagation();
    if (tab.dataset.vsTab === wsp.editing) wspTab("edit");
    else wspEdit(tab.dataset.vsTab);
  }, true);
  on($("#wsp-tabs"), "auxclick", (e) => {
    const tab = e.target.closest("[data-vs-tab]");
    if (tab && e.button === 1) { e.preventDefault(); closeTab(tab.dataset.vsTab); }
  });
  new MutationObserver(() => renderTabs()).observe($("#wsp-tabs"), { childList: true });

  /* ---------- symbols ---------- */
  const SYM_RE = [
    [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, "ƒ"],
    [/^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, "C"],
    [/^\s*(?:export\s+)?(?:interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/, "T"],
    [/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/, "ƒ"],
    [/^\s*(?:public|private|protected|static|async|override|\s)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/, "m"],
    [/^\s*def\s+([A-Za-z_][\w]*)/, "ƒ"],
    [/^\s*(?:func|fn)\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/, "ƒ"],
  ];
  function parseSymbols(text) {
    const out = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length && out.length < 400; i++) {
      for (const [re, kind] of SYM_RE) {
        const m = lines[i].match(re);
        if (m && !/^(if|for|while|switch|catch|return|new)$/.test(m[1])) { out.push({ name: m[1], kind, line: i + 1 }); break; }
      }
    }
    return out;
  }
  function jumpToLine(line, col = 1) {
    const ed = $("#wi-ed");
    if (!ed) return;
    const lines = ed.value.split("\n");
    const n = Math.min(Math.max(1, line), lines.length);
    const start = lines.slice(0, n - 1).reduce((a, l) => a + l.length + 1, 0);
    ed.focus();
    ed.setSelectionRange(start + Math.max(0, Math.min(col - 1, lines[n - 1].length)), start + lines[n - 1].length);
    const lh = parseFloat(getComputedStyle(ed).lineHeight) || 18;
    const padTop = parseFloat(getComputedStyle(ed).paddingTop) || 0;
    ed.scrollTop = Math.max(0, padTop + (n - 4) * lh);
    ed.dispatchEvent(new Event("keyup", { bubbles: true }));
  }

  /* ---------- breadcrumb + nav bar + minimap ---------- */
  let symbols = [];
  function injectEditorChrome() {
    const pane = $("#wsp-ed"), ed = $("#wi-ed");
    if (!pane || !ed || !wsp.editing || pane.querySelector(".wsp-navbar")) return;
    const path = wsp.editing;
    const parts = path.split("/");
    const crumbs = parts.map((seg, i) => {
      const last = i === parts.length - 1;
      return `<button type="button" class="vs-crumb${last ? " file" : ""}" data-vs-crumb="${esc(parts.slice(0, i + 1).join("/"))}" title="${esc(parts.slice(0, i + 1).join("/"))}">${esc(seg)}</button>`;
    }).join('<span class="vs-crumb-sep" aria-hidden="true">›</span>');
    const bar = document.createElement("div");
    bar.className = "wsp-navbar";
    bar.innerHTML = `<nav class="vs-crumbs" aria-label="Breadcrumb">${crumbs}</nav>`
      + `<select class="vs-symbols" aria-label="Go to symbol (Ctrl+Shift+O)" title="Go to symbol (Ctrl+Shift+O)"><option value="">(no symbols)</option></select>`;
    pane.querySelector(".wi-acts")?.after(bar);
    const sel = bar.querySelector(".vs-symbols");
    const rebuild = () => {
      symbols = parseSymbols(ed.value);
      sel.innerHTML = symbols.length
        ? symbols.map((s) => `<option value="${s.line}">${s.kind} ${esc(s.name)} · ${s.line}</option>`).join("")
        : `<option value="">(no symbols)</option>`;
      syncCaret();
    };
    const syncCaret = () => {
      const before = ed.value.slice(0, ed.selectionStart);
      const line = before.split("\n").length;
      // Ln/Col is shown below the edit window (.wi-statusbar), not here.
      let cur = null;
      for (const s of symbols) { if (s.line <= line) cur = s; else break; }
      if (cur) sel.value = String(cur.line);
    };
    on(sel, "change", () => { if (sel.value) jumpToLine(Number(sel.value)); });
    on(bar, "click", (e) => {
      const c = e.target.closest("[data-vs-crumb]");
      if (!c) return;
      if (c.dataset.vsCrumb === path) { ed.focus(); return; }
      if (typeof wspSelect === "function") wspSelect(c.dataset.vsCrumb + "/");
      if (typeof wspIsMobile === "function" && wspIsMobile()) globalThis.wspKit?.tab?.("files");
    });
    let inputTimer = 0;
    on(ed, "input", () => { clearTimeout(inputTimer); inputTimer = setTimeout(() => { rebuild(); drawMinimap(); }, 250); });
    on(ed, "keyup", syncCaret);
    on(ed, "click", syncCaret);
    on(ed, "scroll", () => requestAnimationFrame(drawMinimap), { passive: true });
    rebuild();

    // Extra VS commands in the existing editor actions menu.
    const menu = $("#wi-menu", pane);
    if (menu && !menu.querySelector("[data-vs-cmd]")) {
      menu.insertAdjacentHTML("beforeend",
        `<button type="button" role="menuitem" data-vs-cmd="goto" title="Go to line (Ctrl+G)">go to line…</button>`
        + `<button type="button" role="menuitem" data-vs-cmd="symbol" title="Go to symbol (Ctrl+Shift+O)">go to symbol…</button>`
        + `<button type="button" role="menuitem" data-vs-cmd="errors" title="Error List (F8 for next error)">error list</button>`
        + `<button type="button" role="menuitem" data-vs-cmd="output" title="Output window">output</button>`);
    }
    injectMinimap(pane, ed);
  }

  let minimap = null;
  function injectMinimap(pane, ed) {
    const wrap = pane.querySelector(".wi-hl-wrap");
    if (!wrap || wrap.querySelector(".vs-minimap")) return;
    const canvas = document.createElement("canvas");
    canvas.className = "vs-minimap";
    canvas.title = "Minimap — click or drag to scroll";
    canvas.setAttribute("aria-hidden", "true");
    wrap.append(canvas);
    minimap = { canvas, ed, pane };
    const seek = (e) => {
      const r = canvas.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientY - r.top) / Math.max(1, r.height)));
      ed.scrollTop = ratio * Math.max(0, ed.scrollHeight - ed.clientHeight);
      drawMinimap();
    };
    on(canvas, "pointerdown", (e) => {
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      seek(e);
      const move = (ev) => seek(ev);
      const up = () => { canvas.removeEventListener("pointermove", move); canvas.removeEventListener("pointerup", up); };
      canvas.addEventListener("pointermove", move);
      canvas.addEventListener("pointerup", up);
    });
    if (typeof ResizeObserver === "function") new ResizeObserver(() => drawMinimap()).observe(wrap);
    drawMinimap();
  }
  function drawMinimap() {
    if (!minimap || !minimap.canvas.isConnected) return;
    const { canvas, ed, pane } = minimap;
    if (document.documentElement.dataset.editorMinimap === "off") return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cs = getComputedStyle(pane);
    const fg = cs.getPropertyValue("--editor-fg").trim() || "#d4d4d4";
    const kw = cs.getPropertyValue("--editor-key").trim() || fg;
    const cm = cs.getPropertyValue("--editor-comment").trim() || fg;
    const st = cs.getPropertyValue("--editor-str").trim() || fg;
    ctx.clearRect(0, 0, w, h);
    const lines = ed.value.split("\n");
    const lh = Math.max(1, h / Math.max(lines.length, 1));
    const barH = Math.min(3, Math.max(1, lh - 0.5));
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i];
      const trimmed = t.trimStart();
      if (!trimmed) continue;
      const indent = t.length - trimmed.length;
      const x = 3 + Math.min(indent, 24) * 1.1;
      const len = Math.min(w - x - 3, Math.max(4, trimmed.length * 0.85));
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = /^(\/\/|#|\/\*|\*)/.test(trimmed) ? cm
        : /\b(function|class|return|if|for|const|let|var|import|export)\b/.test(trimmed) ? kw
        : /["'`]/.test(trimmed) ? st : fg;
      ctx.fillRect(x, i * lh, len, barH);
    }
    // Viewport rectangle (VS scrollbar overview thumb).
    const total = Math.max(1, ed.scrollHeight);
    const top = (ed.scrollTop / total) * h;
    const vh = Math.max(14, (ed.clientHeight / total) * h);
    ctx.globalAlpha = 1;
    ctx.fillStyle = "rgba(127,127,127,.22)";
    ctx.fillRect(0, top, w, vh);
    ctx.strokeStyle = "rgba(127,127,127,.55)";
    ctx.strokeRect(0.5, top + 0.5, w - 1, vh - 1);
  }
  new MutationObserver(() => { injectEditorChrome(); renderTabs(); })
    .observe($("#wsp-ed"), { childList: true });
  new MutationObserver(() => drawMinimap())
    .observe(document.documentElement, { attributes: true, attributeFilter: ["data-editor-theme", "data-editor-minimap"] });

  /* ---------- Go to Line ---------- */
  function vsGoto() {
    const pane = $("#wsp-ed"), ed = $("#wi-ed");
    if (!pane || !ed) return;
    pane.querySelector(".vs-goto")?.remove();
    const total = ed.value.split("\n").length;
    const box = document.createElement("div");
    box.className = "vs-goto";
    box.innerHTML = `<label>Go to line <span class="dim">(1–${total})</span></label>`
      + `<input type="number" min="1" max="${total}" step="1" aria-label="Line number"><span class="dim">Enter · Esc</span>`;
    pane.append(box);
    const inp = box.querySelector("input");
    inp.focus(); inp.select();
    on(inp, "keydown", (e) => {
      if (e.key === "Enter") { const n = Number(inp.value); box.remove(); if (n >= 1) jumpToLine(n); }
      else if (e.key === "Escape") { box.remove(); ed.focus(); }
      e.stopPropagation();
    });
    on(inp, "blur", () => setTimeout(() => box.remove(), 120));
  }

  /* ---------- Error List / Output ---------- */
  let toolMode = "output";
  function errorRows() {
    const errs = typeof wspErrorItems === "function" ? wspErrorItems() : [];
    const warns = typeof wspWarningItems === "function" ? wspWarningItems() : [];
    return [
      ...errs.map((e) => ({ ...e, sev: "error" })),
      ...warns.map((e) => ({ ...e, sev: "warning" })),
    ];
  }
  function renderErrorList() {
    const list = $("#wsp-errlist");
    if (!list) return;
    const rows = errorRows();
    const tab = $("#wsp-tool-errors");
    if (tab) tab.textContent = `Error List${rows.length ? ` (${rows.length})` : ""}`;
    list.innerHTML = rows.length
      ? `<div class="vs-err-head"><span></span><span>Description</span><span>File</span><span>Line</span><span>Source</span></div>`
        + rows.map((r) => `<button type="button" class="vs-err-row ${r.sev}" data-vs-err="${esc(r.path || "")}" data-vs-line="${r.line || 0}" data-vs-col="${r.col || 0}" title="${esc(r.message || "")}">`
          + `<span class="vs-err-ico" aria-hidden="true">${r.sev === "error" ? "⛔" : "⚠"}</span>`
          + `<span class="vs-err-msg">${esc(r.message || "")}${r.count > 1 ? ` ×${r.count}` : ""}</span>`
          + `<span class="vs-err-file">${esc((r.path || "").split("/").pop())}</span>`
          + `<span>${r.line || ""}</span><span class="dim">${esc(r.source || "")}</span></button>`).join("")
      : `<div class="vs-err-empty">No errors or warnings. Build output is in the Output tab.</div>`;
  }
  function setToolMode(mode) {
    toolMode = mode;
    const list = $("#wsp-errlist"), body = $("#wsp-con-b"), repl = $("#wsp-repl");
    if (!list) return;
    $("#wsp-tool-errors")?.setAttribute("aria-selected", String(mode === "errors"));
    $("#wsp-tool-output")?.setAttribute("aria-selected", String(mode === "output"));
    if (mode === "errors") {
      if (typeof wspConOpen === "function") wspConOpen(true);
      body.hidden = true;
      if (repl) repl.hidden = true;
      list.hidden = false;
      renderErrorList();
    } else {
      list.hidden = true;
      if (repl) repl.hidden = false;
      if (typeof wspConOpen === "function") wspConOpen(true);
    }
  }
  (function injectToolTabs() {
    const con = $("#wsp-con"), body = $("#wsp-con-b");
    if (!con || !body || $("#wsp-tool-tabs")) return;
    const tabs = document.createElement("div");
    tabs.className = "wsp-tool-tabs";
    tabs.id = "wsp-tool-tabs";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Tool windows");
    tabs.innerHTML = `<button type="button" role="tab" id="wsp-tool-errors" aria-selected="false">Error List</button>`
      + `<button type="button" role="tab" id="wsp-tool-output" aria-selected="true">Output</button>`;
    const list = document.createElement("div");
    list.id = "wsp-errlist";
    list.hidden = true;
    body.before(tabs, list);
    on(tabs, "click", (e) => {
      if (e.target.closest("#wsp-tool-errors")) setToolMode("errors");
      else if (e.target.closest("#wsp-tool-output")) setToolMode("output");
    });
    on(list, "click", (e) => {
      const row = e.target.closest("[data-vs-err]");
      if (!row || !row.dataset.vsErr) return;
      wspEdit(row.dataset.vsErr, false, { line: Number(row.dataset.vsLine) || 1, col: Number(row.dataset.vsCol) || 1 });
    });
    const badge = $("#wsp-con-n");
    if (badge) new MutationObserver(() => { if (toolMode === "errors") renderErrorList(); else renderErrorList(); })
      .observe(badge, { childList: true, characterData: true, subtree: true });
    renderErrorList();
  })();

  /* ---------- commands + keys ---------- */
  on(document, "click", (e) => {
    const cmd = e.target.closest("[data-vs-cmd]")?.dataset.vsCmd;
    if (!cmd) return;
    $("#wi-menu")?.setAttribute("hidden", "");
    if (cmd === "goto") vsGoto();
    else if (cmd === "symbol") $(".vs-symbols")?.focus();
    else if (cmd === "errors") setToolMode("errors");
    else if (cmd === "output") setToolMode("output");
  });
  let errIdx = -1;
  on(document, "keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const inEditor = document.activeElement?.id === "wi-ed";
    if (mod && e.key.toLowerCase() === "g" && !e.shiftKey && (inEditor || wsp.open)) {
      e.preventDefault(); vsGoto();
    } else if (mod && e.shiftKey && e.key.toLowerCase() === "o" && (inEditor || wsp.open)) {
      e.preventDefault(); $(".vs-symbols")?.focus();
    } else if (e.key === "F8" && wsp.open) {
      e.preventDefault();
      const rows = errorRows().filter((r) => r.path);
      if (!rows.length) { setToolMode("errors"); return; }
      errIdx = (errIdx + 1) % rows.length;
      const r = rows[errIdx];
      wspEdit(r.path, false, { line: r.line || 1, col: r.col || 1 });
    } else if (mod && (e.key === "PageDown" || e.key === "PageUp") && wsp.open && openTabs.length > 1) {
      e.preventDefault();
      const i = Math.max(0, openTabs.indexOf(wsp.editing));
      const next = openTabs[(i + (e.key === "PageDown" ? 1 : -1) + openTabs.length) % openTabs.length];
      if (next && next !== wsp.editing) wspEdit(next);
    }
  });

  renderTabs();
  injectEditorChrome();
})();
