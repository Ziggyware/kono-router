// Pure, DOM-free core for the editor context menu: symbol context,
// name-based (context-filtered) navigation, and multi-file refactor
// plans. Every mutating plan carries the expected content hash of each
// touched file; applying verifies ALL hashes before any write, so a
// plan is all-or-nothing. Precision is labelled honestly: this is a
// lexical index (strings/comments excluded via editorScanTokens when
// present), not a type checker — dynamic JS can defeat it.
function ctxHash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0") + ":" + text.length;
}
function ctxLineStarts(src) { const s = [0]; for (let i = 0; i < src.length; i++) if (src[i] === "\n") s.push(i + 1); return s; }
function ctxLineCol(src, offset) {
  const starts = ctxLineStarts(src);
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
  return { line: lo + 1, col: offset - starts[lo] + 1 };
}
function ctxLang(path) {
  const p = String(path || "").toLowerCase();
  if (/\.(m?js|jsx|tsx?|mts|cjs)$/.test(p)) return "js";
  if (/\.py$/.test(p)) return "python";
  if (/\.css$/.test(p)) return "css";
  if (/\.html?$/.test(p)) return "html";
  if (/\.json$/.test(p)) return "json";
  return "";
}
// Embedded JS/TS regions in HTML: inline <script> bodies (JS/TS/module
// types, no src=) plus on*="…" handler attribute values. Refactor and
// go-to in HTML operate only inside these regions, never on markup text.
function ctxScriptRegions(src) {
  const out = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let m;
  while ((m = re.exec(src))) {
    const attrs = m[1] || "";
    if (/\bsrc\s*=/.test(attrs)) continue;
    const type = (/\btype\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] || "").toLowerCase();
    if (type && !/(?:java|type)script|module|babel|tsx|jsx/.test(type)) continue;
    const start = m.index + m[0].indexOf(">") + 1;
    out.push({ start, end: start + m[2].length });
  }
  const hre = /\bon[a-z]+\s*=\s*(["'])([\s\S]*?)\1/gi;
  while ((m = hre.exec(src))) {
    const start = m.index + m[0].indexOf(m[1]) + 1;
    out.push({ start, end: start + m[2].length });
  }
  return out.sort((a, b) => a.start - b.start);
}
function ctxInScript(src, offset) {
  return ctxScriptRegions(src).some((r) => offset >= r.start && offset <= r.end);
}
// Language at a caret: HTML inside a script/handler region is JS/TS.
function ctxLangAt(path, src, offset) {
  const lang = ctxLang(path);
  if (lang === "html" && typeof src === "string" && ctxInScript(src, offset)) return "htmljs";
  return lang;
}
const CTX_KEYWORDS = new Set("break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new return super switch this throw try typeof var void while with yield async await of static get set null true false undefined".split(" "));
function ctxTokens(src) {
  if (typeof globalThis.editorScanTokens === "function") return globalThis.editorScanTokens(src);
  const out = [], re = /[A-Za-z_$][\w$]*/g; let m;
  while ((m = re.exec(src))) out.push({ start: m.index, end: m.index + m[0].length, kind: "word", text: m[0] });
  return out;
}
function ctxWordContext(src, tok) {
  if (typeof globalThis.editorWordContext === "function") return globalThis.editorWordContext(src, tok);
  let i = tok.start - 1; while (i >= 0 && (src[i] === " " || src[i] === "\t")) i--;
  return src[i] === "." ? "property" : "plain";
}
// Symbol at caret: word, lexical context, and a best-effort kind.
function ctxSymbolAt(src, caret) {
  const tok = ctxTokens(src).find((t) => t.kind === "word" && t.start <= caret && caret <= t.end);
  if (!tok) return null;
  const before = src.slice(Math.max(0, tok.start - 40), tok.start);
  const after = src.slice(tok.end, tok.end + 8);
  let kind = "reference";
  const decl = /(function|class|interface|type|enum|const|let|var)\s+$/.exec(before);
  if (decl) kind = decl[1] === "const" || decl[1] === "let" || decl[1] === "var" ? "variable" : decl[1];
  else if (/^\s*\(/.test(after)) kind = "call";
  else if (/^\s*:/.test(after) && /[(,]\s*$/.test(before)) kind = "parameter";
  else if (/^[A-Z]/.test(tok.text)) kind = "type";
  return { name: tok.text, start: tok.start, end: tok.end, context: ctxWordContext(src, tok), kind, keyword: CTX_KEYWORDS.has(tok.text) };
}
const CTX_DEF_RE = /\b(function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)|^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm;
function ctxDefinitions(files, name) {
  const out = [];
  for (const [path, content] of files) {
    const lang = ctxLang(path);
    if (lang !== "js" && lang !== "python" && lang !== "html") continue;
    const regions = lang === "html" ? ctxScriptRegions(content) : null;
    const starts = ctxLineStarts(content);
    const lines = content.split("\n");
    lines.forEach((line, i) => {
      if (regions && !regions.some((r) => starts[i] + line.length >= r.start && starts[i] <= r.end)) return;
      const py = /^\s*(def|class)\s+([A-Za-z_]\w*)/.exec(line);
      if (py && py[2] === name) out.push({ path, line: i + 1, kind: py[1], text: line.trim().slice(0, 140) });
      CTX_DEF_RE.lastIndex = 0; let m;
      while ((m = CTX_DEF_RE.exec(line))) {
        const found = m[2] || m[3];
        if (found === name && !CTX_KEYWORDS.has(found)) {
          out.push({ path, line: i + 1, kind: m[1] || "method", text: line.trim().slice(0, 140) });
        }
      }
    });
  }
  return out;
}
function ctxReferences(files, name, context = "plain", cap = 500) {
  const out = [];
  for (const [path, content] of files) {
    if (!["js", "python", "css", "html"].includes(ctxLang(path))) continue;
    const regions = ctxLang(path) === "html" ? ctxScriptRegions(content) : null;
    // HTML: tokenize each script/handler region separately — the whole-
    // file scanner treats handler values as quoted strings and skips them.
    const tokens = regions
      ? regions.flatMap((r) => ctxTokens(content.slice(r.start, r.end))
        .map((t) => ({ ...t, start: t.start + r.start, end: t.end + r.start })))
      : ctxTokens(content);
    for (const t of tokens) {
      if (t.kind !== "word" || t.text !== name) continue;
      if (regions && !regions.some((r) => t.start >= r.start && t.end <= r.end)) continue;
      const c = ctxWordContext(content, t);
      const match = context === "property" ? c === "property" : context === "key" ? (c === "key" || c === "plain") : c === "plain";
      if (!match) continue;
      const { line, col } = ctxLineCol(content, t.start);
      const ls = content.lastIndexOf("\n", t.start - 1) + 1;
      const le = content.indexOf("\n", t.start);
      out.push({ path, line, col, start: t.start, end: t.end, text: content.slice(ls, le < 0 ? content.length : le).trim().slice(0, 140) });
      if (out.length >= cap) return out;
    }
  }
  return out;
}
function ctxImplementations(files, name) {
  const out = [];
  const re = new RegExp(`\\bclass\\s+([A-Za-z_$][\\w$]*)\\s+(?:extends\\s+([\\w$.]+)|implements\\s+([\\w$.,\\s]+))`, "g");
  for (const [path, content] of files) {
    const lang = ctxLang(path);
    if (lang !== "js" && lang !== "html") continue;
    const regions = lang === "html" ? ctxScriptRegions(content) : null;
    let m; re.lastIndex = 0;
    while ((m = re.exec(content))) {
      if (regions && !regions.some((r) => m.index >= r.start && m.index <= r.end)) continue;
      const bases = (m[2] || m[3] || "").split(/[.,\s]+/).filter(Boolean);
      if (bases.includes(name)) out.push({ path, line: ctxLineCol(content, m.index).line, kind: "class", text: m[0].slice(0, 140), name: m[1] });
    }
  }
  return out;
}
function ctxTypeOf(src, sym) {
  if (!sym) return null;
  const lineStart = src.lastIndexOf("\n", sym.start - 1) + 1;
  const lineEnd = src.indexOf("\n", sym.start);
  const line = src.slice(lineStart, lineEnd < 0 ? src.length : lineEnd);
  const ann = new RegExp(`\\b${sym.name}\\s*:\\s*([A-Za-z_$][\\w$]*)`).exec(line);
  if (ann) return ann[1];
  const as = new RegExp(`\\b${sym.name}\\b[^;\\n]*\\bas\\s+([A-Za-z_$][\\w$]*)`).exec(src.slice(lineStart, lineStart + 400));
  if (as) return as[1];
  if (/^[A-Z]/.test(sym.name)) return sym.name;
  return null;
}
// Brace span of a definition starting near `from` (first { after it).
function ctxBodySpan(src, from) {
  const open = src.indexOf("{", from);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return { open, close: i };
  }
  return null;
}
function ctxCallHierarchy(files, name) {
  const callers = [], callees = [];
  for (const ref of ctxReferences(files, name, "plain")) {
    const content = files.get(ref.path);
    if (!new RegExp(`^\\s*${name}\\s*\\(`).test(content.slice(ref.end, ref.end + 4)) && content[ref.end] !== "(") continue;
    // Enclosing named function: nearest preceding function/method header.
    const before = content.slice(0, ref.start);
    const heads = [...before.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)|^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm)];
    const head = heads[heads.length - 1];
    const caller = head ? (head[1] || head[2]) : "(top level)";
    if (caller !== name) callers.push({ path: ref.path, line: ref.line, text: `${caller} → ${name} · ${ref.text}` });
  }
  for (const def of ctxDefinitions(files, name)) {
    const content = files.get(def.path);
    const starts = ctxLineStarts(content);
    const span = ctxBodySpan(content, starts[def.line - 1] || 0);
    if (!span) continue;
    const body = content.slice(span.open, span.close);
    const seen = new Set();
    for (const t of ctxTokens(body)) {
      if (t.kind !== "word" || CTX_KEYWORDS.has(t.text) || t.text === name || seen.has(t.text)) continue;
      if (body[t.end] === "(" || /^\s*\(/.test(body.slice(t.end, t.end + 3))) {
        seen.add(t.text);
        callees.push({ path: def.path, line: ctxLineCol(content, span.open + t.start).line, text: `${name} → ${t.text}` });
      }
    }
  }
  return { callers, callees };
}
function ctxTypeHierarchy(files, name) {
  const subtypes = ctxImplementations(files, name);
  const supertypes = [];
  for (const def of ctxDefinitions(files, name).filter((d) => d.kind === "class" || d.kind === "interface")) {
    const content = files.get(def.path);
    const line = content.split("\n")[def.line - 1] || "";
    const m = /\b(?:extends|implements)\s+([\w$.,\s]+?)(?:\{|$)/.exec(line);
    if (m) for (const b of m[1].split(/[.,\s]+/).filter(Boolean)) supertypes.push({ path: def.path, line: def.line, text: `${name} extends/implements ${b}`, name: b });
  }
  return { subtypes, supertypes };
}
// ---- plans ---------------------------------------------------------------
function ctxDiffLines(before, after, cap = 120) {
  const a = before.split("\n"), b = after.split("\n");
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0; while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const out = [];
  for (let k = Math.max(0, i - 2); k < i; k++) out.push({ sign: " ", text: a[k] });
  for (let k = i; k < a.length - j && out.length < cap; k++) out.push({ sign: "-", text: a[k] });
  for (let k = i; k < b.length - j && out.length < cap; k++) out.push({ sign: "+", text: b[k] });
  for (let k = a.length - j; k < Math.min(a.length, a.length - j + 2); k++) out.push({ sign: " ", text: a[k] });
  return out;
}
function ctxPlan(title, precision, changes) {
  // changes: [{path, before, after}] — unchanged dropped.
  const files = changes.filter((c) => c.before !== c.after).map((c) => ({
    path: c.path, beforeHash: ctxHash(c.before), before: c.before, after: c.after,
    diff: ctxDiffLines(c.before, c.after),
  }));
  if (!files.length) throw new Error("Nothing would change.");
  return { title, precision, files };
}
// All-or-nothing gate: verify every expected hash against current
// contents before returning the new contents. Throws listing drift.
function ctxVerifyPlan(plan, current) {
  const drift = [];
  for (const f of plan.files) {
    const now = current.get(f.path);
    if (now === undefined || ctxHash(now) !== f.beforeHash) drift.push(f.path);
  }
  if (drift.length) throw new Error(`Changed since preview, nothing applied: ${drift.join(", ")}`);
  return new Map(plan.files.map((f) => [f.path, f.after]));
}
function ctxValidName(name) { return /^[A-Za-z_$][\w$]*$/.test(name || "") && !CTX_KEYWORDS.has(name); }
function ctxPlanRename(files, path, caret, newName) {
  const src = files.get(path);
  if (src === undefined) throw new Error("Open file is not in the workspace index.");
  const sym = ctxSymbolAt(src, caret);
  if (!sym || sym.keyword) throw new Error("Put the caret on a symbol first.");
  if (!ctxValidName(newName)) throw new Error("Enter a valid, non-keyword identifier.");
  if (newName === sym.name) throw new Error("The new name is unchanged.");
  const refs = ctxReferences(files, sym.name, sym.context);
  if (!refs.length) throw new Error(`No references to ${sym.name} found.`);
  const byPath = new Map();
  for (const r of refs) { if (!byPath.has(r.path)) byPath.set(r.path, []); byPath.get(r.path).push(r); }
  const changes = [];
  for (const [p, list] of byPath) {
    const content = files.get(p);
    if (ctxDefinitions(new Map([[p, content]]), newName).length) {
      throw new Error(`${newName} is already defined in ${p}; rename would collide.`);
    }
    let after = content;
    for (const r of [...list].sort((x, y) => y.start - x.start)) after = after.slice(0, r.start) + newName + after.slice(r.end);
    changes.push({ path: p, before: content, after });
  }
  return ctxPlan(`Rename ${sym.name} → ${newName} (${refs.length} reference(s), ${changes.length} file(s))`,
    "Name-based, context-filtered (property/plain/key). Dynamic access (obj[\"name\"], eval, reflection) is not rewritten — review the preview.", changes);
}
function ctxIndentOf(src, offset) {
  const ls = src.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(src.slice(ls))[0];
}
function ctxPlanExtractFunction(files, path, selStart, selEnd, name) {
  const src = files.get(path);
  if (!ctxValidName(name)) throw new Error("Enter a valid function name.");
  const body = src.slice(selStart, selEnd);
  if (!body.trim()) throw new Error("Select the statements to extract first.");
  // Free variables: words used in body, declared outside it, not globals-ish.
  const declaredIn = new Set([...body.matchAll(/\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  const params = [];
  for (const t of ctxTokens(body)) {
    if (t.kind !== "word" || CTX_KEYWORDS.has(t.text) || declaredIn.has(t.text) || params.includes(t.text)) continue;
    if (ctxWordContext(body, t) === "property") continue;
    const declOutside = new RegExp(`\\b(?:const|let|var)\\s+${t.text}\\b`).test(src.slice(0, selStart));
    const paramOutside = new RegExp(`\\(\\s*[^)]*\\b${t.text}\\b[^)]*\\)\\s*(?:=>|\\{)`).test(src.slice(0, selStart));
    if (declOutside || paramOutside) params.push(t.text);
  }
  const indent = ctxIndentOf(src, selStart);
  const dedented = body.replace(/\n[ \t]*/g, "\n").trim();
  const fnText = `function ${name}(${params.join(", ")}) {\n${dedented.split("\n").map((l) => "  " + l).join("\n")}\n}\n\n`;
  // Insert the function before the enclosing top-level statement start:
  // simplest safe anchor is the start of the selection's line block's
  // enclosing function header search; fall back to file top after imports.
  let anchor = 0;
  if (ctxLang(path) === "html") {
    // Extracted function must land inside the same <script> region.
    const region = ctxScriptRegions(src).find((r) => selStart >= r.start && selEnd <= r.end);
    if (!region) throw new Error("Select code inside a <script> block to extract from HTML.");
    anchor = region.start;
  } else {
    const importEnd = [...src.matchAll(/^import[^\n]*\n/gm)].pop();
    if (importEnd) anchor = importEnd.index + importEnd[0].length;
  }
  const call = `${name}(${params.join(", ")});`;
  let after;
  if (anchor <= selStart) after = src.slice(0, anchor) + fnText + src.slice(anchor, selStart) + call + src.slice(selEnd);
  else after = src.slice(0, selStart) + call + src.slice(selEnd);
  return ctxPlan(`Extract function ${name}(${params.join(", ")})`,
    "Lexical free-variable analysis; verify the preview — closures over loop variables and `this` are not modelled.",
    [{ path, before: src, after }]);
}
function ctxPlanInlineVariable(files, path, caret) {
  const src = files.get(path);
  const sym = ctxSymbolAt(src, caret);
  if (!sym) throw new Error("Put the caret on a variable first.");
  const decl = new RegExp(`\\b(?:const|let|var)\\s+${sym.name}\\s*=\\s*([^;\\n]+);`).exec(src);
  if (!decl) throw new Error(`${sym.name} has no simple single-line declaration to inline.`);
  const expr = decl[1].trim();
  if (/[=<>!&|?:]/.test(expr.replace(/=>/g, "")) && !/^[\w$.[\]()'"` ]+$/.test(expr)) {
    throw new Error("Initializer is not a simple expression; inlining could change evaluation order.");
  }
  const refs = ctxReferences(new Map([[path, src]]), sym.name, "plain")
    .filter((r) => !(r.start >= decl.index && r.start < decl.index + decl[0].length));
  if (!refs.length) throw new Error(`${sym.name} is never used; delete the declaration instead.`);
  let after = src;
  const edits = [...refs.map((r) => ({ start: r.start, end: r.end, text: `(${expr})` })),
    { start: decl.index, end: decl.index + decl[0].length, text: "" }].sort((a, b) => b.start - a.start);
  for (const e of edits) after = after.slice(0, e.start) + e.text + after.slice(e.end);
  after = after.replace(/\n[ \t]*\n(\s*\n)+/g, "\n\n");
  return ctxPlan(`Inline ${sym.name} (${refs.length} use(s))`, "Single-file, name-based.", [{ path, before: src, after }]);
}
function ctxPlanOrganizeImports(files, path) {
  const src = files.get(path);
  const lines = src.split("\n");
  const importIdx = [];
  lines.forEach((l, i) => { if (/^import\s/.test(l) && /from\s+["']/.test(l) || /^import\s+["']/.test(l)) importIdx.push(i); });
  if (!importIdx.length) throw new Error("No imports to organize.");
  const body = lines.filter((_, i) => !importIdx.includes(i)).join("\n");
  const kept = [], removed = [];
  const seen = new Set();
  for (const i of importIdx) {
    const line = lines[i].trim();
    if (seen.has(line)) { removed.push(line); continue; }
    seen.add(line);
    const named = /\{([^}]*)\}/.exec(line);
    if (named) {
      const names = named[1].split(",").map((s) => s.trim()).filter(Boolean);
      const used = names.filter((n) => new RegExp(`\\b${n.split(/\s+as\s+/).pop()}\\b`).test(body));
      if (!used.length) { removed.push(line); continue; }
      const normalized = line.replace(/\{[^}]*\}/, `{ ${used.sort().join(", ")} }`);
      if (seen.has(normalized)) { removed.push(line); continue; }
      seen.add(normalized);
      kept.push(normalized);
    } else kept.push(line);
  }
  kept.sort();
  const first = importIdx[0];
  const rest = lines.filter((_, i) => !importIdx.includes(i));
  const after = [...rest.slice(0, first), ...kept, ...rest.slice(first)].join("\n");
  return ctxPlan(`Organize imports (${removed.length} removed, ${kept.length} kept)`,
    "Unused = named import never referenced in the file body (lexical). Side-effect imports kept.",
    [{ path, before: src, after }]);
}
