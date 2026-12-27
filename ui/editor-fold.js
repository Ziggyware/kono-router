// Brace folding for the textarea editor: collapse/expand { } blocks.
// The textarea shows a folded view (placeholder line per fold); the full
// text is always reconstructable and is what buffer/save see — folded
// text can never be saved. Editing a placeholder expands that fold.
function editorFoldRegions(text) {
  const src = String(text ?? "");
  const regions = [], stack = [];
  let line = 1, state = null; // null | "'" | '"' | "`" | "//" | "/*"
  for (let i = 0; i < src.length; i++) {
    const c = src[i], n = src[i + 1] ?? "";
    if (c === "\n") { line++; if (state === "//") state = null; continue; }
    if (state === "//") continue;
    if (state === "/*") { if (c === "*" && n === "/") { state = null; i++; } continue; }
    if (state) { if (c === "\\") i++; else if (c === state) state = null; continue; }
    if (c === "/" && n === "/") { state = "//"; i++; continue; }
    if (c === "/" && n === "*") { state = "/*"; i++; continue; }
    if (c === "'" || c === '"' || c === "`") { state = c; continue; }
    if (c === "{") stack.push(line);
    else if (c === "}") {
      const start = stack.pop();
      if (start && line > start) regions.push({ start, end: line });
    }
  }
  return regions.sort((a, b) => a.start - b.start || b.end - a.end);
}
const foldPlaceholder = (n) => `⋯ ${n} folded lines ⋯`;
function editorFoldView(text, folds) {
  // folds: Map startLine -> endLine (1-based, inclusive). Nested folds
  // inside a collapsed region are hidden with it.
  const lines = String(text ?? "").split("\n");
  const out = [], hidden = [];
  for (let i = 1; i <= lines.length; i++) {
    const end = folds.get(i);
    out.push(lines[i - 1]);
    if (end && end > i) {
      hidden.push({ start: i, end, body: lines.slice(i, end) });
      out.push(foldPlaceholder(end - i));
      i = end;
    }
  }
  return { view: out.join("\n"), hidden };
}
function editorFoldExpand(view, hidden) {
  const lines = String(view ?? "").split("\n");
  const out = [];
  let h = 0;
  for (const line of lines) {
    if (h < hidden.length && line.trim() === foldPlaceholder(hidden[h].end - hidden[h].start)) {
      out.push(...hidden[h].body);
      h++;
    } else out.push(line);
  }
  return { text: out.join("\n"), intact: h === hidden.length };
}
globalThis.EditorFold = { regions: editorFoldRegions, view: editorFoldView, expand: editorFoldExpand };

