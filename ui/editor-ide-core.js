// Pure IDE transforms for the code editor (DOM-free, unit-tested).
// The DOM layer (editor-ide.js) owns overlays, keys and menus; every
// text mutation here returns { text, selStart, selEnd } so the caller
// can apply it as one undoable edit.
function ideLines(src) { return String(src).split("\n"); }
function ideLineRange(src, s, e) {
  const ls = src.lastIndexOf("\n", Math.max(0, s) - 1) + 1;
  let le = src.indexOf("\n", e); if (le < 0) le = src.length;
  if (e > ls && src[e - 1] === "\n") le = e - 1;
  return { ls, le };
}
function ideResult(src, ls, le, next, selStart, selEnd) {
  return { text: src.slice(0, ls) + next + src.slice(le), selStart, selEnd: selEnd ?? selStart };
}
function ideJoinLines(src, s, e) {
  let { ls, le } = ideLineRange(src, s, e);
  if (s === e) { // join current line with the next
    const nextEnd = src.indexOf("\n", le + 1);
    if (le >= src.length) return null;
    le = nextEnd < 0 ? src.length : nextEnd;
  }
  const block = src.slice(ls, le);
  const joined = block.split("\n").map((l, i) => i === 0 ? l.replace(/[ \t]+$/, "") : l.trim()).filter((l, i) => i === 0 || l).join(" ");
  return ideResult(src, ls, le, joined, ls + joined.length);
}
function ideSortLines(src, s, e, desc = false) {
  const { ls, le } = ideLineRange(src, s, e);
  const lines = src.slice(ls, le).split("\n");
  const sorted = [...lines].sort((a, b) => a.trim().localeCompare(b.trim(), undefined, { numeric: true }) * (desc ? -1 : 1));
  const next = sorted.join("\n");
  return ideResult(src, ls, le, next, ls, ls + next.length);
}
function ideTrimWhitespace(src) {
  let next = src.replace(/[ \t]+$/gm, "");
  if (next && !next.endsWith("\n")) next += "\n";
  next = next.replace(/\n{3,}$/, "\n");
  return { text: next, selStart: Math.min(src.length, next.length), selEnd: Math.min(src.length, next.length) };
}
function ideDedupeLines(src, s, e, removeEmpty = false) {
  const { ls, le } = ideLineRange(src, s, e);
  const seen = new Set(), out = [];
  for (const l of src.slice(ls, le).split("\n")) {
    if (removeEmpty && !l.trim()) continue;
    if (seen.has(l)) continue;
    seen.add(l); out.push(l);
  }
  const next = out.join("\n");
  return ideResult(src, ls, le, next, ls, ls + next.length);
}
function ideReverseLines(src, s, e) {
  const { ls, le } = ideLineRange(src, s, e);
  const next = src.slice(ls, le).split("\n").reverse().join("\n");
  return ideResult(src, ls, le, next, ls, ls + next.length);
}
function ideCaseTransform(text, mode) {
  if (mode === "upper") return text.toUpperCase();
  if (mode === "lower") return text.toLowerCase();
  if (mode === "title") return text.replace(/[\p{L}\p{N}]+/gu, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase());
  if (mode === "camel") return text.toLowerCase().replace(/[^a-z0-9]+(.)/g, (_, c) => c.toUpperCase());
  if (mode === "snake") return text.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();
  if (mode === "kebab") return ideCaseTransform(text, "snake").replace(/_/g, "-");
  return text;
}
function ideIncrementNumber(src, s, e, delta) {
  const re = /-?\b\d+(?:\.\d+)?\b/g;
  let m, hit = null;
  while ((m = re.exec(src))) {
    if (m.index <= e && m.index + m[0].length >= s) { hit = m; break; }
    if (m.index > e) break;
  }
  if (!hit) return null;
  const raw = hit[0], val = parseFloat(raw);
  const decimals = (raw.split(".")[1] || "").length;
  const next = (val + delta).toFixed(decimals);
  return ideResult(src, hit.index, hit.index + raw.length, next, hit.index, hit.index + next.length);
}
// Apply one edit at many ranges (multi-cursor / column selection).
// mode: "type" inserts text, "backspace"/"delete" remove a char or range.
function ideMultiEdit(src, ranges, insert, mode = "type") {
  const sorted = [...ranges].map((r) => ({ s: Math.min(r.s, r.e), e: Math.max(r.s, r.e) }))
    .sort((a, b) => a.s - b.s || a.e - b.e);
  const merged = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.s <= last.e) last.e = Math.max(last.e, r.e);
    else merged.push({ ...r });
  }
  let text = src;
  const out = new Array(merged.length);
  for (let i = merged.length - 1; i >= 0; i--) {
    let { s, e } = merged[i];
    let ins = insert;
    if (mode === "backspace" && s === e) { s = Math.max(0, s - 1); ins = ""; }
    if (mode === "delete" && s === e) { e = Math.min(src.length, e + 1); ins = ""; }
    text = text.slice(0, s) + ins + text.slice(e);
    out[i] = { s: s + ins.length, e: s + ins.length, _from: s, _delta: ins.length - (e - s) };
  }
  // Shift later carets by earlier edits' deltas.
  let shift = 0;
  for (const r of out) { r.s += shift; r.e += shift; shift += r._delta; delete r._from; delete r._delta; }
  return { text, ranges: out };
}
function ideColumnRanges(src, anchor, lineDelta, colStart, colEnd) {
  const lines = ideLines(src);
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  const anchorLine = starts.filter((x) => x <= anchor).length - 1;
  const ranges = [];
  const step = lineDelta >= 0 ? 1 : -1;
  for (let d = 0; d !== lineDelta + step; d += step) {
    const line = anchorLine + d;
    if (line < 0 || line >= lines.length) continue;
    const ls = starts[line], len = lines[line].length;
    const a = ls + Math.min(colStart, len), b = ls + Math.min(colEnd, len);
    ranges.push({ s: Math.min(a, b), e: Math.max(a, b) });
  }
  return ranges;
}
function ideExpandCandidates(src, s, e) {
  const cands = [];
  const add = (a, b) => { if (a <= s && b >= e && b > a) cands.push([a, b]); };
  const wordRe = /[\p{L}\p{N}_$]+/gu;
  let m;
  while ((m = wordRe.exec(src))) { if (m.index <= s && m.index + m[0].length >= e) add(m.index, m.index + m[0].length); if (m.index > e) break; }
  if (typeof editorScanTokens === "function") {
    for (const t of editorScanTokens(src)) {
      if (t.kind === "string") { add(t.start + 1, t.end - 1); add(t.start, t.end); }
      if (t.kind === "bracket" && "([{".includes(t.text)) {
        const match = typeof editorBracketMatch === "function" ? editorBracketMatch(editorScanTokens(src), t.start) : null;
        if (match) { add(match[0] + 1, match[1]); add(match[0], match[1] + 1); }
      }
    }
  }
  const { ls, le } = ideLineRange(src, s, e);
  add(ls, le);
  // Indent block containing the caret line.
  const lines = ideLines(src), starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  const cur = starts.filter((x) => x <= s).length - 1;
  const indentOf = (l) => (l.match(/^[ \t]*/) || [""])[0].length;
  const base = lines[cur]?.trim() ? indentOf(lines[cur]) : 0;
  let a = cur, b = cur;
  while (a > 0 && (!lines[a - 1].trim() || indentOf(lines[a - 1]) >= base)) a--;
  while (b < lines.length - 1 && (!lines[b + 1].trim() || indentOf(lines[b + 1]) >= base)) b++;
  add(starts[a], starts[b] + lines[b].length);
  add(0, src.length);
  return cands.sort((x, y) => (x[1] - x[0]) - (y[1] - y[0]));
}
function ideExpandSelection(src, s, e) {
  for (const [a, b] of ideExpandCandidates(src, s, e)) if (b - a > e - s) return [a, b];
  return [s, e];
}
function ideStickyScopes(src, topLine, maxScopes = 4) {
  const cap = Math.max(1, Math.min(8, Number(maxScopes) || 4));
  const lines = ideLines(src);
  const top = Math.max(0, Math.min(topLine, lines.length));
  // Brace scopes: a header shows only while its brace is still open at
  // the first visible line. (Indent alone kept "void main(){" pinned
  // after its closing brace.) Strings/comments are stripped so braces
  // inside them never open or close a scope.
  const stack = [];
  let blockComment = false, quote = "";
  for (let i = 0; i < top; i++) {
    const raw = lines[i];
    let code = "";
    for (let j = 0; j < raw.length; j++) {
      const c = raw[j], n = raw[j + 1] || "";
      if (blockComment) { if (c === "*" && n === "/") { blockComment = false; j++; } continue; }
      if (quote) { if (c === "\\") j++; else if (c === quote) quote = ""; continue; }
      if (c === "/" && n === "/") break;
      if (c === "/" && n === "*") { blockComment = true; j++; continue; }
      if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
      code += c;
    }
    if (quote !== "`") quote = "";
    for (const c of code) {
      if (c === "{") {
        let h = i;
        if (!raw.replace(/[{}\s;]/g, "")) { h = i - 1; while (h > 0 && !lines[h].trim()) h--; }
        const text = (lines[h] || raw).trim();
        if (!stack.length || stack[stack.length - 1].line !== h) stack.push({ line: h, text });
        else stack.push({ line: h, text, dup: true });
      } else if (c === "}") stack.pop();
    }
  }
  const scopes = stack.filter((x) => !x.dup);
  if (scopes.length) return scopes.slice(-cap);
  // Indent scopes (Python-style colon blocks): only while the visible
  // line is indented deeper than the header.
  const out = [];
  const indentOf = (l) => (l.match(/^[ \t]*/) || [""])[0].replace(/\t/g, "  ").length;
  let minIndent = top < lines.length && lines[top].trim() ? indentOf(lines[top]) : Infinity;
  for (let i = top - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.trim()) continue;
    const indent = indentOf(l);
    if (indent < minIndent && /:\s*(#.*)?$/.test(l)) {
      out.unshift({ line: i, text: l.trim() });
      minIndent = indent;
      if (indent === 0) break;
    }
  }
  return out.slice(-cap);
}
function ideFindDefinition(src, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`\\b(?:async\\s+)?function\\s+${esc}\\s*\\(([^)]*)\\)`),
    new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?\\(([^)]*)\\)\\s*=>`),
    new RegExp(`^\\s*(?:async\\s+)?${esc}\\s*\\(([^)]*)\\)\\s*\\{`, "m"),
    new RegExp(`\\b(?:class|interface|enum|struct|type)\\s+${esc}\\b`),
    new RegExp(`\\b(?:const|let|var)\\s+${esc}\\b[^\\n;]*`),
  ];
  for (const re of patterns) {
    const m = re.exec(src);
    if (m) {
      const line = src.slice(0, m.index).split("\n").length - 1;
      const lines = ideLines(src);
      let doc = "";
      for (let i = line - 1; i >= 0 && i >= line - 6; i--) {
        const t = lines[i].trim();
        if (/^(\/\/|\/\*|\*|#)/.test(t)) doc = t.replace(/^(\/\/+|\/\*+|\*+\/?|#+)\s?/, "") + (doc ? " " + doc : "");
        else break;
      }
      return { line, text: lines[line].trim().slice(0, 160), params: m[1] !== undefined ? m[1].split(",").map((p) => p.trim()).filter(Boolean) : null, doc };
    }
  }
  return null;
}
function ideSignatureAt(src, caret) {
  let depth = 0, i = caret - 1;
  for (; i >= 0; i--) {
    const c = src[i];
    if (c === ")" || c === "]" || c === "}") depth++;
    else if (c === "(") { if (depth === 0) break; depth--; }
    else if (c === "[" || c === "{") { if (depth > 0) depth--; }
  }
  if (i < 0) return null;
  const before = src.slice(0, i);
  const name = (before.match(/([\p{L}_$][\p{L}\p{N}_$]*)\s*$/u) || [])[1];
  if (!name || /^(if|for|while|switch|catch|return)$/.test(name)) return null;
  const inner = src.slice(i + 1, caret);
  let active = 0, d = 0, inStr = "";
  for (const c of inner) {
    if (inStr) { if (c === inStr) inStr = ""; continue; }
    if (c === '"' || c === "'" || c === "`") inStr = c;
    else if ("([{".includes(c)) d++;
    else if (")]}".includes(c)) d--;
    else if (c === "," && d === 0) active++;
  }
  const def = ideFindDefinition(src, name);
  return { name, params: def?.params ?? null, active, defLine: def?.line ?? null, openOffset: i };
}
function ideHoverInfo(src, word) {
  const def = ideFindDefinition(src, word);
  const count = (src.match(new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g")) || []).length;
  if (!def) return count ? { word, text: `${count} occurrence(s) in this file`, doc: "" } : null;
  return { word, text: def.text, doc: def.doc, line: def.line, count };
}
function ideInlayHints(src) {
  const hints = [];
  const typeOf = (v) => /^["'`]/.test(v) ? "string" : /^-?\d/.test(v) ? "number" : /^(true|false)\b/.test(v) ? "boolean"
    : v.startsWith("[") ? "array" : v.startsWith("{") ? "object" : /^new\s+([\w$]+)/.test(v) ? v.match(/^new\s+([\w$]+)/)[1]
    : /^(async\s*)?\(/.test(v) || /=>/.test(v) ? "function" : null;
  const re = /\b(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*([^\n;]+)/gu;
  let m;
  while ((m = re.exec(src)) && hints.length < 200) {
    if (/:\s*[\w<>[\]| ]+\s*=/.test(m[0])) continue; // already annotated
    const t = typeOf(m[2].trim());
    if (t) hints.push({ offset: m.index + m[0].indexOf(m[1]) + m[1].length, label: `: ${t}`, kind: "type" });
  }
  return hints;
}
function ideDiffLines(saved, current) {
  const a = ideLines(saved ?? ""), b = ideLines(current ?? "");
  const marks = new Map(), deletedAfter = new Set();
  if (a.length > 1500 || b.length > 1500) {
    const setA = new Set(a);
    b.forEach((l, i) => { if (!setA.has(l)) marks.set(i, "add"); });
    return { marks, deletedAfter };
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  let i = 0, j = 0, pendingDel = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { if (pendingDel) deletedAfter.add(j - 1); pendingDel = 0; i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { pendingDel++; i++; }
    else { marks.set(j, pendingDel ? "mod" : "add"); if (pendingDel) pendingDel--; j++; }
  }
  while (j < b.length) { marks.set(j, pendingDel ? "mod" : "add"); if (pendingDel) pendingDel--; j++; }
  if (pendingDel || i < a.length) deletedAfter.add(b.length - 1);
  return { marks, deletedAfter };
}
function ideOrganizeImports(src) {
  const lines = ideLines(src);
  let start = -1, end = -1;
  lines.forEach((l, i) => { if (/^\s*import\s/.test(l)) { if (start < 0) start = i; end = i; } });
  if (start < 0) return null;
  const block = lines.slice(start, end + 1);
  const imports = [...new Set(block.filter((l) => /^\s*import\s/.test(l)))].sort((x, y) => x.localeCompare(y));
  const others = block.filter((l) => !/^\s*import\s/.test(l) && l.trim());
  const next = [...lines.slice(0, start), ...imports, ...others, ...lines.slice(end + 1)].join("\n");
  return { text: next, selStart: 0, selEnd: 0 };
}
function ideConvertIndent(src, toTabs, size = 2) {
  const lines = ideLines(src).map((l) => {
    const ws = (l.match(/^[ \t]*/) || [""])[0];
    const cols = [...ws].reduce((n, c) => n + (c === "\t" ? size : 1), 0);
    const next = toTabs ? "\t".repeat(Math.floor(cols / size)) + " ".repeat(cols % size) : " ".repeat(cols);
    return next + l.slice(ws.length);
  });
  return { text: lines.join("\n"), selStart: 0, selEnd: 0 };
}
function ideQuickFixes(src, caret) {
  const fixes = [];
  const { ls, le } = ideLineRange(src, caret, caret);
  const line = src.slice(ls, le);
  if (/[ \t]+$/.test(line)) fixes.push({ id: "trim-line", label: "Trim trailing whitespace (line)", result: ideResult(src, ls, le, line.replace(/[ \t]+$/, ""), caret) });
  if (/[ \t]+$/m.test(src)) fixes.push({ id: "trim-all", label: "Trim trailing whitespace (file)", result: ideTrimWhitespace(src) });
  const varM = line.match(/^(\s*)var\s/);
  if (varM) fixes.push({ id: "var-const", label: "Change var to const", result: ideResult(src, ls, le, line.replace(/^(\s*)var\s/, "$1const "), caret) });
  if (/(?<![=!<>])==(?!=)/.test(line) || /!=(?!=)/.test(line))
    fixes.push({ id: "strict-eq", label: "Use strict equality (=== / !==)", result: ideResult(src, ls, le, line.replace(/(?<![=!<>])==(?!=)/g, "===").replace(/!=(?!=)/g, "!=="), caret) });
  if (/^\s*console\.(log|debug)\(/.test(line))
    fixes.push({ id: "drop-console", label: "Remove console statement", result: ideResult(src, ls, le + (le < src.length ? 1 : 0), "", ls) });
  if (line.trim() && !/[;{}:,]$/.test(line.trim()) && !/^\s*(\/\/|#|\*)/.test(line))
    fixes.push({ id: "semicolon", label: "Add semicolon", result: ideResult(src, ls, le, line.replace(/[ \t]+$/, "") + ";", caret) });
  const fnM = line.match(/^(\s*)function\s+([\w$]+)\s*\(([^)]*)\)\s*\{\s*return\s+(.+?);?\s*\}\s*$/);
  if (fnM) fixes.push({ id: "arrow", label: "Convert to arrow function", result: ideResult(src, ls, le, `${fnM[1]}const ${fnM[2]} = (${fnM[3]}) => ${fnM[4]};`, ls) });
  return fixes;
}
function ideEncodeSelection(text, mode) {
  if (mode === "uri") return encodeURIComponent(text);
  if (mode === "uri-decode") { try { return decodeURIComponent(text); } catch { return text; } }
  if (mode === "b64") return btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  if (mode === "b64-decode") { try { return new TextDecoder().decode(Uint8Array.from(atob(text.trim()), (c) => c.charCodeAt(0))); } catch { return text; } }
  if (mode === "escape") return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
  if (mode === "unescape") return text.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  return text;
}
globalThis.editorIdeCore = { ideJoinLines, ideSortLines, ideTrimWhitespace, ideDedupeLines, ideReverseLines, ideCaseTransform, ideIncrementNumber, ideMultiEdit, ideColumnRanges, ideExpandSelection, ideStickyScopes, ideFindDefinition, ideSignatureAt, ideHoverInfo, ideInlayHints, ideDiffLines, ideOrganizeImports, ideConvertIndent, ideQuickFixes, ideEncodeSelection };
