// Exact caret position from the highlight layer's own glyph rects:
// char-count math drifts on tabs (tab stops), wide glyphs and wrapped
// lines. Falls back to tab-expanded char math when the highlight DOM
// is unavailable or its text no longer matches the buffer.
function editorGlyphXY(wrap, ed, offset) {
  const code = wrap.querySelector?.(".wi-hl code");
  if (!code || !code.textContent.startsWith(ed.value)) return null;
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  let node, base = 0, prev = null;
  while ((node = walker.nextNode())) {
    const len = node.textContent.length;
    if (offset <= base + len) {
      const at = Math.min(offset - base, len);
      const range = document.createRange();
      range.setStart(node, at); range.setEnd(node, at);
      let r = range.getClientRects()[0];
      if (!r && at > 0) { // EOF/newline: use previous glyph's right edge
        range.setStart(node, at - 1); range.setEnd(node, at);
        const p = range.getClientRects()[0];
        if (p) r = { left: p.right, top: p.top };
      }
      if (!r && prev) r = prev;
      if (!r) return null;
      const wr = wrap.getBoundingClientRect();
      return { x: r.left - wr.left, y: r.top - wr.top };
    }
    if (len) {
      const range = document.createRange();
      range.setStart(node, len - 1); range.setEnd(node, len);
      const p = range.getClientRects()[0];
      if (p) prev = { left: p.right, top: p.top };
    }
    base += len;
  }
  if (!prev) return null;
  const wr = wrap.getBoundingClientRect();
  return { x: prev.left - wr.left, y: prev.top - wr.top };
}
// The transparent mirror wraps exactly like the editor, so each logical line's
// number stays beside its first visual row even when a long line wraps.

