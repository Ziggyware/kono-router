// Second IDE layer (pure, DOM-free): outline, breadcrumbs, markers,
// hotspots, duplicate blocks, unused symbols, complexity, censuses,
// secret scan, and selection transforms JSON/CSV/entities/case/align/
// renumber/color/epoch/Emmet/JSDoc/test-stub. Commands live in
// editor-ide-commands.js; reports render through the IDE popup.
function i2Lines(src) { return String(src).split("\n"); }
function i2Mask(src) {
  // Blank string/comment contents (same length) so scans see only code.
  const out = [...src]; let i = 0;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") out[i++] = " "; }
    else if (c === "/" && n === "*") { out[i] = out[i + 1] = " "; i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] !== "\n") out[i] = " "; i++; } if (i < src.length) { out[i] = out[i + 1] = " "; i += 2; } }
    else if (c === '"' || c === "'" || c === "`") { const q = c; out[i++] = " "; while (i < src.length && src[i] !== q) { if (src[i] === "\\") { out[i] = " "; if (src[i + 1] && src[i + 1] !== "\n") out[i + 1] = " "; i += 2; continue; } if (src[i] !== "\n") out[i] = " "; i++; } if (i < src.length) out[i++] = " "; }
    else i++;
  }
  return out.join("");
}
const I2_DEF = /^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?(function|class|interface|enum|struct|impl|namespace|type)\s+([\p{L}_$][\p{L}\p{N}_$]*)|^(\s*)(?:export\s+)?(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|[\p{L}_$][\p{L}\p{N}_$]*\s*=>|function\b)|^(\s*)(?:async\s+)?([\p{L}_$][\p{L}\p{N}_$]*)\s*\([^)]*\)\s*\{\s*$/u;
function ide2Outline(src) {
  const out = [];
  i2Lines(src).forEach((l, i) => {
    const m = I2_DEF.exec(l);
    if (!m) return;
    const name = m[3] || m[5] || m[7];
    if (!name || /^(if|for|while|switch|catch|return|else)$/.test(name)) return;
    const indent = (m[1] ?? m[4] ?? m[6] ?? "").replace(/\t/g, "  ").length;
    out.push({ line: i, name, kind: m[2] || (m[5] ? "function" : "method"), depth: Math.floor(indent / 2), text: l.trim().slice(0, 100) });
  });
  return out;
}
function ide2Breadcrumbs(src, caret) {
  const line = src.slice(0, caret).split("\n").length - 1;
  const chain = [];
  let minIndent = Infinity;
  const lines = i2Lines(src);
  for (let i = line; i >= 0; i--) {
    const m = I2_DEF.exec(lines[i]);
    if (!m) continue;
    const indent = (lines[i].match(/^[ \t]*/) || [""])[0].replace(/\t/g, "  ").length;
    if (indent < minIndent) { chain.unshift({ line: i, name: m[3] || m[5] || m[7] }); minIndent = indent; if (!indent) break; }
  }
  return chain;
}
function ide2Markers(src) {
  const out = [];
  i2Lines(src).forEach((l, i) => {
    const m = /\b(TODO|FIXME|HACK|XXX|NOTE|OPTIMIZE|SECURITY)\b[:\s-]*(.*)/.exec(l);
    if (m) out.push({ line: i, kind: m[1], text: m[2].trim().slice(0, 100) });
  });
  return out;
}
function ide2Hotspots(src, maxLen = 120) {
  const lines = i2Lines(src), out = [];
  lines.forEach((l, i) => {
    if (l.length > maxLen) out.push({ line: i, kind: "long-line", detail: `${l.length} chars` });
    const indent = (l.match(/^[ \t]*/) || [""])[0].replace(/\t/g, "  ").length;
    if (l.trim() && indent >= 16) out.push({ line: i, kind: "deep-nesting", detail: `indent ${indent}` });
    if ((l.match(/\b(if|for|while|switch|catch)\b/g) || []).length > 1 && l.includes("&&") && l.includes("||"))
      out.push({ line: i, kind: "mixed-logic", detail: "&& and || on one line; parenthesize" });
  });
  for (const f of ide2FunctionSpans(src)) if (f.lines > 60) out.push({ line: f.line, kind: "long-function", detail: `${f.name} is ${f.lines} lines` });
  return out.sort((a, b) => a.line - b.line).slice(0, 200);
}
function ide2FunctionSpans(src) {
  const masked = i2Mask(src), lines = i2Lines(src), starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  const out = [];
  for (const sym of ide2Outline(src)) {
    if (sym.kind !== "function" && sym.kind !== "method") continue;
    const from = starts[sym.line];
    const open = masked.indexOf("{", from);
    if (open < 0 || open > from + lines[sym.line].length + 1) continue;
    let depth = 0, end = -1;
    for (let i = open; i < masked.length; i++) {
      if (masked[i] === "{") depth++;
      else if (masked[i] === "}" && --depth === 0) { end = i; break; }
    }
    if (end < 0) continue;
    const endLine = src.slice(0, end).split("\n").length - 1;
    out.push({ name: sym.name, line: sym.line, endLine, lines: endLine - sym.line + 1, start: from, end: end + 1 });
  }
  return out;
}
function ide2DuplicateBlocks(src, minLines = 3) {
  const lines = i2Lines(src).map((l) => l.trim());
  const seen = new Map(), out = [];
  for (let i = 0; i + minLines <= lines.length; i++) {
    const block = lines.slice(i, i + minLines);
    if (block.some((l) => l.length < 4)) continue;
    const key = block.join("\n");
    if (seen.has(key)) { if (!out.some((d) => d.second === i)) out.push({ first: seen.get(key), second: i, lines: minLines, text: block[0].slice(0, 80) }); }
    else seen.set(key, i);
  }
  return out.slice(0, 50);
}
function ide2Imports(src) {
  const out = [];
  i2Lines(src).forEach((l, i) => {
    let m = /^\s*import\s+(?:type\s+)?(?:([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:,\s*)?)?(?:\{([^}]*)\})?\s*(?:\*\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*))?\s*from\s+["']([^"']+)["']/u.exec(l);
    if (m) {
      const names = [];
      if (m[1]) names.push(m[1]);
      if (m[2]) for (const part of m[2].split(",")) { const p = part.trim().split(/\s+as\s+/); if (p[0]) names.push((p[1] || p[0]).trim()); }
      if (m[3]) names.push(m[3]);
      out.push({ line: i, names, from: m[4], text: l });
      return;
    }
    m = /^\s*(?:const|let|var)\s+(?:\{([^}]*)\}|([\p{L}_$][\p{L}\p{N}_$]*))\s*=\s*require\(["']([^"']+)["']\)/u.exec(l);
    if (m) out.push({ line: i, names: m[2] ? [m[2]] : m[1].split(",").map((s) => s.trim().split(":").pop().trim()).filter(Boolean), from: m[3], text: l });
  });
  return out;
}
function ide2UnusedImports(src) {
  const masked = i2Mask(src);
  const body = masked.split("\n").map((l, i) => ide2Imports(src).some((im) => im.line === i) ? "" : l).join("\n");
  const out = [];
  for (const im of ide2Imports(src)) for (const name of im.names)
    if (!new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`).test(body)) out.push({ line: im.line, name, from: im.from });
  return out;
}
function ide2UnusedLocals(src) {
  const masked = i2Mask(src), out = [];
  const re = /\b(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=/gu;
  let m;
  while ((m = re.exec(masked))) {
    const name = m[1];
    if (name.startsWith("_")) continue;
    const uses = (masked.match(new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`, "g")) || []).length;
    const exported = new RegExp(`export\\s+(?:const|let|var)\\s+${name.replace(/\$/g, "\\$")}\\b`).test(masked);
    if (uses <= 1 && !exported) out.push({ line: src.slice(0, m.index).split("\n").length - 1, name });
  }
  return out;
}
function ide2MagicNumbers(src) {
  const masked = i2Mask(src), out = [];
  const re = /(?<![\w$.])(\d+(?:\.\d+)?)(?![\w$])/g;
  let m;
  while ((m = re.exec(masked)) && out.length < 100) {
    const v = parseFloat(m[1]);
    if ([0, 1, 2, -1, 100, 1000].includes(v)) continue;
    const lineStart = masked.lastIndexOf("\n", m.index) + 1;
    if (/^\s*(?:const|let|var)\s+[A-Z][A-Z0-9_]*\s*=/.test(masked.slice(lineStart, m.index + m[0].length))) continue;
    out.push({ line: src.slice(0, m.index).split("\n").length - 1, value: m[1] });
  }
  return out;
}
function ide2Complexity(src) {
  const masked = i2Mask(src);
  return ide2FunctionSpans(src).map((f) => {
    const body = masked.slice(f.start, f.end);
    const branches = (body.match(/\b(if|for|while|case|catch)\b|&&|\|\||\?(?![?.])/g) || []).length;
    return { name: f.name, line: f.line, lines: f.lines, complexity: 1 + branches };
  }).sort((a, b) => b.complexity - a.complexity);
}
function ide2IdentifierCensus(src, cap = 30) {
  const masked = i2Mask(src), counts = new Map();
  for (const m of masked.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) counts.set(m[0], (counts.get(m[0]) || 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, cap);
}
function ide2StringCensus(src, cap = 50) {
  const out = [];
  for (const m of src.matchAll(/"([^"\n]{2,})"|'([^'\n]{2,})'|`([^`\n]{2,})`/g)) {
    const v = m[1] ?? m[2] ?? m[3];
    if (/^(https?:|\/|\.\/|\.\.\/)/.test(v)) continue;
    out.push({ line: src.slice(0, m.index).split("\n").length - 1, value: v.slice(0, 80) });
    if (out.length >= cap) break;
  }
  return out;
}
function ide2SecretScan(src) {
  const patterns = [
    ["openai-style key", /\bsk-[A-Za-z0-9_-]{16,}\b/], ["github token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
    ["aws access key", /\bAKIA[0-9A-Z]{16}\b/], ["bearer token", /\bBearer\s+[A-Za-z0-9._-]{16,}/],
    ["private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
    ["assigned secret", /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][^"'\s]{8,}["']/i],
    ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/],
  ];
  const out = [];
  i2Lines(src).forEach((l, i) => { for (const [kind, re] of patterns) if (re.test(l)) out.push({ line: i, kind }); });
  return out;
}
function ide2JsonTransform(text, mode) {
  const parsed = JSON.parse(text);
  if (mode === "minify") return JSON.stringify(parsed);
  if (mode === "sort") {
    const sort = (v) => Array.isArray(v) ? v.map(sort) : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v;
    return JSON.stringify(sort(parsed), null, 2);
  }
  return JSON.stringify(parsed, null, 2);
}
function ide2CsvToJson(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; }
    else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((c) => c !== ""));
  if (!head) throw new Error("empty CSV");
  const coerce = (v) => v === "" ? null : v === "true" ? true : v === "false" ? false : /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
  return JSON.stringify(body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), coerce((r[i] ?? "").trim())]))), null, 2);
}
function ide2JsonToCsv(text) {
  const data = JSON.parse(text);
  const rows = Array.isArray(data) ? data : [data];
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r ?? {})))];
  const esc = (v) => { const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [keys.join(","), ...rows.map((r) => keys.map((k) => esc(r?.[k])).join(","))].join("\n");
}
function ide2HtmlEntities(text, decode = false) {
  if (!decode) return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  return text.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function ide2CaseExtra(text, mode) {
  const words = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (mode === "pascal") return words.map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join("");
  if (mode === "constant") return words.map((w) => w.toUpperCase()).join("_");
  if (mode === "slug") return words.map((w) => w.toLowerCase()).join("-");
  return text;
}
function ide2AlignAssignments(src, s, e) {
  const ls = src.lastIndexOf("\n", Math.max(0, s) - 1) + 1;
  let le = src.indexOf("\n", e); if (le < 0) le = src.length;
  const lines = src.slice(ls, le).split("\n");
  const parts = lines.map((l) => /^(\s*[\p{L}_$][\p{L}\p{N}_$.[\]]*\s*)=(?![=>])\s*(.*)$/u.exec(l));
  const width = Math.max(0, ...parts.filter(Boolean).map((m) => m[1].trimEnd().length));
  if (!width) return null;
  const next = lines.map((l, i) => parts[i] ? `${parts[i][1].trimEnd().padEnd(width)} = ${parts[i][2]}` : l).join("\n");
  return { text: src.slice(0, ls) + next + src.slice(le), selStart: ls, selEnd: ls + next.length };
}
function ide2NumberSequence(src, s, e, start = 1, step = 1) {
  const sel = src.slice(s, e);
  let n = start, count = 0;
  const next = sel.replace(/-?\d+(?:\.\d+)?/g, () => { count++; const v = n; n += step; return String(v); });
  if (!count) return null;
  return { text: src.slice(0, s) + next + src.slice(e), selStart: s, selEnd: s + next.length };
}
function ide2ColorConvert(text) {
  const t = text.trim();
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(t);
  if (m) {
    let h = m[1]; if (h.length === 3) h = [...h].map((c) => c + c).join("");
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    const [rf, gf, bf] = [r, g, b].map((v) => v / 255);
    const max = Math.max(rf, gf, bf), min = Math.min(rf, gf, bf), l = (max + min) / 2;
    let hue = 0; const d = max - min;
    if (d) hue = max === rf ? ((gf - bf) / d) % 6 : max === gf ? (bf - rf) / d + 2 : (rf - gf) / d + 4;
    hue = Math.round(hue * 60); if (hue < 0) hue += 360;
    const sat = d ? Math.round(d / (1 - Math.abs(2 * l - 1)) * 100) : 0;
    return `rgb(${r}, ${g}, ${b}) /* hsl(${hue}, ${sat}%, ${Math.round(l * 100)}%) */`;
  }
  m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(t);
  if (m) return "#" + m.slice(1, 4).map((v) => Number(v).toString(16).padStart(2, "0")).join("");
  return null;
}
function ide2EpochConvert(text) {
  const t = text.trim();
  if (/^\d{10,13}$/.test(t)) return new Date(t.length === 10 ? Number(t) * 1000 : Number(t)).toISOString();
  const d = Date.parse(t);
  if (!Number.isNaN(d)) return String(Math.floor(d / 1000));
  return null;
}
function ide2Emmet(abbr) {
  const VOID = new Set(["br", "hr", "img", "input", "meta", "link"]);
  let pos = 0;
  const parseNode = () => {
    const m = /^[a-zA-Z][\w-]*/.exec(abbr.slice(pos));
    if (!m) throw new Error(`bad abbreviation at ${pos}`);
    pos += m[0].length;
    let id = "", classes = [], text = "", repeat = 1;
    while (pos < abbr.length && "#.[".includes(abbr[pos])) {
      const kind = abbr[pos++];
      const w = /^[\w$-]+/.exec(abbr.slice(pos));
      if (!w) throw new Error("missing name after " + kind);
      pos += w[0].length;
      if (kind === "#") id = w[0]; else classes.push(w[0]);
    }
    if (abbr[pos] === "{") { const end = abbr.indexOf("}", pos); if (end < 0) throw new Error("unclosed {"); text = abbr.slice(pos + 1, end); pos = end + 1; }
    if (abbr[pos] === "*") { const w = /^\d+/.exec(abbr.slice(pos + 1)); if (!w) throw new Error("bad repeat"); repeat = Number(w[0]); pos += 1 + w[0].length; }
    let children = [];
    if (abbr[pos] === ">") { pos++; children = parseSiblings(); }
    const render = (n) => {
      const attrs = `${id ? ` id="${id.replace(/\$/g, String(n))}"` : ""}${classes.length ? ` class="${classes.join(" ").replace(/\$/g, String(n))}"` : ""}`;
      const body = text.replace(/\$/g, String(n)) + children.map((c) => c(n)).join("");
      return VOID.has(m[0]) ? `<${m[0]}${attrs}>` : `<${m[0]}${attrs}>${body}</${m[0]}>`;
    };
    return (n) => Array.from({ length: repeat }, (_, i) => render(repeat > 1 ? i + 1 : n)).join("");
  };
  const parseSiblings = () => {
    const nodes = [parseNode()];
    while (abbr[pos] === "+") { pos++; nodes.push(parseNode()); }
    return nodes;
  };
  const nodes = parseSiblings();
  if (pos !== abbr.length) throw new Error(`trailing abbreviation at ${pos}`);
  return nodes.map((n) => n(1)).join("");
}
function ide2FunctionAt(src, caret) {
  const spans = ide2FunctionSpans(src).filter((f) => caret >= f.start && caret <= f.end);
  const line = src.slice(0, caret).split("\n").length - 1;
  const sym = ide2Outline(src).find((o) => o.line === line) || spans[spans.length - 1];
  if (!sym) return null;
  const text = i2Lines(src)[sym.line] || "";
  const params = (/\(([^)]*)\)/.exec(text)?.[1] || "").split(",").map((p) => p.trim().split(/[:=]/)[0].trim()).filter(Boolean);
  return { name: sym.name, line: sym.line, params, async: /\basync\b/.test(text) };
}
function ide2Jsdoc(src, caret) {
  const fn = ide2FunctionAt(src, caret);
  if (!fn) return null;
  const indent = (i2Lines(src)[fn.line].match(/^[ \t]*/) || [""])[0];
  const rows = [`${indent}/**`, `${indent} * ${fn.name} — TODO describe.`,
    ...fn.params.map((p) => `${indent} * @param {*} ${p} — TODO`),
    `${indent} * @returns {*} TODO`, `${indent} */`];
  const at = i2Lines(src).slice(0, fn.line).join("\n").length + (fn.line ? 1 : 0);
  return { text: src.slice(0, at) + rows.join("\n") + "\n" + src.slice(at), selStart: at, selEnd: at };
}
// Fixture argument for a generated test, derived from the parameter name.
function ide2FixtureArg(name) {
  const n = name.toLowerCase();
  if (/(?:^|[_$])(?:n|num|number|x|y|z|i|j|k|count|len|length|size|idx|index|age|qty|price|total|sum|value|val|b)$/.test(n)) return "1";
  if (/(?:^|[_$])(?:s|str|text|name|title|label|msg|message|path|url|key|desc|sep|prefix|suffix)$/.test(n)) return '"x"';
  if (/(?:^|[_$])(?:arr|list|items|entries|rows|args|values|xs)$/.test(n)) return "[]";
  if (/(?:^|[_$])(?:obj|options|opts|config|props|data|meta|ctx|context|map|dict)$/.test(n)) return "{}";
  if (/(?:^|[_$])(?:fn|func|callback|cb|handler|predicate|filter)$/.test(n)) return "() => {}";
  return "1";
}
// A generated test is real code or nothing: it calls the function with
// fixture arguments and locks the observed result as the expectation
// (characterization test). When the call cannot be run here — async,
// module-only source, throws on every fixture set — nothing is written;
// placeholder tests ("TODO assert …") are never produced.
function ide2TestStub(src, caret) {
  const fn = ide2FunctionAt(src, caret);
  if (!fn || fn.async) return null;
  const argSets = [
    fn.params.map(ide2FixtureArg),
    fn.params.map(() => "undefined"),
    fn.params.map(() => '""'),
    fn.params.map(() => "[]"),
    fn.params.map(() => "{}"),
  ];
  let lit = null, callArgs = null;
  for (const args of argSets) {
    let result, ran = false;
    try {
      const src2 = `${src}\n; return (${fn.name}(${args.join(", ")}));`;
      result = new Function(src2)();
      ran = true;
    } catch { /* try the next fixture set */ }
    if (!ran || result === undefined) continue;
    let json;
    try { json = JSON.stringify(result); } catch { continue; }
    if (typeof json !== "string") continue;
    if (typeof result === "number" && !Number.isFinite(result)) continue;
    lit = json; callArgs = args; break;
  }
  if (lit === null) return null;
  const argsText = callArgs.join(", ");
  return `\nDeno.test("${fn.name}: ${fn.name}(${argsText}) characterization", () => {\n  const result = ${fn.name}(${argsText});\n  const seen = JSON.stringify(result);\n  if (seen !== ${JSON.stringify(lit)}) throw new Error("${fn.name}(" + ${JSON.stringify(argsText)} + ") returned " + seen + ", expected " + ${JSON.stringify(lit)});\n});\n`;
}
function ide2SortObjectKeys(text) {
  const t = text.trim();
  try { return ide2JsonTransform(t, "sort"); } catch { /* JS literal below */ }
  const m = /^\{([\s\S]*)\}$/.exec(t);
  if (!m) throw new Error("select a JSON value or { ... } object literal");
  const entries = [];
  let depth = 0, cur = "", quote = "";
  for (const c of m[1]) {
    if (quote) { cur += c; if (c === quote) quote = ""; continue; }
    if ('"\'`'.includes(c)) quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    if (c === "," && depth === 0) { entries.push(cur); cur = ""; } else cur += c;
  }
  if (cur.trim()) entries.push(cur);
  const keyOf = (e) => (e.split(":")[0] || "").trim().replace(/^["']|["']$/g, "");
  return `{\n${entries.map((e) => e.trim()).filter(Boolean).sort((a, b) => keyOf(a).localeCompare(keyOf(b))).map((e) => `  ${e},`).join("\n")}\n}`;
}
globalThis.editorIde2Core = { ide2Outline, ide2Breadcrumbs, ide2Markers, ide2Hotspots, ide2DuplicateBlocks, ide2UnusedImports, ide2UnusedLocals, ide2MagicNumbers, ide2Complexity, ide2IdentifierCensus, ide2StringCensus, ide2SecretScan, ide2JsonTransform, ide2CsvToJson, ide2JsonToCsv, ide2HtmlEntities, ide2CaseExtra, ide2AlignAssignments, ide2NumberSequence, ide2ColorConvert, ide2EpochConvert, ide2Emmet, ide2Jsdoc, ide2TestStub, ide2SortObjectKeys, ide2FunctionSpans, ide2Imports };
