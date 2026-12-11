// Editor adornments: caret line, bracket matching, context-aware word
// occurrences, indent guides, ruler, evaluated values and a status readout.
// Everything is overlay-only (absolutely positioned boxes synced to the
// textarea scroll); no rule changes font, padding or text geometry, so the
// caret stays exactly on the glyphs. Pure scanners are DOM-free for tests.
function editorScanTokens(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  const wordRe = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
  while (i < n) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") { const e = src.indexOf("\n", i); i = e < 0 ? n : e; continue; }
    if (ch === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch, start = i;
      i++;
      let depth = 0;
      while (i < n) {
        const c = src[i];
        if (c === "\\") { i += 2; continue; }
        if (quote === "`" && c === "$" && src[i + 1] === "{") { depth++; i += 2; continue; }
        if (depth > 0) {
          if (c === "{") depth++;
          else if (c === "}") depth--;
          else if (c === '"' || c === "'" || c === "`") {
            const q2 = c; i++;
            while (i < n && src[i] !== q2) { if (src[i] === "\\") i++; i++; }
          }
          i++; continue;
        }
        if (c === quote) { i++; break; }
        if (c === "\n" && quote !== "`") break;
        i++;
      }
      tokens.push({ start, end: i, kind: "string", quote, text: src.slice(start, i) });
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "{" || ch === "}") {
      tokens.push({ start: i, end: i + 1, kind: "bracket", text: ch });
      i++; continue;
    }
    wordRe.lastIndex = i;
    const wm = wordRe.exec(src);
    if (wm) { tokens.push({ start: i, end: i + wm[0].length, kind: "word", text: wm[0] }); i += wm[0].length; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB._eE+-]/.test(src[j])) {
        // Stop at +/- not part of an exponent.
        if ((src[j] === "+" || src[j] === "-") && !/[eE]$/.test(src.slice(i, j))) break;
        j++;
      }
      tokens.push({ start: i, end: j, kind: "number", text: src.slice(i, j) });
      i = j; continue;
    }
    i++;
  }
  return tokens;
}
function editorPrevSig(src, pos) {
  let i = pos - 1;
  while (i >= 0 && (src[i] === " " || src[i] === "\t")) i--;
  return i >= 0 ? src[i] : "";
}
function editorNextSig(src, pos) {
  let i = pos;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
  return i < src.length ? src[i] : "";
}
function editorWordContext(src, tok) {
  if (editorPrevSig(src, tok.start) === ".") return "property";
  const next = editorNextSig(src, tok.end);
  const prev = editorPrevSig(src, tok.start);
  if (next === ":" && (prev === "{" || prev === ",")) return "key";
  return "plain";
}
function editorWordAt(src, tokens, caret) {
  return tokens.find((t) => t.kind === "word" && t.start <= caret && caret <= t.end) || null;
}
function editorFindOccurrences(src, tokens, caret, cap = 200) {
  const target = editorWordAt(src, tokens, caret);
  if (!target) return [];
  const ctx = editorWordContext(src, target);
  const out = [];
  for (const t of tokens) {
    if (t.kind !== "word" || t.text !== target.text) continue;
    const c = editorWordContext(src, t);
    const match = ctx === "property" ? c === "property" : ctx === "key" ? (c === "key" || c === "plain") : c === "plain";
    if (match) { out.push({ start: t.start, end: t.end }); if (out.length >= cap) break; }
  }
  return out;
}
function editorBracketMatch(src, tokens, caret) {
  const brackets = tokens.filter((t) => t.kind === "bracket");
  const pairOf = { "(": ")", "[": "]", "{": "}", ")": "(", "]": "[", "}": "{" };
  const opens = { "(": 1, "[": 1, "{": 1 };
  let idx = brackets.findIndex((t) => t.start === caret);
  if (idx < 0) idx = brackets.findIndex((t) => t.end === caret);
  if (idx < 0) return null;
  const first = brackets[idx];
  if (opens[first.text]) {
    const close = pairOf[first.text];
    let depth = 0;
    for (let i = idx; i < brackets.length; i++) {
      const t = brackets[i].text;
      if (t === first.text) depth++;
      else if (t === close && --depth === 0) return [first.start, brackets[i].start];
    }
  } else {
    const open = pairOf[first.text];
    let depth = 0;
    for (let i = idx; i >= 0; i--) {
      const t = brackets[i].text;
      if (t === first.text) depth++;
      else if (t === open && --depth === 0) return [brackets[i].start, first.start];
    }
  }
  return null;
}
function editorStringAt(src, tokens, caret) {
  return tokens.find((t) => t.kind === "string" && t.quote !== "`" && t.start < caret && caret < t.end) || null;
}
function editorFormatNumber(v) {
  if (!Number.isFinite(v)) return String(v);
  return String(Number.isInteger(v) ? v : Number(v.toPrecision(12)));
}
function editorEvalNumeric(expr, consts) {
  let i = 0;
  const skip = () => { while (i < expr.length && /\s/.test(expr[i])) i++; };
  function parseExpr() {
    let v = parseTerm();
    if (v === null) return null;
    for (;;) {
      skip();
      if (expr[i] !== "+" && expr[i] !== "-") return v;
      const op = expr[i++], rhs = parseTerm();
      if (rhs === null) return null;
      v = op === "+" ? v + rhs : v - rhs;
    }
  }
  function parseTerm() {
    let v = parseFactor();
    if (v === null) return null;
    for (;;) {
      skip();
      const two = expr.slice(i, i + 2);
      if (two === "**") { i += 2; const rhs = parseFactor(); if (rhs === null) return null; v = v ** rhs; continue; }
      if (expr[i] !== "*" && expr[i] !== "/" && expr[i] !== "%") return v;
      const op = expr[i++], rhs = parseFactor();
      if (rhs === null) return null;
      v = op === "*" ? v * rhs : op === "/" ? v / rhs : v % rhs;
    }
  }
  function parseFactor() {
    skip();
    if (expr[i] === "(") {
      i++;
      const v = parseExpr();
      skip();
      if (expr[i] !== ")") return null;
      i++;
      return v;
    }
    if (expr[i] === "-" || expr[i] === "+") { const s = expr[i++] === "-" ? -1 : 1; const v = parseFactor(); return v === null ? null : s * v; }
    const num = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(expr.slice(i));
    if (num) { i += num[0].length; return Number(num[0]); }
    const id = /^[\p{L}_$][\p{L}\p{N}_$]*/u.exec(expr.slice(i));
    if (id) {
      i += id[0].length;
      const val = consts?.get(id[0]);
      return typeof val === "number" ? val : null;
    }
    return null;
  }
  const value = parseExpr();
  skip();
  return value !== null && i >= expr.length ? value : null;
}
function editorConstValues(src) {
  const consts = new Map();
  const re = /(?:^|[\n;{}])\s*(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*([^;\n]+)/gu;
  let m;
  while ((m = re.exec(src))) {
    const v = editorEvalNumeric(m[2].trim(), consts);
    if (v !== null) consts.set(m[1], v);
  }
  return consts;
}
function editorEvaluateAt(src, tokens, caret) {
  const tok = tokens.find((t) => t.start <= caret && caret <= t.end);
  if (tok?.kind === "string") {
    const inner = tok.end - tok.start >= 2 ? tok.text.slice(1, -1) : "";
    return `string · ${inner.length} chars`;
  }
  if (tok && (tok.text === "[" || tok.text === "{")) {
    const match = editorBracketMatch(src, tokens, tok.start);
    if (match) {
      // Count top-level commas: commas inside tokens (strings) don't count;
      // bracket tokens inside change depth as we walk gaps between tokens.
      let depth = 0, commas = 0, any = false, cursor = match[0] + 1;
      const inside = tokens.filter((t) => t.start > match[0] && t.end <= match[1]);
      for (const t of inside) {
        const gap = src.slice(cursor, t.start);
        if (depth === 0) commas += (gap.match(/,/g) || []).length;
        any = true;
        if (t.kind === "bracket" && (t.text === "(" || t.text === "[" || t.text === "{")) depth++;
        else if (t.kind === "bracket" && (t.text === ")" || t.text === "]" || t.text === "}")) depth--;
        cursor = t.end;
      }
      if (depth === 0) commas += (src.slice(cursor, match[1]).match(/,/g) || []).length;
      const count = any ? commas + 1 : 0;
      const label = tok.text === "[" ? "array" : "object";
      return `${label} · ${count} item${count === 1 ? "" : "s"}`;
    }
  }
  if (!tok) return null;
  // Expand over the caret's line to the maximal numeric-expression segment:
  // identifiers, digits, dots and arithmetic operators/parens only. Stops at
  // `=`, `;`, brackets and other punctuation, so statements stay separate.
  const lineStart = src.lastIndexOf("\n", tok.start - 1) + 1;
  let lineEnd = src.indexOf("\n", tok.start);
  if (lineEnd < 0) lineEnd = src.length;
  const segChar = (c) => /[\p{L}\p{N}_$.+\-*/%()]/u.test(c) || c === " " || c === "\t";
  let a = tok.start, b = tok.end;
  while (a > lineStart && segChar(src[a - 1])) a--;
  while (b < lineEnd && segChar(src[b])) b++;
  let expr = src.slice(a, b).trim();
  if (!expr) return null;
  for (let k = 0; k < 2; k++) {
    const stripped = expr.replace(/^(?:const|let|var|return)\s+/, "");
    if (stripped === expr) break;
    expr = stripped;
  }
  const consts = editorConstValues(src.slice(0, lineEnd));
  if (/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(expr)) {
    const v = consts.get(expr);
    return typeof v === "number" ? `${expr} = ${editorFormatNumber(v)}` : null;
  }
  if (!/\d/.test(expr)) return null;
  const v = editorEvalNumeric(expr, consts);
  return v === null ? null : `${expr} = ${editorFormatNumber(v)}`;
}
function editorLineStarts(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  return starts;
}
function editorLineCol(starts, offset) {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
  return { line: lo + 1, col: offset - starts[lo] + 1, index: lo };
}

// Exposed for features that used to need the semantic worker.
globalThis.editorWordOccurrences = (src, caret) => editorFindOccurrences(src, editorScanTokens(src), caret);
globalThis.editorStringAt = (src, caret) => editorStringAt(src, editorScanTokens(src), caret);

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
function editorAdornAttach(ed, path) {
  const wrap = ed.parentElement, pane = $("#wsp-ed"), acts = pane?.querySelector(".wi-acts");
  const pre = $("#wi-hl"), code = pre?.querySelector("code");
  const layer = document.createElement("div");
  layer.className = "wi-adorn";
  layer.setAttribute("aria-hidden", "true");
  const caretLine = document.createElement("div"); caretLine.className = "wi-caret-line";
  const moving = document.createElement("div"); moving.className = "wi-adorn-moving";
  const guides = document.createElement("div"); guides.className = "wi-indent-guides";
  const ruler = document.createElement("div"); ruler.className = "wi-ruler";
  const boxesEl = document.createElement("div"); boxesEl.className = "wi-adorn-boxes";
  moving.append(guides, ruler, boxesEl);
  layer.append(caretLine, moving);
  wrap.append(layer);
  const status = document.createElement("button");
  status.type = "button"; status.className = "wi-status"; status.title = "Editor status — click for rule findings";
  status.setAttribute("aria-live", "off");
  acts?.append(status);

  let config = {};
  let configPath = null;
  let source = null, tokens = [], starts = [0], nodeList = [], findings = [], scannedSource = null;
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
        for (const r of range.getClientRects()) {
          rects.push({
            x: r.left - preRect.left + pre.scrollLeft,
            y: r.top - preRect.top + pre.scrollTop,
            w: Math.max(1, r.width), h: r.height,
          });
        }
      }
      base += len;
      if (base >= end) break;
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
  const charWidth = (style) => {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return (parseFloat(style.fontSize) || 12) * 0.6;
    ctx.font = `${style.fontStyle || "normal"} ${style.fontWeight || "400"} ${style.fontSize} ${style.fontFamily}`;
    return ctx.measureText("0").width || 1;
  };
  const updateCaretLine = () => {
    const { index } = editorLineCol(starts, ed.selectionStart);
    const rows = wrap.querySelectorAll(".wi-line-row");
    rows.forEach((row, i) => row.classList.toggle("active", i === index));
    const row = rows[index];
    if (!row || !enabled()) { caretLine.style.display = "none"; return; }
    caretLine.style.display = "";
    caretLine.style.top = `${row.offsetTop - ed.scrollTop}px`;
    caretLine.style.height = `${row.offsetHeight}px`;
  };
  const updateMoving = () => {
    moving.style.transform = `translate(${-ed.scrollLeft}px, ${-ed.scrollTop}px)`;
    const w = Math.max(ed.scrollWidth, ed.clientWidth), h = Math.max(ed.scrollHeight, ed.clientHeight);
    guides.style.width = `${w}px`;
    guides.style.height = `${h}px`;
    ruler.style.height = `${h}px`;
  };
  const redecorate = () => {
    if (disposed || !ed.isConnected) return;
    const on = enabled();
    layer.hidden = !on;
    status.hidden = !on;
    if (!on) return;
    if (scannedSource !== ed.value) {
      scannedSource = ed.value;
      starts = editorLineStarts(ed.value);
      tokens = editorScanTokens(ed.value);
    }
    const caret = ed.selectionStart;
    const { line, col } = editorLineCol(starts, caret);

    const items = [];
    const match = ed.selectionStart === ed.selectionEnd ? editorBracketMatch(ed.value, tokens, caret) : null;
    if (match) items.push({ start: match[0], end: match[0] + 1, cls: "is-match" }, { start: match[1], end: match[1] + 1, cls: "is-match" });
    const occCaret = ed.selectionStart;
    for (const o of editorFindOccurrences(ed.value, tokens, occCaret)) items.push({ ...o, cls: "is-occurrence" });
    findings = rulesEnabled() && typeof globalThis.editorRulesRun === "function"
      ? globalThis.editorRulesRun(ed.value, path, config)
      : [];
    for (const f of findings) items.push({ start: f.start, end: f.end, cls: `is-diag-${f.severity}` });
    placeBoxes(items);

    const style = getComputedStyle(ed);
    const cw = charWidth(style);
    const tabSize = Math.max(1, parseInt(style.tabSize) || 2);
    const showGuides = pref("editorIndentGuides", true) !== false;
    guides.style.display = showGuides ? "" : "none";
    if (showGuides) guides.style.backgroundSize = `${tabSize * cw}px 100%`;
    const rulerCol = config.maxLineLength || pref("editorRulerColumn", 80);
    ruler.style.display = rulerCol > 0 ? "" : "none";
    if (rulerCol > 0) {
      ruler.style.left = `${(parseFloat(style.paddingLeft) || 0) + rulerCol * cw}px`;
      ruler.style.top = "0"; ruler.style.bottom = "0";
    }
    const evaluated = editorEvaluateAt(ed.value, tokens, caret);
    const selLen = ed.selectionEnd - ed.selectionStart;
    status.textContent = `Ln ${line}, Col ${col} · ${starts.length} lines${selLen ? ` · ${selLen} selected` : ""}${evaluated ? ` · ${evaluated}` : ""}${findings.length ? ` · ⚠ ${findings.length}` : ""}`;
    updateCaretLine();
    updateMoving();
  };
  const highlight = () => {
    if (source === ed.value) { pre.scrollTop = ed.scrollTop; pre.scrollLeft = ed.scrollLeft; return; }
    source = ed.value;
    code.innerHTML = highlightCode(ed.value, langOf(path)) + " ";
    rebuildNodes();
    pre.scrollTop = ed.scrollTop; pre.scrollLeft = ed.scrollLeft;
    clearTimeout(debounce);
    debounce = setTimeout(redecorate, 120);
  };
  const onScroll = () => {
    pre.scrollTop = ed.scrollTop; pre.scrollLeft = ed.scrollLeft;
    updateMoving(); updateCaretLine();
  };
  const onCaret = () => redecorate();
  const onResize = () => redecorate();
  ed.addEventListener("scroll", onScroll);
  for (const ev of ["click", "keyup", "select"]) ed.addEventListener(ev, onCaret);
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
  ro?.observe(ed);
  fonts?.addEventListener?.("loadingdone", onResize);
  status.addEventListener("click", () => {
    if (!findings.length) { toast("no rule findings"); return; }
    const rows = findings.slice(0, 300).map((f) => {
      const { line, col } = editorLineCol(starts, f.start);
      return { sev: f.severity === "error" ? "error" : "warning", text: `[${f.rule}] line ${line}:${col} — ${f.message}`, loc: { path, line, col } };
    });
    wiShowResults(`editor rules — ${findings.length} finding(s)`, rows);
  });

  // EditorConfig (bounded, silent): feeds ruler + indent-unit override.
  (async () => {
    try {
      if (typeof wsFiles === "undefined" || typeof wspFetch !== "function" || typeof parseEditorConfig !== "function") return;
      const ec = wsFiles.find((f) => /(?:^|\/)\.editorconfig$/.test(f.path));
      if (!ec) return;
      if (!wsp.cache.get(ec.path)?.content) await wspFetch([ec]);
      const content = wsp.cache.get(ec.path)?.content;
      if (!content || !ed.isConnected) return;
      config = parseEditorConfig(content, path);
      configPath = path;
      const indent = config.indentSize || config.tabWidth;
      if (indent) globalThis.editorIndentUnitOverride = Math.min(8, Math.max(1, indent | 0));
      highlight(); redecorate();
    } catch { /* EditorConfig is advisory */ }
  })();

  highlight();
  redecorate();
  return {
    sync: highlight,
    detach: () => {
      disposed = true;
      clearTimeout(debounce);
      ed.removeEventListener("scroll", onScroll);
      for (const ev of ["click", "keyup", "select"]) ed.removeEventListener(ev, onCaret);
      ro?.disconnect();
      fonts?.removeEventListener?.("loadingdone", onResize);
      if (configPath === path && globalThis.editorIndentUnitOverride) delete globalThis.editorIndentUnitOverride;
      layer.remove(); status.remove();
    },
  };
}
