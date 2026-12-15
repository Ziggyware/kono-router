// Pure DOM-free editor scanners: tokenization, bracket matching,
// word occurrences, and safe numeric evaluation (no eval). Loaded
// before editor-adorn.js; editor-adorn.js owns the DOM overlay.
// Editor adornments: caret line, bracket matching, context-aware word
// occurrences, indent guides, evaluated values and a status readout.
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
function editorWordAt(tokens, caret) {
  return tokens.find((t) => t.kind === "word" && t.start <= caret && caret <= t.end) || null;
}
function editorFindOccurrences(src, tokens, caret, cap = 200) {
  const target = editorWordAt(tokens, caret);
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
function editorBracketMatch(tokens, caret) {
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
// Rainbow pair colorization: every bracket gets its nesting depth so a
// matching open/close share a color (depth cycles in CSS). Brackets in
// strings/comments never become tokens, so they are never colored.
// Unmatched closers get depth -1 (error color); a closer whose opener is
// deeper in the stack (mismatched inner pairs) takes that opener's depth.
function editorRainbowBrackets(src, tokens) {
  const toks = tokens || editorScanTokens(src);
  const openFor = { ")": "(", "]": "[", "}": "{" };
  const stack = [], out = [];
  for (const t of toks) {
    if (t.kind !== "bracket") continue;
    if (t.text === "(" || t.text === "[" || t.text === "{") {
      out.push({ start: t.start, depth: stack.length });
      stack.push(t.text);
    } else {
      let idx = -1;
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i] === openFor[t.text]) { idx = i; break; }
      if (idx < 0) out.push({ start: t.start, depth: -1 });
      else { out.push({ start: t.start, depth: idx }); stack.length = idx; }
    }
  }
  return out;
}
function editorStringTokenAt(tokens, caret) {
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
    const match = editorBracketMatch(tokens, tok.start);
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
  const prefix = src.slice(0, lineEnd);
  if (!editorEvaluateAt._cache || editorEvaluateAt._cache.text !== prefix) {
    editorEvaluateAt._cache = { text: prefix, consts: editorConstValues(prefix) };
  }
  const consts = editorEvaluateAt._cache.consts;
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
globalThis.editorWordOccurrences = (src, caret, cap) => editorFindOccurrences(src, editorScanTokens(src), caret, cap);
globalThis.editorStringAt = (src, caret) => editorStringTokenAt(editorScanTokens(src), caret);