function editorFoldAttach(ed, path) {
  const wrap = ed.parentElement;
  if (!wrap || ed._foldAttached) return () => {};
  ed._foldAttached = true;
  const state = { folds: new Map(), hidden: [], full: ed.value };
  ed._fold = state;
  const gutter = document.createElement("div");
  gutter.className = "wi-fold-gutter";
  gutter.setAttribute("aria-hidden", "false");
  wrap.appendChild(gutter);
  const fullText = () => {
    if (!state.hidden.length) return ed.value;
    const r = editorFoldExpand(ed.value, state.hidden);
    return r.intact ? r.text : state.full;
  };
  ed._foldFull = fullText;
  function render(keepCaretLine) {
    const full = fullText();
    state.full = full;
    const { view, hidden } = editorFoldView(full, state.folds);
    state.hidden = hidden;
    const sel = ed.selectionStart;
    ed.value = view;
    ed.setSelectionRange(Math.min(sel, view.length), Math.min(sel, view.length));
    paintGutter();
    ed.dispatchEvent(new Event("input", { bubbles: true }));
    if (keepCaretLine) ed.focus({ preventScroll: true });
  }
  function paintGutter() {
    const cs = getComputedStyle(ed);
    let lh = parseFloat(cs.lineHeight);
    const fontSize = parseFloat(cs.fontSize) || 12;
    if (!Number.isFinite(lh) || lh <= 0) lh = fontSize * 1.55;
    // A unitless line-height (e.g. "1.55") computes to a small number, not px.
    else if (lh < fontSize) lh = lh * fontSize;
    const padTop = (parseFloat(cs.paddingTop) || 0) + (ed.clientTop || 0);
    const regions = editorFoldRegions(state.full || ed.value);
    // Map full-text start lines to view lines.
    const viewLine = (fullLine) => {
      let v = fullLine;
      for (const h of state.hidden) if (fullLine > h.start) v -= (h.end - h.start - 1);
      return v;
    };
    // Prefer the mirrored line rows for placement: each .wi-line-row sits at
    // its true visual offset (wrapped lines included), so the button lands on
    // the region's first line even in soft-wrap mode. The line-height math is
    // the fallback when the mirror has not been painted yet.
    const mirror = wrap.querySelector(".wi-line-mirror");
    // The mirror holds the folded VIEW, one row per view line; rows are
    // numbered 1..viewLines (see editorLineNumbers), so full-text lines must
    // be mapped before a lookup — comparing against the full line count made
    // rowsLive fail exactly when a fold was collapsed.
    const viewTotal = (ed.value ?? "").split("\n").length;
    const rowsLive = !!mirror && mirror.children.length === viewTotal;
    const rowTop = (fullLine) => {
      const vl = viewLine(fullLine);
      if (rowsLive) {
        const row = mirror.querySelector(`.wi-line-row[data-line="${vl}"]`);
        if (row) return row.offsetTop;
      }
      return padTop + (vl - 1) * lh;
    };
    gutter.innerHTML = "";
    for (const r of regions) {
      if (state.hidden.some((h) => r.start > h.start && r.start <= h.end)) continue;
      const folded = state.folds.has(r.start);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "wi-fold-btn";
      b.textContent = folded ? "▸" : "▾";
      b.title = folded ? `Expand lines ${r.start}–${r.end}` : `Collapse lines ${r.start}–${r.end}`;
      b.setAttribute("aria-label", b.title);
      b.setAttribute("aria-expanded", folded ? "false" : "true");
      b.style.top = `${rowTop(r.start) - ed.scrollTop}px`;
      // One row tall: the CLI blanket `button{min-height:32px}` rules made the
      // chevron a full-size box spilling into neighbouring rows.
      b.style.setProperty("height", `${lh}px`, "important");
      b.style.setProperty("min-height", "0px", "important");
      b.style.setProperty("min-width", "0px", "important");
      b.addEventListener("mousedown", (e) => { e.preventDefault(); toggle(r.start, r.end); });
      gutter.appendChild(b);
    }
  }
  function toggle(start, end) {
    if (state.folds.has(start)) state.folds.delete(start);
    else state.folds.set(start, end);
    render(true);
  }
  function toggleAtCaret() {
    const full = fullText();
    // View line -> full line: each hidden block above the caret occupies
    // one placeholder line in the view but (end-start-1) extra full lines.
    let caret = ed.value.slice(0, ed.selectionStart).split("\n").length;
    for (const h of [...state.hidden].sort((a, b) => a.start - b.start)) {
      const placeholderView = h.start + 1 - state.hidden.filter((x) => x.end < h.start).reduce((n, x) => n + (x.end - x.start - 1), 0);
      if (caret > placeholderView) caret += h.end - h.start - 1;
    }
    const regions = editorFoldRegions(full)
      .filter((r) => r.start <= caret && caret <= r.end)
      .sort((a, b) => (a.end - a.start) - (b.end - b.start));
    const r = regions[0];
    if (r) toggle(r.start, r.end);
  }
  const onKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "[" || e.key === "{")) { e.preventDefault(); toggleAtCaret(); }
    else if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "]" || e.key === "}")) { e.preventDefault(); state.folds.clear(); render(true); }
  };
  const onScroll = () => paintGutter();
  const onInput = () => {
    if (!state.hidden.length) { state.full = ed.value; paintGutter(); queueMicrotask(paintGutter); return; }
    const r = editorFoldExpand(ed.value, state.hidden);
    if (!r.intact) { // placeholder edited: expand all, keep the edit
      state.folds.clear();
      state.hidden = [];
      state.full = r.text;
      ed.value = r.text;
    } else state.full = r.text;
    paintGutter();
    // The line-number mirror rebuilds after this listener runs; repaint once
    // more so button positions follow the fresh rows (wrap mode).
    queueMicrotask(paintGutter);
  };
  ed._foldRender = render;
  ed.addEventListener("keydown", onKey);
  ed.addEventListener("scroll", onScroll);
  ed.addEventListener("input", onInput);
  paintGutter();
  return () => {
    ed.removeEventListener("keydown", onKey);
    ed.removeEventListener("scroll", onScroll);
    ed.removeEventListener("input", onInput);
    gutter.remove();
    ed._foldAttached = false;
  };
}
globalThis.editorFoldAttach = editorFoldAttach;
globalThis.editorFoldFull = (ed) => ed?._foldFull ? ed._foldFull() : ed?.value ?? "";
globalThis.editorFoldAll = (ed, collapse) => {
  if (!ed?._fold) return;
  const st = ed._fold;
  st.folds.clear();
  if (collapse) for (const r of editorFoldRegions(st.full || ed.value)) if (![...st.folds].some(([s, e]) => r.start > s && r.start <= e)) st.folds.set(r.start, r.end);
  ed._foldRender?.(true);
};
