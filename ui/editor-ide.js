// Modern IDE layer; pure transforms in editor-ide-core.js.
const ideInstances = new WeakMap();
function editorIdeAttach(ed, path, opts = {}) {
  const wrap = ed.parentElement;
  const core = globalThis.editorIdeCore;
  if (!wrap || !core) return () => {};
  const layer = document.createElement("div"); layer.className = "ide-layer"; layer.setAttribute("aria-hidden", "true");
  const sticky = document.createElement("div"); sticky.className = "ide-sticky"; sticky.hidden = true;
  const popup = document.createElement("div"); popup.className = "ide-popup"; popup.hidden = true; popup.setAttribute("role", "tooltip");
  wrap.append(layer, sticky, popup);
  const stats = document.createElement("span"); stats.className = "ide-stats";
  wrap.after(stats); // moved into status bar below if adorn created one
  const statusBar = wrap.parentElement?.querySelector(".wi-statusbar");
  if (statusBar) statusBar.prepend(stats);

  let extraCursors = [];       // [{s,e}] beyond the native selection
  let column = null;           // {anchor, lineDelta, colA, colB}
  let expandStack = [];
  let bookmarks = [];
  try { bookmarks = JSON.parse(localStorage.getItem(`kono.bookmarks.${path}`) || "[]"); } catch { bookmarks = []; }
  const nav = { stack: [ed.selectionStart], idx: 0 };
  let disposed = false, renderTimer = 0, hoverTimer = 0;

  const savedContent = () => opts.savedContent?.() ?? "";
  const lineHeight = () => parseFloat(getComputedStyle(ed).lineHeight) || 18;
  let cachedCharWidth = 0, cachedFont = "";
  const charWidth = () => {
    const st = getComputedStyle(ed);
    const font = `${st.fontStyle} ${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
    if (font === cachedFont && cachedCharWidth) return cachedCharWidth;
    const c = document.createElement("canvas").getContext("2d");
    c.font = font;
    cachedFont = font;
    return (cachedCharWidth = c.measureText("0").width || 8);
  };
  const gutterWidth = () => parseFloat(getComputedStyle(wrap).getPropertyValue("--wi-gutter-width")) || 40;
  // The fold gutter sits left of the line numbers; every offset derived from
  // --wi-gutter-width must include it or overlays land on the numbers.
  const foldWidth = () => {
    const v = parseFloat(getComputedStyle(wrap).getPropertyValue("--wi-fold-width"));
    return Number.isFinite(v) ? v : 18;
  };
  const offsetToXY = (offset) => {
    const before = ed.value.slice(0, offset);
    const line = before.split("\n").length - 1;
    const col = offset - (before.lastIndexOf("\n") + 1);
    const exact = typeof editorGlyphXY === "function" ? editorGlyphXY(wrap, ed, offset) : null;
    if (exact) return { ...exact, line, col };
    const st = getComputedStyle(ed);
    const tabSize = Math.max(1, parseInt(st.tabSize) || 2);
    let visualCol = 0;
    for (const ch of before.slice(before.lastIndexOf("\n") + 1)) visualCol += ch === "\t" ? tabSize - (visualCol % tabSize) : 1;
    return {
      x: gutterWidth() + foldWidth() + (parseFloat(st.paddingLeft) || 4) + visualCol * charWidth() - ed.scrollLeft,
      y: (parseFloat(st.paddingTop) || 4) + line * lineHeight() - ed.scrollTop,
      line, col,
    };
  };
  const replaceAll = (text, selStart, selEnd) => {
    ed.focus({ preventScroll: true });
    ed.setSelectionRange(0, ed.value.length);
    let ok = false;
    try { ok = document.execCommand("insertText", false, text); } catch { ok = false; }
    if (!ok) { ed.setRangeText(text, 0, ed.value.length, "start"); ed.dispatchEvent(new Event("input", { bubbles: true })); }
    ed.setSelectionRange(Math.min(selStart, text.length), Math.min(selEnd ?? selStart, text.length));
    scheduleRender();
  };
  const applyResult = (r) => { if (r) replaceAll(r.text, r.selStart, r.selEnd); else globalThis.toast?.("nothing to do here"); };
  const allRanges = () => column
    ? core.ideColumnRanges(ed.value, column.anchor, column.lineDelta, column.colA, column.colB)
    : [{ s: ed.selectionStart, e: ed.selectionEnd }, ...extraCursors];
  const clearMulti = () => { extraCursors = []; column = null; scheduleRender(); };

  function render() {
    if (disposed || !ed.isConnected) return;
    const lh = lineHeight();
    let html = "";
    const ranges = column ? allRanges() : extraCursors;
    for (const r of ranges) {
      const a = offsetToXY(r.s), b = offsetToXY(r.e);
      if (r.e > r.s) html += `<div class="ide-sel" style="left:${a.x}px;top:${a.y}px;width:${Math.max(2, b.x - a.x)}px;height:${lh}px"></div>`;
      html += `<div class="ide-caret" style="left:${b.x}px;top:${b.y}px;height:${lh}px"></div>`;
    }
    try {
      // Folds replace regions of the textarea with a placeholder view, so
      // diffing the saved text against ed.value paints phantom change
      // markers over every collapsed region. The diff is meaningful only
      // against the full text (or not at all while folded), so skip it
      // until the folds expand.
      const foldActive = Array.isArray(ed._fold?.hidden) && ed._fold.hidden.length > 0;
      const { marks, deletedAfter } = foldActive ? { marks: [], deletedAfter: [] } : core.ideDiffLines(savedContent(), ed.value);
      const topLine = Math.floor(ed.scrollTop / lh), bottomLine = topLine + Math.ceil(ed.clientHeight / lh) + 1;
      for (const [line, kind] of marks) if (line >= topLine && line <= bottomLine)
        html += `<div class="ide-diff ide-diff-${kind}" style="top:${4 + line * lh - ed.scrollTop}px;height:${lh}px"></div>`;
      for (const line of deletedAfter) if (line >= topLine && line <= bottomLine)
        html += `<div class="ide-diff-del" style="top:${4 + (line + 1) * lh - ed.scrollTop - 4}px"></div>`;
      for (const line of bookmarks) if (line >= topLine && line <= bottomLine)
        html += `<div class="ide-bookmark" style="top:${4 + line * lh - ed.scrollTop + lh / 2 - 3}px"></div>`;
      const starts = [0];
      for (let i = 0; i < ed.value.length; i++) if (ed.value[i] === "\n") starts.push(i + 1);
      let shown = 0;
      for (const h of core.ideInlayHints(ed.value)) {
        // End-of-line only: mid-line hints obscure source (no text shifting).
        const eol = ed.value.indexOf("\n", h.offset);
        const p = offsetToXY(eol < 0 ? ed.value.length : eol);
        if (p.line < topLine || p.line > bottomLine || shown++ > 80 || p.x > wrap.clientWidth - 90) continue;
        html += `<span class="ide-inlay" style="left:${p.x + 12}px;top:${p.y}px;line-height:${lh}px">${h.label.replace(/^:\s*/, "· ")}</span>`;
      }
    } catch { /* overlay is advisory */ }
    layer.innerHTML = html;
    const topLine = Math.floor(ed.scrollTop / lh);
    const stickyMode = typeof preferences !== "undefined" ? preferences.editorStickyScope : "all";
    const stickyMax = stickyMode === "innermost" ? 1 : (typeof preferences !== "undefined" ? preferences.editorStickyScopeMax : 4);
    const scopes = stickyMode !== "off" && ed.scrollTop > lh ? core.ideStickyScopes(ed.value, topLine, stickyMax) : [];
    sticky.hidden = !scopes.length;
    sticky.style.left = `${gutterWidth() + foldWidth()}px`;
    sticky.innerHTML = scopes.map((s) => `<button type="button" class="ide-sticky-line" data-line="${s.line}" title="${s.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")}">${s.text.replace(/</g, "&lt;")}</button>`).join("");
    if (render._wordsFor !== ed.value.length) { render._words = (ed.value.match(/[\p{L}\p{N}_$]+/gu) || []).length; render._wordsFor = ed.value.length; }
    const words = render._words;
    const sel = ed.selectionEnd - ed.selectionStart;
    const multi = extraCursors.length ? ` · ${extraCursors.length + 1} cursors` : column ? ` · column ×${allRanges().length}` : "";
    stats.textContent = `${words} words${sel ? ` · ${sel} selected` : ""}${multi}`;
  }
  const scheduleRender = () => { clearTimeout(renderTimer); renderTimer = setTimeout(render, 60); };
  sticky.addEventListener("click", (e) => {
    const line = Number(e.target.closest("[data-line]")?.dataset.line);
    if (!Number.isFinite(line)) return;
    const starts = [0];
    for (let i = 0; i < ed.value.length; i++) if (ed.value[i] === "\n") starts.push(i + 1);
    ed.focus(); ed.setSelectionRange(starts[line] ?? 0, starts[line] ?? 0);
    ed.scrollTop = Math.max(0, line * lineHeight() - lineHeight());
  });

  const showPopup = (html, x, y) => {
    popup.innerHTML = html; popup.hidden = false;
    popup.style.left = `${Math.max(4, Math.min(x, wrap.clientWidth - Math.min(340, wrap.clientWidth - 8)))}px`;
    popup.style.top = `${Math.max(4, Math.min(y, Math.max(4, wrap.clientHeight - 120)))}px`;
  };
  const hidePopup = () => { popup.hidden = true; };
  const wordAt = (offset) => {
    const v = ed.value; let a = offset, b = offset;
    while (a > 0 && /[\w$]/.test(v[a - 1])) a--;
    while (b < v.length && /[\w$]/.test(v[b])) b++;
    return { word: v.slice(a, b), start: a, end: b };
  };
  const showHover = (offset, x, y) => {
    const { word } = wordAt(offset);
    if (!word) return hidePopup();
    const info = core.ideHoverInfo(ed.value, word);
    if (!info) return hidePopup();
    showPopup(`<strong>${word}</strong>${info.line !== undefined ? ` <span class="ide-dim">line ${info.line + 1} · ${info.count} refs</span>` : ""}<div class="ide-code">${info.text.replace(/</g, "&lt;")}</div>${info.doc ? `<div>${info.doc.replace(/</g, "&lt;")}</div>` : ""}`, x, y);
  };
  const showSignature = () => {
    const sig = core.ideSignatureAt(ed.value, ed.selectionStart);
    if (!sig || !sig.params) return hidePopup();
    const p = offsetToXY(sig.openOffset);
    const params = sig.params.map((param, i) => i === sig.active ? `<strong class="ide-active-param">${param.replace(/</g, "&lt;")}</strong>` : param.replace(/</g, "&lt;")).join(", ");
    showPopup(`<span class="ide-code">${sig.name}(${params})</span>${sig.defLine !== null ? ` <span class="ide-dim">line ${sig.defLine + 1}</span>` : ""}`, p.x, Math.max(4, p.y - lineHeight() - 8));
  };

  const snapshot = (label) => {
    try {
      const key = `kono.history.${path}`;
      const ring = JSON.parse(localStorage.getItem(key) || "[]");
      if (ring[0]?.text === ed.value) return;
      ring.unshift({ at: Date.now(), label, text: ed.value });
      localStorage.setItem(key, JSON.stringify(ring.slice(0, 10)));
    } catch { /* storage full/blocked */ }
  };
  snapshot("open");
  const historyTimer = setInterval(() => snapshot("auto"), 30000);

  const commands = () => globalThis.editorIdeCommands({
    ed, core, applyResult, replaceAll, insertText, addNextOccurrence, selectAllOccurrences,
    extendColumn, expandSelection, gotoMatchingBracket, toggleBookmark, gotoBookmark,
    offsetToXY, lineHeight, showHover, showSignature, showQuickFixes, compareWithSaved,
    snapshot, restoreSnapshot, deleteLine, copyLine, insertLine, zoomFont, clearMulti,
    bookmarks, extraCursors, column, showPopup, path,
  });
  const insertText = (text) => {
    const s = ed.selectionStart;
    replaceAll(ed.value.slice(0, s) + text + ed.value.slice(ed.selectionEnd), s + text.length);
  };
  function addNextOccurrence() {
    const { word, start, end } = wordAt(ed.selectionStart);
    const target = ed.selectionEnd > ed.selectionStart ? ed.value.slice(ed.selectionStart, ed.selectionEnd) : word;
    if (!target) return;
    if (ed.selectionEnd === ed.selectionStart) ed.setSelectionRange(start, end);
    const taken = new Set(allRanges().map((r) => r.s));
    let at = ed.value.indexOf(target, Math.max(ed.selectionEnd, ...extraCursors.map((r) => r.e), 0));
    if (at < 0) at = ed.value.indexOf(target);
    while (at >= 0 && taken.has(at)) at = ed.value.indexOf(target, at + 1);
    if (at < 0) { globalThis.toast?.("no more occurrences"); return; }
    extraCursors.push({ s: at, e: at + target.length });
    scheduleRender();
  }
  function selectAllOccurrences() {
    const { word, start, end } = wordAt(ed.selectionStart);
    const target = ed.selectionEnd > ed.selectionStart ? ed.value.slice(ed.selectionStart, ed.selectionEnd) : word;
    if (!target) return;
    if (ed.selectionEnd === ed.selectionStart) ed.setSelectionRange(start, end);
    extraCursors = [];
    for (let at = ed.value.indexOf(target); at >= 0 && extraCursors.length < 500; at = ed.value.indexOf(target, at + target.length))
      if (at !== ed.selectionStart) extraCursors.push({ s: at, e: at + target.length });
    scheduleRender();
  }
  function addCursorVertical(dir) {
    const p = offsetToXY(ed.selectionStart);
    const lines = ed.value.split("\n");
    const starts = [0];
    for (let i = 0; i < ed.value.length; i++) if (ed.value[i] === "\n") starts.push(i + 1);
    const line = p.line + dir * (extraCursors.length + 1);
    if (line < 0 || line >= lines.length) return;
    const at = starts[line] + Math.min(p.col, lines[line].length);
    extraCursors.push({ s: at, e: at });
    scheduleRender();
  }
  function extendColumn(dir) {
    const p = offsetToXY(ed.selectionStart);
    if (!column) column = { anchor: ed.selectionStart, lineDelta: 0, colA: p.col, colB: offsetToXY(ed.selectionEnd).col };
    column.lineDelta += dir;
    scheduleRender();
  }
  function expandSelection() {
    expandStack.push([ed.selectionStart, ed.selectionEnd]);
    const [a, b] = core.ideExpandSelection(ed.value, ed.selectionStart, ed.selectionEnd);
    ed.setSelectionRange(a, b);
  }
  function gotoMatchingBracket() {
    if (typeof editorBracketMatch !== "function" || typeof editorScanTokens !== "function") return;
    const m = editorBracketMatch(editorScanTokens(ed.value), ed.selectionStart);
    if (!m) { globalThis.toast?.("no matching bracket at caret"); return; }
    const target = ed.selectionStart === m[0] || ed.selectionStart === m[0] + 1 ? m[1] : m[0];
    ed.setSelectionRange(target, target + 1);
  }
  const caretLine = () => ed.value.slice(0, ed.selectionStart).split("\n").length - 1;
  function toggleBookmark() {
    const line = caretLine();
    bookmarks = bookmarks.includes(line) ? bookmarks.filter((l) => l !== line) : [...bookmarks, line].sort((a, b) => a - b);
    try { localStorage.setItem(`kono.bookmarks.${path}`, JSON.stringify(bookmarks)); } catch { /* ignore */ }
    scheduleRender();
  }
  function gotoBookmark(dir) {
    if (!bookmarks.length) return;
    const cur = caretLine();
    const next = dir > 0 ? bookmarks.find((l) => l > cur) ?? bookmarks[0] : [...bookmarks].reverse().find((l) => l < cur) ?? bookmarks[bookmarks.length - 1];
    const starts = [0];
    for (let i = 0; i < ed.value.length; i++) if (ed.value[i] === "\n") starts.push(i + 1);
    ed.focus(); ed.setSelectionRange(starts[next] ?? 0, starts[next] ?? 0);
    ed.scrollTop = Math.max(0, next * lineHeight() - ed.clientHeight / 3);
  }
  function showQuickFixes() {
    const fixes = core.ideQuickFixes(ed.value, ed.selectionStart);
    const p = offsetToXY(ed.selectionStart);
    if (!fixes.length) { showPopup("No quick fixes here", p.x, p.y + lineHeight()); return; }
    showPopup(fixes.map((f, i) => `<button type="button" class="ide-fix" data-fix="${i}">${f.label}</button>`).join(""), p.x, p.y + lineHeight());
    popup.querySelectorAll("[data-fix]").forEach((b) => b.addEventListener("click", () => { hidePopup(); applyResult(fixes[Number(b.dataset.fix)].result); }));
  }
  function compareWithSaved() {
    const saved = savedContent().split("\n"), cur = ed.value.split("\n");
    const { marks, deletedAfter } = core.ideDiffLines(savedContent(), ed.value);
    const rows = [];
    cur.forEach((l, i) => { if (marks.has(i)) rows.push(`${marks.get(i) === "mod" ? "~" : "+"} ${i + 1}: ${l}`); if (deletedAfter.has(i)) rows.push(`- (deleted lines after ${i + 1})`); });
    const p = offsetToXY(ed.selectionStart);
    showPopup(`<strong>Diff vs saved</strong><div class="ide-code ide-diffview">${(rows.join("\n") || "no changes").replace(/</g, "&lt;")}</div>`, 4, Math.max(4, p.y));
    void saved;
  }
  function restoreSnapshot() {
    try {
      const ring = JSON.parse(localStorage.getItem(`kono.history.${path}`) || "[]");
      const snap = ring.find((r) => r.text !== ed.value);
      if (!snap) { globalThis.toast?.("no earlier snapshot"); return; }
      snapshot("pre-restore");
      replaceAll(snap.text, 0);
      globalThis.toast?.(`restored snapshot from ${new Date(snap.at).toLocaleTimeString()}`);
    } catch { globalThis.toast?.("local history unavailable", true); }
  }
  function deleteLine() {
    const v = ed.value, s = ed.selectionStart;
    const ls = v.lastIndexOf("\n", s - 1) + 1;
    let le = v.indexOf("\n", s); le = le < 0 ? v.length : le + 1;
    replaceAll(v.slice(0, ls) + v.slice(le), ls);
  }
  function copyLine(dir) {
    const v = ed.value, s = ed.selectionStart, e = ed.selectionEnd;
    const ls = v.lastIndexOf("\n", s - 1) + 1;
    let le = v.indexOf("\n", e); if (le < 0) le = v.length;
    const block = v.slice(ls, le);
    if (dir > 0) replaceAll(v.slice(0, le) + "\n" + block + v.slice(le), s + block.length + 1, e + block.length + 1);
    else replaceAll(v.slice(0, ls) + block + "\n" + v.slice(ls), s, e);
  }
  function insertLine(dir) {
    const v = ed.value, s = ed.selectionStart;
    const ls = v.lastIndexOf("\n", s - 1) + 1;
    let le = v.indexOf("\n", s); if (le < 0) le = v.length;
    const indent = (/^[ \t]*/.exec(v.slice(ls, le)) || [""])[0];
    if (dir > 0) replaceAll(v.slice(0, le) + "\n" + indent + v.slice(le), le + 1 + indent.length);
    else replaceAll(v.slice(0, ls) + indent + "\n" + v.slice(ls), ls + indent.length);
  }
  function zoomFont(delta) {
    // Shared --editor-font-size var: inline fontSize is defeated by the
    // geometry rule's !important pin (zoom previously did nothing).
    if (delta === 0) {
      try { localStorage.removeItem("kono.editorFontPx"); } catch { /* ignore */ }
      wrap.style.removeProperty("--editor-font-size");
    } else {
      const cur = parseFloat(localStorage.getItem("kono.editorFontPx") || "") || parseFloat(getComputedStyle(ed).fontSize) || 12;
      const next = Math.min(28, Math.max(9, cur + delta));
      try { localStorage.setItem("kono.editorFontPx", String(next)); } catch { /* ignore */ }
      wrap.style.setProperty("--editor-font-size", `${next}px`);
    }
    cachedCharWidth = 0; cachedFont = "";
    ed.dispatchEvent(new Event("scroll"));
    scheduleRender();
  }
  const savedFont = parseFloat(localStorage.getItem("kono.editorFontPx") || "");
  if (savedFont) wrap.style.setProperty("--editor-font-size", `${savedFont}px`);

  const onKeydown = (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    const multiActive = extraCursors.length > 0 || !!column;
    // Multi-cursor / column typing applies the same edit everywhere.
    if (multiActive && !mod && !e.altKey && (e.key.length === 1 || e.key === "Enter" || e.key === "Backspace" || e.key === "Delete" || e.key === "Tab")) {
      e.preventDefault(); e.stopPropagation();
      const mode = e.key === "Backspace" ? "backspace" : e.key === "Delete" ? "delete" : "type";
      const ins = e.key === "Enter" ? "\n" : e.key === "Tab" ? "  " : e.key;
      const r = core.ideMultiEdit(ed.value, allRanges(), ins, mode);
      const primary = r.ranges[0];
      extraCursors = column ? [] : r.ranges.slice(1);
      if (column) { const p = offsetToXY(primary.s); column = { anchor: primary.s, lineDelta: column.lineDelta, colA: p.col, colB: p.col }; }
      replaceAll(r.text, primary.s, primary.e);
      return;
    }
    if (e.key === "Escape" && (multiActive || !popup.hidden)) { e.preventDefault(); clearMulti(); hidePopup(); return; }
    if (mod && !e.shiftKey && !e.altKey && key === "d") { e.preventDefault(); addNextOccurrence(); }
    else if (mod && e.shiftKey && key === "l") { e.preventDefault(); selectAllOccurrences(); }
    else if (mod && e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); addCursorVertical(e.key === "ArrowDown" ? 1 : -1); }
    else if (mod && e.shiftKey && e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); extendColumn(e.key === "ArrowDown" ? 1 : -1); }
    else if (e.shiftKey && e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); copyLine(e.key === "ArrowDown" ? 1 : -1); }
    else if (e.shiftKey && e.altKey && e.key === "ArrowRight") { e.preventDefault(); expandSelection(); }
    else if (e.shiftKey && e.altKey && e.key === "ArrowLeft") { e.preventDefault(); const prev = expandStack.pop(); if (prev) ed.setSelectionRange(prev[0], prev[1]); }
    else if (mod && e.altKey && key === "j") { e.preventDefault(); applyResult(core.ideJoinLines(ed.value, ed.selectionStart, ed.selectionEnd)); }
    else if (mod && e.shiftKey && key === "k") { e.preventDefault(); deleteLine(); }
    else if (mod && e.key === "Enter") { e.preventDefault(); insertLine(e.shiftKey ? -1 : 1); }
    else if (mod && e.shiftKey && e.key === "\\") { e.preventDefault(); gotoMatchingBracket(); }
    else if (mod && e.key === ".") { e.preventDefault(); showQuickFixes(); }
    else if (mod && e.shiftKey && e.key === " ") { e.preventDefault(); showSignature(); }
    else if (e.altKey && key === "b") { e.preventDefault(); toggleBookmark(); }
    else if (e.altKey && e.key === "]") { e.preventDefault(); gotoBookmark(1); }
    else if (e.altKey && e.key === "[") { e.preventDefault(); gotoBookmark(-1); }
    else if (e.altKey && e.key === "=") { e.preventDefault(); applyResult(core.ideIncrementNumber(ed.value, ed.selectionStart, ed.selectionEnd, 1)); }
    else if (e.altKey && e.key === "-") { e.preventDefault(); applyResult(core.ideIncrementNumber(ed.value, ed.selectionStart, ed.selectionEnd, -1)); }
    else if (e.altKey && e.key === "ArrowLeft") { e.preventDefault(); navGo(-1); }
    else if (e.altKey && e.key === "ArrowRight") { e.preventDefault(); navGo(1); }
    else if (mod && (e.key === "=" || e.key === "+")) { e.preventDefault(); zoomFont(1); }
    else if (mod && e.key === "-") { e.preventDefault(); zoomFont(-1); }
    else if (mod && e.key === "0") { e.preventDefault(); zoomFont(0); }
    else if (!mod && !e.altKey && ed.selectionEnd > ed.selectionStart && "([{\"'`".includes(e.key)) {
      e.preventDefault();
      const close = { "(": ")", "[": "]", "{": "}", '"': '"', "'": "'", "`": "`" }[e.key];
      const s = ed.selectionStart, en = ed.selectionEnd;
      replaceAll(ed.value.slice(0, s) + e.key + ed.value.slice(s, en) + close + ed.value.slice(en), s + 1, en + 1);
    }
  };
  function navGo(dir) {
    const next = nav.idx + dir;
    if (next < 0 || next >= nav.stack.length) return;
    nav.idx = next;
    const at = Math.min(nav.stack[next], ed.value.length);
    ed.setSelectionRange(at, at);
    ed.scrollTop = Math.max(0, offsetToXY(at).y + ed.scrollTop - ed.clientHeight / 3);
  }
  const recordNav = () => {
    const at = ed.selectionStart;
    if (Math.abs(at - nav.stack[nav.idx]) > 40) { nav.stack = nav.stack.slice(0, nav.idx + 1); nav.stack.push(at); nav.idx++; }
  };
  const onClick = (e) => {
    if (e.altKey) { setTimeout(() => { extraCursors.push({ s: ed.selectionStart, e: ed.selectionEnd }); scheduleRender(); }, 0); }
    recordNav();
  };
  const onMouseMove = (e) => {
    clearTimeout(hoverTimer);
    if (e.buttons || ed.selectionEnd > ed.selectionStart) return hidePopup();
    hoverTimer = setTimeout(() => {
      const rect = ed.getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      const x = e.clientX - rect.left, y = e.clientY - rect.top;
      // x/y are relative to the textarea, which now starts at the code area
      // (fold gutter + numbers are outside it) — only the padding is subtracted.
      const col = Math.max(0, Math.floor((x + ed.scrollLeft - (parseFloat(getComputedStyle(ed).paddingLeft) || 4)) / charWidth()));
      const line = Math.max(0, Math.floor((y + ed.scrollTop - 4) / lineHeight()));
      const lines = ed.value.split("\n");
      if (line >= lines.length) return hidePopup();
      const starts = [0];
      for (let i = 0; i < ed.value.length; i++) if (ed.value[i] === "\n") starts.push(i + 1);
      // The popup is wrapped-positioned relative to `wrap`, so convert the
      // textarea-relative coordinates into wrap-relative ones.
      showHover(starts[line] + Math.min(col, lines[line].length), x + (rect.left - wrapRect.left) + 12, y + (rect.top - wrapRect.top) + 18);
    }, 450);
  };
  const onInput = () => { scheduleRender(); showSignature(); };
  const onScroll = () => scheduleRender();
  ed.addEventListener("keydown", onKeydown, true);
  ed.addEventListener("click", onClick);
  ed.addEventListener("mousemove", onMouseMove);
  ed.addEventListener("mouseleave", hidePopup);
  ed.addEventListener("input", onInput);
  ed.addEventListener("scroll", onScroll);
  ed.addEventListener("keyup", recordNav);
  const api = { commands, clearMulti, render };
  ideInstances.set(ed, api);
  scheduleRender();
  return () => {
    disposed = true;
    clearInterval(historyTimer); clearTimeout(renderTimer); clearTimeout(hoverTimer);
    ed.removeEventListener("keydown", onKeydown, true);
    ed.removeEventListener("click", onClick);
    ed.removeEventListener("mousemove", onMouseMove);
    ed.removeEventListener("mouseleave", hidePopup);
    ed.removeEventListener("input", onInput);
    ed.removeEventListener("scroll", onScroll);
    ed.removeEventListener("keyup", recordNav);
    layer.remove(); sticky.remove(); popup.remove(); stats.remove();
    ideInstances.delete(ed);
  };
}
globalThis.editorIdeAttach = editorIdeAttach;
globalThis.editorIdeMenuItems = (ed) => ideInstances.get(ed)?.commands() ?? [];
