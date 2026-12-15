// IDE layer 4: pure transforms/reports/generators (no DOM), unit-tested in
// tests/editor_ide4_test.ts. Commands wiring lives in editor-ide-commands.js.
const i4Lines = (t) => String(t ?? "").split("\n");
const i4Pascal = (s) => String(s).replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase()).replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, "") || "Item";
const i4Camel = (s) => { const p = i4Pascal(s); return p[0].toLowerCase() + p.slice(1); };
const i4Fields = (spec) => i4Lines(spec).slice(1).map((l) => l.trim()).filter(Boolean).map((l) => {
  const [name, type = "string"] = l.split(/\s+/); return { name: i4Camel(name), type };
});

// ---- IDE features -------------------------------------------------------
function ide4QuoteLines(text) {
  return i4Lines(text).filter((l) => l.trim()).map((l) => JSON.stringify(l.trim())).join(",\n");
}
function ide4UnquoteLines(text) {
  return i4Lines(text).map((l) => {
    const m = l.trim().replace(/,$/, "").match(/^"((?:[^"\\]|\\.)*)"$/) || l.trim().replace(/,$/, "").match(/^'([^']*)'$/);
    if (!m) return l;
    try { return JSON.parse(`"${m[1].replace(/"/g, '\\"')}"`); } catch { return m[1]; }
  }).join("\n");
}
function ide4SortByLength(text) {
  return i4Lines(text).map((l, i) => [l, i]).sort((a, b) => a[0].length - b[0].length || a[1] - b[1]).map(([l]) => l).join("\n");
}
function ide4RotateLines(text) {
  const lines = i4Lines(text);
  return lines.length < 2 ? text : [lines[lines.length - 1], ...lines.slice(0, -1)].join("\n");
}
function ide4IndentBlock(text) {
  return i4Lines(text).map((l) => (l.trim() ? "  " + l : l)).join("\n");
}
function ide4OutdentBlock(text) {
  return i4Lines(text).map((l) => l.replace(/^(\t| {1,2})/, "")).join("\n");
}
function ide4CommentToggle(text) {
  const lines = i4Lines(text);
  const code = lines.filter((l) => l.trim());
  const uncomment = code.length > 0 && code.every((l) => /^\s*\/\//.test(l));
  return lines.map((l) => {
    if (!l.trim()) return l;
    return uncomment ? l.replace(/^(\s*)\/\/ ?/, "$1") : l.replace(/^(\s*)/, "$1// ");
  }).join("\n");
}
function ide4NumberStats(text) {
  const nums = [...String(text).matchAll(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)].map((m) => Number(m[0]));
  if (!nums.length) return ["(no numbers)"];
  const sum = nums.reduce((a, b) => a + b, 0);
  return [`count ${nums.length}`, `sum ${sum}`, `avg ${(sum / nums.length).toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`,
    `min ${Math.min(...nums)}`, `max ${Math.max(...nums)}`];
}
function ide4WordFrequency(text) {
  const counts = new Map();
  for (const w of String(text).toLowerCase().match(/[a-z][a-z0-9_-]*/g) || []) counts.set(w, (counts.get(w) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 40).map(([w, n]) => `${w} x${n}`);
}
function ide4CamelToSnake(text) {
  return String(text).replace(/\b[a-z][a-zA-Z0-9]*\b/g, (w) => w.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").toLowerCase());
}
function ide4SnakeToCamel(text) {
  return String(text).replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, (w) => w.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase()));
}
function ide4StripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
}
function ide4MarkdownToc(text) {
  const out = [];
  let inFence = false;
  for (const l of i4Lines(text)) {
    if (/^\s*```/.test(l)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = l.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (m) out.push(`${"  ".repeat(m[1].length - 1)}- [${m[2]}](#${m[2].toLowerCase().replace(/[^a-z0-9 ]/g, "").trim().replace(/\s+/g, "-")})`);
  }
  return out.length ? out : ["(no headings)"];
}

// ---- Code-generation fixes ----------------------------------------------
const IDE4_FIXES = {
  "indexof-includes": (t) => t
    .replace(/\b([A-Za-z_$][\w$.]*)\.indexOf\(([^()]+)\)\s*!==?\s*-1/g, "$1.includes($2)")
    .replace(/\b([A-Za-z_$][\w$.]*)\.indexOf\(([^()]+)\)\s*===?\s*-1/g, "!$1.includes($2)"),
  "object-assign-spread": (t) => t.replace(/Object\.assign\(\{\},\s*([A-Za-z_$][\w$.]*)\)/g, "{ ...$1 }"),
  "concat-spread": (t) => t.replace(/\b([A-Za-z_$][\w$]*)\.concat\(([A-Za-z_$][\w$]*)\)/g, "[...$1, ...$2]"),
  "hasownproperty": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\.hasOwnProperty\(([^()]+)\)/g, "Object.hasOwn($1, $2)"),
  "substr-slice": (t) => t.replace(/\.substr\(([^,()]+),\s*([^()]+)\)/g, ".slice($1, $1 + $2)"),
  "charat-at": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\.charAt\(([^()]+)\)/g, "($1.at($2) ?? \"\")"),
  "new-array-object": (t) => t.replace(/\bnew Array\(\)/g, "[]").replace(/\bnew Object\(\)/g, "{}"),
  "innerhtml-textcontent": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\.innerHTML\s*=\s*([A-Za-z_$][\w$.]*)\s*;/g, "$1.textContent = $2;"),
  "eval-json-parse": (t) => t.replace(/\beval\(\s*["']\(["']\s*\+\s*([A-Za-z_$][\w$.]*)\s*\+\s*["']\)["']\s*\)/g, "JSON.parse($1)"),
  "global-isnan": (t) => t.replace(/(?<![\w$.])isNaN\(/g, "Number.isNaN("),
  "date-gettime-now": (t) => t.replace(/\bnew Date\(\)\.getTime\(\)/g, "Date.now()"),
  "numeric-sort": (t) => t.replace(/(\[\s*-?[\d.,\s-]+\])\.sort\(\)/g, "$1.sort((a, b) => a - b)"),
  "void-zero-undefined": (t) => t.replace(/\bvoid 0\b/g, "undefined"),
  "delete-array-splice": (t) => t.replace(/\bdelete\s+([A-Za-z_$][\w$]*)\[([^\]]+)\]\s*;/g, "$1.splice($2, 1);"),
};
function ide4Fix(text, id) {
  const fn = IDE4_FIXES[id];
  if (!fn) throw new Error(`unknown fix ${id}`);
  const out = fn(String(text));
  return { text: out, changed: out !== String(text) };
}

// ---- Complex-app generators (parseable JS) -------------------------------
function ide4Gen(id, spec = "") {
  const name = i4Pascal((i4Lines(spec).find((l) => l.trim()) || "Item").trim());
  const fields = i4Fields(spec);
  switch (id) {
    case "memoize": return `export function memoize${name}(fn, { max = 256, key = (...a) => JSON.stringify(a) } = {}) {
  const cache = new Map();
  return (...args) => {
    const k = key(...args);
    if (cache.has(k)) { const v = cache.get(k); cache.delete(k); cache.set(k, v); return v; }
    const v = fn(...args);
    cache.set(k, v);
    if (cache.size > max) cache.delete(cache.keys().next().value);
    return v;
  };
}`;
    case "undo-stack": return `export function create${name}History(limit = 100) {
  const past = [], future = [];
  return {
    push(state) { past.push(state); if (past.length > limit) past.shift(); future.length = 0; },
    undo(current) { if (!past.length) return current; future.push(current); return past.pop(); },
    redo(current) { if (!future.length) return current; past.push(current); return future.pop(); },
    get canUndo() { return past.length > 0; },
    get canRedo() { return future.length > 0; },
  };
}`;
    case "observable": return `export function observable${name}(initial) {
  let value = initial;
  const subs = new Set();
  return {
    get: () => value,
    set(next) { if (Object.is(next, value)) return; const prev = value; value = next; for (const fn of [...subs]) fn(value, prev); },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
  };
}`;
    case "trie": return `export class ${name}Trie {
  #root = { kids: new Map(), end: false };
  insert(word) { let n = this.#root; for (const c of word) { if (!n.kids.has(c)) n.kids.set(c, { kids: new Map(), end: false }); n = n.kids.get(c); } n.end = true; }
  has(word) { let n = this.#root; for (const c of word) { n = n.kids.get(c); if (!n) return false; } return n.end; }
  complete(prefix, limit = 20) {
    let n = this.#root; for (const c of prefix) { n = n.kids.get(c); if (!n) return []; }
    const out = [], walk = (node, s) => { if (out.length >= limit) return; if (node.end) out.push(s); for (const [c, k] of node.kids) walk(k, s + c); };
    walk(n, prefix); return out;
  }
}`;
    case "lru-cache": return `export class ${name}Lru {
  #map = new Map();
  constructor(max = 128) { this.max = max; }
  get(key) { if (!this.#map.has(key)) return undefined; const v = this.#map.get(key); this.#map.delete(key); this.#map.set(key, v); return v; }
  set(key, value) { this.#map.delete(key); this.#map.set(key, value); if (this.#map.size > this.max) this.#map.delete(this.#map.keys().next().value); }
  get size() { return this.#map.size; }
}`;
    case "csv-parser": return `export function parse${name}Csv(text) {
  const rows = []; let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; }
    else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.some((c) => c !== "")).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}`;
    case "http-router": return `export function create${name}Router() {
  const routes = [];
  const add = (method) => (pattern, handler) => {
    const keys = [];
    const rx = new RegExp("^" + pattern.replace(/:[A-Za-z_]+/g, (m) => { keys.push(m.slice(1)); return "([^/]+)"; }) + "$");
    routes.push({ method, rx, keys, handler });
  };
  return {
    get: add("GET"), post: add("POST"), put: add("PUT"), delete: add("DELETE"),
    async handle(req) {
      const url = new URL(req.url);
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.rx);
        if (m) return r.handler(req, Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])));
      }
      return new Response("not found", { status: 404 });
    },
  };
}`;
    case "validator": return `export function validate${name}(input) {
  const errors = [];
  if (!input || typeof input !== "object") return { ok: false, errors: ["expected object"] };
${fields.map((f) => `  if (typeof input.${f.name} !== "${f.type === "number" || f.type === "boolean" ? f.type : "string"}") errors.push("${f.name} must be ${f.type}");`).join("\n") || `  if (!("name" in input)) errors.push("name is required");`}
  return errors.length ? { ok: false, errors } : { ok: true, value: input };
}`;
    case "worker-pool": return `export function create${name}Pool(size, run) {
  const queue = []; let active = 0;
  const pump = () => {
    while (active < size && queue.length) {
      const job = queue.shift(); active++;
      Promise.resolve().then(() => run(job.input)).then(job.resolve, job.reject)
        .finally(() => { active--; pump(); });
    }
  };
  return { submit: (input) => new Promise((resolve, reject) => { queue.push({ input, resolve, reject }); pump(); }),
    get pending() { return queue.length; }, get active() { return active; } };
}`;
    case "diff-lines": return `export function diff${name}Lines(a, b) {
  const A = String(a).split("\\n"), B = String(b).split("\\n");
  const dp = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--)
    dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < A.length && j < B.length) {
    if (A[i] === B[j]) { out.push("  " + A[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push("- " + A[i++]);
    else out.push("+ " + B[j++]);
  }
  while (i < A.length) out.push("- " + A[i++]);
  while (j < B.length) out.push("+ " + B[j++]);
  return out.join("\\n");
}`;
    case "env-loader": return `export function load${name}Env(env = process.env) {
  const missing = [];
  const need = (key, fallback) => { const v = env[key] ?? fallback; if (v === undefined) missing.push(key); return v; };
  const config = {
${(fields.length ? fields : [{ name: "port", type: "number" }, { name: "databaseUrl", type: "string" }]).map((f) => {
    const key = f.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
    return f.type === "number" ? `    ${f.name}: Number(need("${key}", "0")),`
      : f.type === "boolean" ? `    ${f.name}: need("${key}", "false") === "true",`
      : `    ${f.name}: need("${key}"),`;
  }).join("\n")}
  };
  if (missing.length) throw new Error("missing env: " + missing.join(", "));
  return Object.freeze(config);
}`;
    case "binary-search": return `export function search${name}(sorted, target, cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0) {
  let lo = 0, hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, c = cmp(sorted[mid], target);
    if (c === 0) return mid;
    if (c < 0) lo = mid + 1; else hi = mid - 1;
  }
  return -lo - 1; // insertion point encoded, like Java binarySearch
}`;
    default: throw new Error(`unknown generator ${id}`);
  }
}

const IDE4_CATALOG = {
  ide: [
    ["IDE: Quote lines as JSON list", "ide4QuoteLines", "transform"],
    ["IDE: Unquote lines", "ide4UnquoteLines", "transform"],
    ["IDE: Sort lines by length", "ide4SortByLength", "transform"],
    ["IDE: Rotate lines (last to top)", "ide4RotateLines", "transform"],
    ["IDE: Indent block", "ide4IndentBlock", "transform"],
    ["IDE: Outdent block", "ide4OutdentBlock", "transform"],
    ["IDE: Toggle // comments", "ide4CommentToggle", "transform"],
    ["IDE: Number stats in selection", "ide4NumberStats", "report"],
    ["IDE: Word frequency", "ide4WordFrequency", "report"],
    ["IDE: camelCase identifiers to snake_case", "ide4CamelToSnake", "transform"],
    ["IDE: snake_case identifiers to camelCase", "ide4SnakeToCamel", "transform"],
    ["IDE: Strip ANSI escape codes", "ide4StripAnsi", "transform"],
    ["IDE: Markdown table of contents", "ide4MarkdownToc", "report"],
  ],
  fix: Object.keys(IDE4_FIXES).map((id) => [`Fix generated: ${id.replace(/-/g, " ")}`, id]),
  gen: ["memoize", "undo-stack", "observable", "trie", "lru-cache", "csv-parser",
    "http-router", "validator", "worker-pool", "diff-lines", "env-loader", "binary-search"]
    .map((id) => [`Complex app: ${id.replace(/-/g, " ")}`, id]),
};

globalThis.editorIde4Core = {
  ide4QuoteLines, ide4UnquoteLines, ide4SortByLength, ide4RotateLines,
  ide4IndentBlock, ide4OutdentBlock, ide4CommentToggle, ide4NumberStats,
  ide4WordFrequency, ide4CamelToSnake, ide4SnakeToCamel, ide4StripAnsi,
  ide4MarkdownToc, ide4Fix, ide4Gen, IDE4_CATALOG,
};