// VS-style pending-change markers: buffer vs last saved content.
// Added lines green, deleted lines red (marker on the following line),
// modified lines green/red split. Line diff via LCS, prefix/suffix
// trimmed first; huge files fall back to the trimmed span only.
function editorPendingChanges(saved, current) {
  const marks = new Map(); // 0-based current line -> "add" | "mod" | "del"
  if (saved == null || saved === current) return marks;
  const a = saved.split("\n"), b = current.split("\n");
  let pre = 0; while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0; while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const aMid = a.slice(pre, a.length - suf), bMid = b.slice(pre, b.length - suf);
  if (!aMid.length) { bMid.forEach((_, i) => marks.set(pre + i, "add")); return marks; }
  if (!bMid.length) { marks.set(Math.min(pre, b.length - 1), "del"); return marks; }
  if (aMid.length * bMid.length > 400000) { // complex file: span-level marks
    bMid.forEach((_, i) => marks.set(pre + i, i < aMid.length ? "mod" : "add"));
    if (aMid.length > bMid.length) marks.set(Math.min(pre + bMid.length, b.length - 1), "del");
    return marks;
  }
  const dp = Array.from({ length: aMid.length + 1 }, () => new Uint32Array(bMid.length + 1));
  for (let i = aMid.length - 1; i >= 0; i--) for (let j = bMid.length - 1; j >= 0; j--)
    dp[i][j] = aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  let i = 0, j = 0, pendingDel = 0;
  while (i < aMid.length && j < bMid.length) {
    if (aMid[i] === bMid[j]) { if (pendingDel) { marks.set(pre + j, "del"); pendingDel = 0; } i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { pendingDel++; i++; }
    else { marks.set(pre + j, pendingDel ? "mod" : "add"); if (pendingDel) pendingDel--; j++; }
  }
  while (j < bMid.length) { marks.set(pre + j, pendingDel ? "mod" : "add"); if (pendingDel) pendingDel--; j++; }
  if (pendingDel || i < aMid.length) marks.set(Math.min(pre + j, b.length - 1), marks.get(Math.min(pre + j, b.length - 1)) || "del");
  return marks;
}
globalThis.editorPendingChanges = editorPendingChanges;
function editorLineNumbers(ed, wrap) {
  const mirror = wrap.querySelector('.wi-line-mirror');
  let source = null, lastSaved = undefined, digits = 1, gutter = (typeof wsp !== 'undefined' && wsp._gutterMax) || 0, rowEls = null, hlBasePad = undefined, hlBasePadBottom = undefined;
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
    const savedText = typeof wsp !== "undefined" ? wsp.cache?.get(wsp.editing)?.content : null;
    if (savedText !== lastSaved || source === ed.value) {
      lastSaved = savedText;
      const full = globalThis.editorFoldFull ? editorFoldFull(ed) : ed.value;
      const marks = editorPendingChanges(savedText, full);
      rowEls?.forEach((row, index) => {
        const m = marks.get(index);
        if (m) row.dataset.change = m; else delete row.dataset.change;
      });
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
    if (width > gutter) { gutter = width; if (typeof wsp !== 'undefined') wsp._gutterMax = width; } wrap.style.setProperty('--wi-gutter-width', `${gutter}px`); // monotonic across rebuilds too: editor updates never shift text
    mirror.style.width = `${ed.clientWidth}px`;
    mirror.style.transform = `translateY(${-ed.scrollTop}px)`;
    // The textarea's classic scrollbar narrows its client width, but the
    // highlight <pre> (overflow hidden/scroll) may not reserve the same
    // width, so wrapped lines broke at different columns. Widen the <pre>'s
    // right padding by the difference so both layers wrap identically.
    const hl = wrap.querySelector?.('.wi-hl');
    if (hl && hl !== mirror) {
      // scrollbar-gutter:stable normally makes the client boxes equal
      // (sb = 0); this is the fallback for engines without it. Inline
      // !important because the geometry rule pins padding with !important.
      const sb = Math.max(0, (ed.offsetWidth || 0) - (ed.clientWidth || 0)) - Math.max(0, (hl.offsetWidth || 0) - (hl.clientWidth || 0));
      if (sb > 0) {
        if (hlBasePad === undefined) hlBasePad = typeof getComputedStyle === 'function' ? parseFloat(getComputedStyle(hl).paddingRight) : NaN;
        if (Number.isFinite(hlBasePad)) hl.style.setProperty('padding-right', `${hlBasePad + sb}px`, 'important');
      } else if (hlBasePad !== undefined) hl.style.removeProperty('padding-right');
      const sbY = Math.max(0, (ed.offsetHeight || 0) - (ed.clientHeight || 0)) - Math.max(0, (hl.offsetHeight || 0) - (hl.clientHeight || 0));
      if (sbY > 0) {
        if (hlBasePadBottom === undefined) hlBasePadBottom = typeof getComputedStyle === 'function' ? parseFloat(getComputedStyle(hl).paddingBottom) : NaN;
        if (Number.isFinite(hlBasePadBottom)) hl.style.setProperty('padding-bottom', `${hlBasePadBottom + sbY}px`, 'important');
      } else if (hlBasePadBottom !== undefined) hl.style.removeProperty('padding-bottom');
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
function editorAdornAttach(ed, path) {
  const wrap = ed.parentElement, pane = $("#wsp-ed"), acts = pane?.querySelector(".wi-acts");
  const pre = $("#wi-hl"), code = pre?.querySelector("code");
  const layer = document.createElement("div");
  layer.className = "wi-adorn";
  layer.setAttribute("aria-hidden", "true");
  const caretLine = document.createElement("div"); caretLine.className = "wi-caret-line";
  const moving = document.createElement("div"); moving.className = "wi-adorn-moving";
  const guides = document.createElement("div"); guides.className = "wi-indent-guides";
  const boxesEl = document.createElement("div"); boxesEl.className = "wi-adorn-boxes";
  moving.append(guides, boxesEl);
  layer.append(caretLine, moving);
  wrap.append(layer);
  const status = document.createElement("button");
  status.type = "button"; status.className = "wi-status"; status.title = "Editor status — click for rule findings";
  status.setAttribute("aria-live", "off");
  // Ln/Col lives in a status bar BELOW the edit window (user Dec 14),
  // not in the toolbar above it.
  const statusBar = document.createElement("div");
  statusBar.className = "wi-statusbar";
  statusBar.append(status);
  wrap.after(statusBar);

  let config = {};
  let configPath = null;
  let source = null, tokens = [], starts = [0], nodeList = [], findings = [], scannedSource = null;
  let findingsSource = null, findingsConfig = null, overrideSet = false;
  let debounce = null, disposed = false;
  const fonts = typeof document !== "undefined" ? document.fonts : null;

  const pref = (key, fallback) => (typeof preferences !== "undefined" ? preferences[key] : undefined) ?? fallback;
  const enabled = () => pref("editorAdornments", true) !== false;
  const rulesEnabled = () => pref("editorRules", true) !== false;

  const rebuildNodes = () => {
    nodeList = [];
    if (!code) return;
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) nodeList.push(node);
  };
  const rangeRects = (start, end) => {
    const preRect = pre.getBoundingClientRect();
    const rects = [];
    let base = 0;
    for (const node of nodeList) {
      const len = node.textContent.length;
      const a = Math.max(start, base), b = Math.min(end, base + len);
      if (a < b) {
        const range = document.createRange();
        range.setStart(node, a - base);
        range.setEnd(node, b - base);
        for (const r of (range.getClientRects?.() ?? [])) { // absent in some embedded/jsdom ranges
          rects.push({
            x: r.left - preRect.left + ed.scrollLeft,
            y: r.top - preRect.top + ed.scrollTop,
            w: Math.max(1, r.width), h: r.height,
          });
        }
      }
      base += len;
      if (base >= end) break;
    }
    // Zero-width span (e.g. missing final newline at EOF): still render a
    // caret-width box at the position so the finding is visible.
    if (!rects.length && start >= end) {
      let b2 = 0;
      for (const node of nodeList) {
        const len = node.textContent.length;
        if (start >= b2 && start <= b2 + len) {
          const range = document.createRange();
          range.setStart(node, Math.min(start - b2, len));
          range.setEnd(node, Math.min(start - b2, len));
          for (const r of range.getClientRects()) {
            rects.push({ x: r.left - preRect.left + ed.scrollLeft, y: r.top - preRect.top + ed.scrollTop, w: Math.max(2, r.width), h: r.height });
          }
          break;
        }
        b2 += len;
      }
    }
    return rects;
  };
  const placeBoxes = (items) => {
    const desired = [];
    for (const item of items) for (const r of rangeRects(item.start, item.end)) desired.push({ ...r, cls: item.cls });
    while (boxesEl.children.length < desired.length) {
      const box = document.createElement("div");
      boxesEl.append(box);
    }
    [...boxesEl.children].forEach((box, i) => {
      const d = desired[i];
      if (!d) { box.style.display = "none"; return; }
      box.style.display = "";
      box.className = `wi-adorn-box ${d.cls}`;
      box.style.left = `${d.x}px`; box.style.top = `${d.y}px`;
      box.style.width = `${d.w}px`; box.style.height = `${d.h}px`;
    });
  };
  let charCanvasCtx = null, charCanvasTried = false;
  const charWidth = (style) => {
    if (!charCanvasTried) { charCanvasTried = true; try { charCanvasCtx = document.createElement("canvas").getContext("2d"); } catch { charCanvasCtx = null; } }
    if (!charCanvasCtx) return (parseFloat(style.fontSize) || 12) * 0.6;
    charCanvasCtx.font = `${style.fontStyle || "normal"} ${style.fontWeight || "400"} ${style.fontSize} ${style.fontFamily}`;
    return charCanvasCtx.measureText("0").width || 1;
  };
  const updateCaretLine = () => {
    const { index } = editorLineCol(starts, ed.selectionStart);
    const rows = wrap.querySelectorAll(".wi-line-row");
    rows.forEach((row, i) => row.classList.toggle("active", i === index));
    if (!enabled()) { caretLine.style.display = "none"; return; }
    // Position from the caret glyph's own rect in the highlight layer.
    // Mirror-row offsets drift from the glyphs after wrapped lines
    // (the mirror wraps at a slightly different width), which put this
    // band on the wrong visual row in wrap mode.
    const r = rangeRects(ed.selectionStart, ed.selectionStart + 1)[0]
      || rangeRects(Math.max(0, ed.selectionStart - 1), ed.selectionStart)[0];
    if (r) {
      const lh = parseFloat(getComputedStyle(ed).lineHeight) || r.h;
      caretLine.style.display = "";
      caretLine.style.top = `${r.y - ed.scrollTop - Math.max(0, (lh - r.h) / 2)}px`;
      caretLine.style.height = `${lh}px`;
      return;
    }
    const row = rows[index];
    if (!row) { caretLine.style.display = "none"; return; }
    caretLine.style.display = "";
    caretLine.style.top = `${row.offsetTop - ed.scrollTop}px`;
    caretLine.style.height = `${row.offsetHeight}px`;
  };
  const updateMoving = () => {
    moving.style.transform = `translate(${-ed.scrollLeft}px, ${-ed.scrollTop}px)`;
    const w = Math.max(ed.scrollWidth, ed.clientWidth), h = Math.max(ed.scrollHeight, ed.clientHeight);
    guides.style.width = `${w}px`;
    guides.style.height = `${h}px`;
  };
  let guidesKey = null;
  // Indent guides are per-line segments inside leading whitespace only.
  // (The previous full-width repeating gradient tiled lines across the
  // whole editor, drawing vertical strokes through all the code.)
  // Positions come from glyph rects, so they stay aligned under any
  // font/tab-size/wrap; rebuilt only when source, scroll or metrics change.
  const placeGuides = (tabSize, style) => {
    const key = [ed.value, ed.scrollTop, ed.scrollLeft, ed.clientWidth, ed.clientHeight, tabSize, style.fontSize, style.fontFamily].join("\u0001");
    if (key === guidesKey) return;
    guidesKey = key;
    const desired = [];
    const src = ed.value;
    const wrapped = wrap.classList.contains("wrap");
    const rowH = wrap.querySelector(".wi-line-row")?.offsetHeight || parseFloat(style.lineHeight) || 19;
    let first = 0, last = starts.length;
    if (!wrapped && rowH > 0) {
      first = Math.max(0, Math.floor(ed.scrollTop / rowH) - 2);
      last = Math.min(starts.length, Math.ceil((ed.scrollTop + ed.clientHeight) / rowH) + 3);
    }
    for (let li = first; li < last && desired.length < 600; li++) {
      const base = starts[li];
      const lineEnd = li + 1 < starts.length ? starts[li + 1] - 1 : src.length;
      const lineText = src.slice(base, lineEnd);
      const indent = /^[ \t]*/.exec(lineText)[0];
      if (!indent || !lineText.slice(indent.length).trim()) continue;
      let col = 0;
      const stops = [];
      for (let ci = 0; ci < indent.length; ci++) {
        const prevCol = col;
        col += indent[ci] === "\t" ? tabSize - (col % tabSize) : 1;
        for (let level = Math.ceil((prevCol + 1) / tabSize) * tabSize; level <= col; level += tabSize) stops.push(ci);
      }
      for (const ci of stops) {
        const r = rangeRects(base + ci, base + ci + 1)[0];
        if (r) desired.push({ x: r.x + r.w - 1, y: r.y, h: r.h });
      }
    }
    while (guides.children.length < desired.length) {
      const g = document.createElement("div");
      g.className = "wi-guide";
      guides.append(g);
    }
    [...guides.children].forEach((g, i) => {
      const d = desired[i];
      if (!d) { g.style.display = "none"; return; }
      g.style.display = "";
      g.style.left = `${d.x}px`; g.style.top = `${d.y}px`; g.style.height = `${d.h}px`;
    });
  };
  const redecorate = () => {
    if (disposed || !ed.isConnected) return;
    const on = enabled();
    layer.hidden = !on;
    status.hidden = !on;
    statusBar.hidden = !on;
    if (!on) return;
    if (scannedSource !== ed.value) {
      scannedSource = ed.value;
      starts = editorLineStarts(ed.value);
      tokens = editorScanTokens(ed.value);
    }
    const caret = ed.selectionStart;
    const { line, col } = editorLineCol(starts, caret);

    const items = [];
    // No bracket-pair markers (user Dec 15); rainbow pair colors live
    // in the highlight layer (applyRainbow), not as overlay boxes.
    // Highlight every occurrence of the text under the cursor: the
    // selection when there is one, else the word at the caret.
    const selText = ed.value.slice(ed.selectionStart, ed.selectionEnd);
    if (selText && !selText.includes("\n")) {
      for (let at = ed.value.indexOf(selText); at >= 0 && items.length < 500; at = ed.value.indexOf(selText, at + selText.length))
        items.push({ start: at, end: at + selText.length, cls: "is-occurrence" });
    } else if (!selText) {
      for (const o of editorFindOccurrences(ed.value, tokens, caret, 500))
        items.push({ start: o.start, end: o.end, cls: "is-occurrence" });
    }
    if (rulesEnabled() && typeof globalThis.editorRulesRun === "function") {
      if (findingsSource !== ed.value || findingsConfig !== config) {
        findings = globalThis.editorRulesRun(ed.value, path, config);
        findingsSource = ed.value; findingsConfig = config;
      }
    } else findings = [];
    for (const f of findings) items.push({ start: f.start, end: f.end, cls: `is-diag-${f.severity}` });
    placeBoxes(items);

    const style = getComputedStyle(ed);
    const cw = charWidth(style);
    const tabSize = Math.max(1, parseInt(style.tabSize) || 2);
    guides.style.display = "none"; // vertical | markers removed (user Dec 15)
    const evaluated = editorEvaluateAt(ed.value, tokens, caret);
    const selLen = ed.selectionEnd - ed.selectionStart;
    status.textContent = `Ln ${line}, Col ${col} · ${starts.length} lines${selLen ? ` · ${selLen} selected` : ""}${evaluated ? ` · ${evaluated}` : ""}${findings.length ? ` · ⚠ ${findings.length}` : ""}`;
    updateCaretLine();
    updateMoving();
  };
  // Wrap each bracket glyph in a depth-colored span. Text content is
  // preserved byte-for-byte, so adorn range offsets stay exact.
  const applyRainbow = () => {
    if (!code || typeof editorRainbowBrackets !== "function") return;
    if (!code.textContent.startsWith(ed.value)) return; // highlighter rewrote text; offsets unsafe
    const marks = editorRainbowBrackets(ed.value);
    if (!marks.length || marks.length > 20000) return;
    const byStart = new Map(marks.map((m) => [m.start, m.depth]));
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let node, base = 0;
    while ((node = walker.nextNode())) { nodes.push([node, base]); base += node.textContent.length; }
    for (const [textNode, start] of nodes) {
      const text = textNode.textContent;
      let hits = null;
      for (let i = 0; i < text.length; i++) if (byStart.has(start + i)) (hits ??= []).push(i);
      if (!hits) continue;
      const frag = document.createDocumentFragment();
      let at = 0;
      for (const i of hits) {
        if (i > at) frag.append(document.createTextNode(text.slice(at, i)));
        const span = document.createElement("span");
        const depth = byStart.get(start + i);
        span.className = depth < 0 ? "rb rb-unmatched" : `rb rb-${depth % 6}`;
        span.textContent = text[i];
        frag.append(span);
        at = i + 1;
      }
      if (at < text.length) frag.append(document.createTextNode(text.slice(at)));
      textNode.replaceWith(frag);
    }
  };
  // Transform-sync, never pre.scroll*: the highlight <pre> is overflow
  // hidden and its code translates exactly like the line mirror, so the
  // two layers cannot desync or blank lower paint tiles.
  const syncHl = () => { if (code) code.style.transform = `translate(${-ed.scrollLeft}px, ${-ed.scrollTop}px)`; };
  const highlight = () => {
    if (disposed || !ed.isConnected) return;
    // Self-heal: if the highlight layer was blanked/clobbered by any
    // other repaint while the source cache says "unchanged", the
    // transparent textarea would show nothing at all. Verify the
    // visible copy actually carries the text before skipping.
    if (source === ed.value && code && code.textContent.startsWith(ed.value)) { syncHl(); return; }
    source = ed.value;
    const _lang = langOf(path); pre.dataset.lang = _lang;
    try {
      code.innerHTML = highlightCode(ed.value, _lang) + " ";
    } catch {
      // A highlighter failure must never blank the editor (textarea text
      // is transparent; this layer is the only visible copy): fall back
      // to escaped plain text in the editor foreground color.
      code.textContent = ed.value + " ";
    }
    try { applyRainbow(); } catch { /* rainbow is decoration only */ }
    rebuildNodes();
    syncHl();
    requestAnimationFrame(() => { if (!disposed && ed.isConnected) syncHl(); });
    clearTimeout(debounce);
    debounce = setTimeout(redecorate, 120);
  };
  const onScroll = () => {
    syncHl();
    updateMoving(); updateCaretLine();
    // Guides are culled to the viewport; rebuild (debounced) for the new range.
    clearTimeout(debounce);
    debounce = setTimeout(redecorate, 120);
  };
  const onCaret = () => redecorate();
  // Resize/show/font-load: re-sync the highlight transform too — a
  // pane hidden then shown reads scrollTop 0 while hidden, leaving the
  // code layer translated away from the textarea (text "disappears"
  // until the next scroll). highlight() self-heals a blanked layer.
  const onResize = () => { highlight(); syncHl(); redecorate(); };
  const prefObserver = typeof MutationObserver === "function" && document.documentElement
    ? new MutationObserver(() => { findingsConfig = null; redecorate(); })
    : null;
  prefObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-editor-adorn", "data-editor-guides", "data-editor-rules"] });
  ed.addEventListener("scroll", onScroll);
  ed.addEventListener("input", highlight);
  for (const ev of ["click", "keyup", "select"]) ed.addEventListener(ev, onCaret);
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
  ro?.observe(ed);
  fonts?.addEventListener?.("loadingdone", onResize);
  status.addEventListener("click", () => {
    if (!findings.length) { globalThis.toast?.("no rule findings"); return; }
    const rows = findings.slice(0, 300).map((f) => {
      const { line, col } = editorLineCol(starts, f.start);
      return { sev: f.severity === "error" ? "error" : "warning", text: `[${f.rule}] line ${line}:${col} — ${f.message}`, loc: { path, line, col } };
    });
    if (typeof globalThis.wiShowResults === "function") globalThis.wiShowResults(`editor rules — ${findings.length} finding(s)`, rows);
    else globalThis.toast?.(`${findings.length} editor rule finding(s) — see status readout`, true);
  });

  // EditorConfig (bounded, silent): feeds rules + indent-unit override.
  (async () => {
    try {
      if (typeof wsFiles === "undefined" || typeof wspFetch !== "function" || typeof parseEditorConfig !== "function") return;
      const ec = wsFiles.find((f) => /(?:^|\/)\.editorconfig$/.test(f.path));
      if (!ec) return;
      if (!wsp.cache.get(ec.path)?.content) await wspFetch([ec]);
      if (disposed) return;
      const content = wsp.cache.get(ec.path)?.content;
      if (!content || !ed.isConnected) return;
      config = parseEditorConfig(content, path);
      configPath = path;
      globalThis.editorConfigForPath = { path, config };
      findingsConfig = null; // force rules re-run with the loaded config
      const indent = config.indentSize || config.tabWidth;
      if (indent) { globalThis.editorIndentUnitOverride = Math.min(8, Math.max(1, indent | 0)); overrideSet = true; }
      highlight(); redecorate();
    } catch { /* EditorConfig is advisory */ }
  })();

  const onHljsReady = () => { source = null; highlight(); };
  document.addEventListener("kono-hljs-ready", onHljsReady);
  highlight();
  redecorate();
  return {
    sync: highlight,
    detach: () => {
      disposed = true;
      clearTimeout(debounce);
      ed.removeEventListener("scroll", onScroll);
      ed.removeEventListener("input", highlight);
      for (const ev of ["click", "keyup", "select"]) ed.removeEventListener(ev, onCaret);
      ro?.disconnect();
      fonts?.removeEventListener?.("loadingdone", onResize);
      prefObserver?.disconnect();
      document.removeEventListener("kono-hljs-ready", onHljsReady);
      if (overrideSet) { delete globalThis.editorIndentUnitOverride; overrideSet = false; }
      if (globalThis.editorConfigForPath?.path === path) delete globalThis.editorConfigForPath;
      layer.remove(); status.remove();
    },
  };
}
