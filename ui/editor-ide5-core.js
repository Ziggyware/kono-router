// IDE layer 5: pure transforms/reports/generators (no DOM), unit-tested in
// tests/editor_ide5_test.ts. Commands wiring lives in editor-ide-commands.js.
const i5Lines = (t) => String(t ?? "").split("\n");
const i5Pascal = (s) => String(s).replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase())
  .replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, "") || "Item";
const i5Camel = (s) => { const p = i5Pascal(s); return p[0].toLowerCase() + p.slice(1); };
const i5Words = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, "$1 $2")
  .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(/[^a-zA-Z0-9]+/).filter(Boolean);

// ---- IDE features (20) ----------------------------------------------------
function ide5NaturalSort(text) {
  return i5Lines(text).map((l, i) => [l, i])
    .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }) || a[1] - b[1])
    .map(([l]) => l).join("\n");
}
function ide5SortByLastWord(text) {
  const key = (l) => (l.trim().split(/\s+/).pop() || "").toLowerCase();
  return i5Lines(text).map((l, i) => [l, i])
    .sort((a, b) => key(a[0]).localeCompare(key(b[0])) || a[1] - b[1]).map(([l]) => l).join("\n");
}
function ide5CollapseSpaces(text) {
  return i5Lines(text).map((l) => l.replace(/^(\s*)/, "$1").replace(/(\S)[ \t]{2,}/g, "$1 ")).join("\n");
}
function ide5TrimLines(text) { return i5Lines(text).map((l) => l.trim()).join("\n"); }
function ide5BlockquoteToggle(text) {
  const lines = i5Lines(text);
  const quoted = lines.filter((l) => l.trim()).every((l) => /^\s*>/.test(l));
  return lines.map((l) => quoted ? l.replace(/^\s*> ?/, "") : (l.trim() ? `> ${l}` : l)).join("\n");
}
function ide5LinesToCsvRow(text) {
  return i5Lines(text).filter((l) => l.trim()).map((l) => {
    const v = l.trim();
    return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  }).join(",");
}
function ide5CsvRowToLines(text) {
  const out = []; let cur = "", inQ = false;
  const s = String(text).trim();
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"' && s[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') inQ = false;
      else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out.join("\n");
}
function ide5ExtractNumbers(text) {
  const nums = [...String(text).matchAll(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)].map((m) => m[0]);
  return nums.length ? nums : ["(no numbers)"];
}
function ide5ExtractColors(text) {
  const seen = new Set();
  for (const m of String(text).matchAll(/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g)) {
    seen.add(m[0].toLowerCase());
  }
  return seen.size ? [...seen] : ["(no colors)"];
}
function ide5FunctionNames(text) {
  const out = [];
  i5Lines(text).forEach((l, i) => {
    const m = l.match(/\bfunction\s+([A-Za-z_$][\w$]*)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/) ||
      l.match(/^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/);
    if (m) out.push(`${i + 1}: ${m[1] || m[2]}`);
  });
  return out.length ? out : ["(no functions)"];
}
function ide5BracketBalance(text) {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const closers = new Set(Object.values(pairs));
  const stack = []; const out = [];
  let inStr = null, esc = false;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (esc) { esc = false; continue; }
    if (c === "\\" && inStr) { esc = true; continue; }
    if (inStr) { if (c === inStr) inStr = null; continue; }
    if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
    if (pairs[c]) stack.push(c);
    else if (closers.has(c)) {
      const top = stack.pop();
      if (!top || pairs[top] !== c) out.push(`mismatch at ${i}: ${c}`);
    }
  }
  for (const c of stack) out.push(`unclosed ${c} (needs ${pairs[c]})`);
  return out.length ? out : ["balanced () [] {}"];
}
function ide5IndentHistogram(text) {
  const counts = new Map();
  for (const l of i5Lines(text)) {
    if (!l.trim()) continue;
    const indent = l.match(/^[ \t]*/)[0].replace(/\t/g, "    ").length;
    counts.set(indent, (counts.get(indent) || 0) + 1);
  }
  return [...counts].sort((a, b) => a[0] - b[0]).map(([n, c]) => `indent ${n}: ${c} line${c === 1 ? "" : "s"}`);
}
function ide5LongestLines(text) {
  return i5Lines(text).map((l, i) => [l.length, i + 1, l.trim().slice(0, 60)])
    .sort((a, b) => b[0] - a[0] || a[1] - b[1]).slice(0, 10)
    .map(([len, line, head]) => `line ${line}: ${len} chars ${head}`);
}
function ide5DuplicateWords(text) {
  const counts = new Map();
  for (const w of String(text).toLowerCase().match(/[a-z][a-z0-9_-]*/g) || []) {
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  const dup = [...counts].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return dup.length ? dup.map(([w, n]) => `${w} x${n}`) : ["(no duplicate words)"];
}
function ide5UrlParts(text) {
  const m = String(text).match(/https?:\/\/[^\s"'<>)]+/);
  if (!m) return ["(no url)"];
  const parts = m[0].match(/^(https?:)\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?(#.*)?$/);
  if (!parts) return ["(invalid url)"];
  const out = [`protocol ${parts[1]}`, `host ${parts[2]}`, `path ${parts[3] || "/"}`];
  for (const pair of (parts[4] || "").split("&").filter(Boolean)) {
    const eqAt = pair.indexOf("=");
    out.push(eqAt < 0 ? `query ${pair}=` : `query ${pair.slice(0, eqAt)}=${pair.slice(eqAt + 1)}`);
  }
  if (parts[5]) out.push(`hash ${parts[5]}`);
  return out;
}
function ide5SemverBump(text, part = "patch") {
  return String(text).replace(/(?<![\d.])(\d+)\.(\d+)\.(\d+)(?![\d.])/, (_, a, b, c) => {
    const [x, y, z] = [Number(a), Number(b), Number(c)];
    if (part === "major") return `${x + 1}.0.0`;
    if (part === "minor") return `${x}.${y + 1}.0`;
    return `${x}.${y}.${z + 1}`;
  });
}
function ide5KebabIdentifiers(text) {
  return String(text).replace(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*\b/g,
    (w) => i5Words(w).map((p) => p.toLowerCase()).join("-"));
}
const I5_KEYWORDS = new Set(["const", "let", "var", "function", "return", "if", "else",
  "for", "while", "new", "class", "extends", "import", "from", "export", "default",
  "await", "async", "typeof", "instanceof", "in", "of", "true", "false", "null", "undefined"]);
function ide5ScreamingIdentifiers(text) {
  return String(text).replace(/\b[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*\b/g,
    (w) => I5_KEYWORDS.has(w) ? w : i5Words(w).map((p) => p.toUpperCase()).join("_"));
}
function ide5StripMarkdown(text) {
  return i5Lines(text).map((l) => l
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/^\s*>\s?/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(\*|_)(.+?)\1/g, "$2")
    .replace(/`([^`]+)`/g, "$1")).join("\n");
}
function ide5LinkifyUrls(text) {
  return String(text).replace(/(?<![(\["'])\bhttps?:\/\/[^\s<>"')\]]+/g, (u) => {
    const host = u.match(/^https?:\/\/([^/?#]+)/)?.[1];
    return host ? `[${host}](${u})` : u;
  });
}
function ide5JsonLinesToArray(text) {
  const rows = i5Lines(text).filter((l) => l.trim()).map((l) => JSON.parse(l));
  return JSON.stringify(rows, null, 2);
}
function ide5ArrayToJsonLines(text) {
  const v = JSON.parse(String(text));
  if (!Array.isArray(v)) throw new Error("selection is not a JSON array");
  return v.map((row) => JSON.stringify(row)).join("\n");
}
function ide5CodeFenceToggle(text) {
  const lines = i5Lines(text);
  if (lines.length >= 2 && /^```/.test(lines[0]) && /^```\s*$/.test(lines[lines.length - 1])) {
    return lines.slice(1, -1).join("\n");
  }
  return "```\n" + String(text).replace(/\n$/, "") + "\n```";
}

// ---- Code-generation fixes (20) -------------------------------------------
const IDE5_FIXES = {
  "math-pow-exponent": (t) => t.replace(/\bMath\.pow\(([^,()]+),\s*([^()]+)\)/g, "($1 ** $2)"),
  "structured-clone": (t) => t.replace(/\bJSON\.parse\(JSON\.stringify\(([^()]+)\)\)/g, "structuredClone($1)"),
  "last-element-at": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\[\1\.length\s*-\s*1\]/g, "$1.at(-1)"),
  "slice-copy-spread": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\.slice\((?:0)?\)/g, "[...$1]"),
  "indexof-gte-includes": (t) => t
    .replace(/\b([A-Za-z_$][\w$.]*)\.indexOf\(([^()]+)\)\s*>=\s*0/g, "$1.includes($2)")
    .replace(/\b([A-Za-z_$][\w$.]*)\.indexOf\(([^()]+)\)\s*>\s*-1/g, "$1.includes($2)")
    .replace(/\b([A-Za-z_$][\w$.]*)\.indexOf\(([^()]+)\)\s*<\s*0/g, "!$1.includes($2)"),
  "typeof-undefined": (t) => t.replace(/\btypeof\s+([A-Za-z_$][\w$]*)\s*===?\s*["']undefined["']/g, "$1 === undefined"),
  "not-equal-negation": (t) => t
    .replace(/!\(\s*([^()]+?)\s*===\s*([^()]+?)\s*\)/g, "$1 !== $2")
    .replace(/!\(\s*([^()]+?)\s*!==\s*([^()]+?)\s*\)/g, "$1 === $2"),
  "boolean-literal-compare": (t) => t
    .replace(/\b([A-Za-z_$][\w$.]*)\s*===\s*true\b/g, "$1")
    .replace(/\b([A-Za-z_$][\w$.]*)\s*===\s*false\b/g, "!$1"),
  "null-undefined-pair": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\s*!==\s*null\s*&&\s*\1\s*!==\s*undefined\b/g, "$1 != null"),
  "self-ternary-or": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\s*\?\s*\1\s*:\s*/g, "$1 || "),
  "replace-all-literal": (t) => t.replace(/\.replace\(\/([A-Za-z0-9 _-]+)\/g,\s*(["'][^"']*["'])\)/g,
    (_, literal, replacement) => `.replaceAll(${JSON.stringify(literal)}, ${replacement})`),
  "split-reverse-join": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\.split\(["']["']\)\.reverse\(\)\.join\(["']["']\)/g,
    "[...$1].reverse().join(\"\")"),
  "math-apply-spread": (t) => t.replace(/\bMath\.(max|min)\.apply\(null,\s*([^()]+)\)/g, "Math.$1(...$2)"),
  "arguments-spread": (t) => t.replace(/\bArray\.prototype\.slice\.call\(arguments\)/g, "[...arguments]"),
  "double-tilde-trunc": (t) => t.replace(/~~\s*([A-Za-z_$][\w$.]*)/g, "Math.trunc($1)"),
  "bitwise-or-zero-trunc": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\s*\|\s*0\b/g, "Math.trunc($1)"),
  "empty-string-concat": (t) => t
    .replace(/(?<![\w$.])""\s*\+\s*([A-Za-z_$][\w$.]*)/g, "String($1)")
    .replace(/\b([A-Za-z_$][\w$.]*)\s*\+\s*""/g, "String($1)"),
  "global-isfinite": (t) => t.replace(/(?<![\w$.])isFinite\(/g, "Number.isFinite("),
  "escape-uri-component": (t) => t
    .replace(/(?<![\w$.])escape\(/g, "encodeURIComponent(")
    .replace(/(?<![\w$.])unescape\(/g, "decodeURIComponent("),
  "class-name-append": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\.className\s*\+=\s*["']\s*([A-Za-z0-9_-]+)["']\s*;/g,
    "$1.classList.add(\"$2\");"),
  "innerhtml-append": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\.innerHTML\s*\+=\s*([^;]+);/g,
    "$1.insertAdjacentHTML(\"beforeend\", $2);"),
  "get-element-by-id": (t) => t.replace(/\bdocument\.getElementById\((["'][A-Za-z][\w-]*["'])\)/g,
    "document.querySelector(\"#\" + $1)"),
  "set-timeout-zero-microtask": (t) => t.replace(/\bsetTimeout\(\s*([A-Za-z_$][\w$.]*)\s*,\s*0\s*\)/g,
    "queueMicrotask($1)"),
  "await-promise-resolve": (t) => t.replace(/\bawait\s+Promise\.resolve\(([^()]*)\)/g, "$1"),
  "object-assign-multi-spread": (t) => t.replace(
    /\bObject\.assign\(\{\},\s*([A-Za-z_$][\w$.]*),\s*([A-Za-z_$][\w$.]*)\)/g, "{ ...$1, ...$2 }"),
};
function ide5Fix(text, id) {
  const fn = IDE5_FIXES[id];
  if (!fn) throw new Error(`unknown fix ${id}`);
  const out = fn(String(text));
  return { text: out, changed: out !== String(text) };
}

// ---- Complex-app generators (20, parseable JS) ----------------------------
function ide5Gen(id, spec = "") {
  const name = i5Pascal((i5Lines(spec).find((l) => l.trim()) || "Item").trim());
  const camel = i5Camel(name);
  switch (id) {
    case "debounce": return `export function debounce${name}(fn, waitMs = 200) {
  let timer = null, lastArgs = null, lastThis = null;
  const debounced = function (...args) {
    lastArgs = args; lastThis = this;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn.apply(lastThis, lastArgs); }, waitMs);
  };
  debounced.cancel = () => { clearTimeout(timer); timer = null; };
  debounced.flush = () => { if (timer) { debounced.cancel(); fn.apply(lastThis, lastArgs); } };
  return debounced;
}`;
    case "throttle": return `export function throttle${name}(fn, waitMs = 200) {
  let last = 0, timer = null, pending = null;
  return function (...args) {
    const now = Date.now(), remaining = waitMs - (now - last);
    if (remaining <= 0) { last = now; fn.apply(this, args); return; }
    pending = [this, args];
    if (!timer) timer = setTimeout(() => {
      timer = null; last = Date.now();
      if (pending) { const [ctx, a] = pending; pending = null; fn.apply(ctx, a); }
    }, remaining);
  };
}`;
    case "priority-queue": return `export class ${name}PriorityQueue {
  #heap = [];
  get size() { return this.#heap.length; }
  push(value, priority = 0) {
    const h = this.#heap; h.push({ value, priority });
    let i = h.length - 1;
    while (i > 0) { const p = (i - 1) >> 1;
      if (h[p].priority <= h[i].priority) break;
      [h[p], h[i]] = [h[i], h[p]]; i = p; }
    return this;
  }
  pop() {
    const h = this.#heap; if (!h.length) return undefined;
    const top = h[0].value, last = h.pop();
    if (h.length) { h[0] = last; let i = 0;
      for (;;) { const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < h.length && h[l].priority < h[m].priority) m = l;
        if (r < h.length && h[r].priority < h[m].priority) m = r;
        if (m === i) break;
        [h[m], h[i]] = [h[i], h[m]]; i = m; } }
    return top;
  }
  peek() { return this.#heap[0]?.value; }
}`;
    case "ring-buffer": return `export class ${name}RingBuffer {
  #buf; #head = 0; #size = 0;
  constructor(capacity = 128) { this.#buf = new Array(Math.max(1, capacity)); }
  get size() { return this.#size; }
  get capacity() { return this.#buf.length; }
  push(value) {
    const cap = this.#buf.length;
    if (this.#size < cap) { this.#buf[(this.#head + this.#size) % cap] = value; this.#size++; }
    else { this.#buf[this.#head] = value; this.#head = (this.#head + 1) % cap; }
    return this;
  }
  toArray() { const cap = this.#buf.length, out = [];
    for (let i = 0; i < this.#size; i++) out.push(this.#buf[(this.#head + i) % cap]);
    return out; }
}`;
    case "union-find": return `export class ${name}UnionFind {
  #parent = new Map(); #rank = new Map();
  find(x) {
    if (!this.#parent.has(x)) { this.#parent.set(x, x); this.#rank.set(x, 0); return x; }
    const p = this.#parent.get(x);
    if (p === x) return x;
    const root = this.find(p); this.#parent.set(x, root); return root;
  }
  union(a, b) {
    const ra = this.find(a), rb = this.find(b);
    if (ra === rb) return false;
    const ka = this.#rank.get(ra), kb = this.#rank.get(rb);
    if (ka < kb) this.#parent.set(ra, rb);
    else { this.#parent.set(rb, ra); if (ka === kb) this.#rank.set(ra, ka + 1); }
    return true;
  }
  connected(a, b) { return this.find(a) === this.find(b); }
}`;
    case "graph-bfs": return `export function bfs${name}(graph, start) {
  const seen = new Set([start]), order = [], queue = [start];
  while (queue.length) {
    const node = queue.shift(); order.push(node);
    for (const next of graph[node] || []) {
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return order;
}`;
    case "topo-sort": return `export function topoSort${name}(graph) {
  const indegree = new Map(), nodes = new Set();
  for (const [node, deps] of Object.entries(graph)) {
    nodes.add(node);
    for (const d of deps) { nodes.add(d); indegree.set(node, (indegree.get(node) || 0) + 1); }
    if (!indegree.has(node)) indegree.set(node, indegree.get(node) || 0);
  }
  const queue = [...nodes].filter((n) => !indegree.get(n)).sort();
  const order = [];
  while (queue.length) {
    const node = queue.shift(); order.push(node);
    for (const [other, deps] of Object.entries(graph)) {
      if (deps.includes(node)) {
        indegree.set(other, indegree.get(other) - 1);
        if (indegree.get(other) === 0) queue.push(other);
      }
    }
    queue.sort();
  }
  if (order.length !== nodes.size) throw new Error("cycle detected");
  return order;
}`;
    case "levenshtein": return `export function levenshtein${name}(a, b) {
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}`;
    case "deep-equal": return `export function deepEqual${name}(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && deepEqual${name}(a[k], b[k]));
}`;
    case "flatten-object": return `export function flatten${name}(obj, prefix = "", out = {}) {
  for (const [key, value] of Object.entries(obj ?? {})) {
    const path = prefix ? prefix + "." + key : key;
    if (value && typeof value === "object" && !Array.isArray(value)) flatten${name}(value, path, out);
    else out[path] = value;
  }
  return out;
}`;
    case "group-by": return `export function group${name}By(items, keyFn) {
  const groups = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}`;
    case "chunk": return `export function chunk${name}(items, size = 10) {
  if (!Number.isInteger(size) || size < 1) throw new Error("size must be a positive integer");
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}`;
    case "zip": return `export function zip${name}(...arrays) {
  const len = Math.min(...arrays.map((a) => a.length));
  return Array.from({ length: len }, (_, i) => arrays.map((a) => a[i]));
}`;
    case "curry": return `export function curry${name}(fn) {
  return function curried(...args) {
    if (args.length >= fn.length) return fn(...args);
    return (...rest) => curried(...args, ...rest);
  };
}`;
    case "pipe": return `export function pipe${name}(...fns) {
  return (input) => fns.reduce((value, fn) => fn(value), input);
}
export function compose${name}(...fns) {
  return (input) => fns.reduceRight((value, fn) => fn(value), input);
}`;
    case "semaphore": return `export class ${name}Semaphore {
  #permits; #waiters = [];
  constructor(permits = 1) { this.#permits = Math.max(1, permits); }
  async acquire() {
    if (this.#permits > 0) { this.#permits--; return; }
    await new Promise((resolve) => this.#waiters.push(resolve));
  }
  release() {
    const next = this.#waiters.shift();
    if (next) next(); else this.#permits++;
  }
  async run(fn) {
    await this.acquire();
    try { return await fn(); } finally { this.release(); }
  }
}`;
    case "bloom-filter": return `export class ${name}BloomFilter {
  #bits; #hashes;
  constructor(size = 1024, hashes = 4) { this.#bits = new Uint8Array(size); this.#hashes = hashes; }
  #positions(value) {
    const s = String(value), out = [];
    let h1 = 2166136261, h2 = 5381;
    for (let i = 0; i < s.length; i++) {
      h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619);
      h2 = Math.imul(h2, 33) ^ s.charCodeAt(i);
    }
    for (let i = 0; i < this.#hashes; i++) out.push(Math.abs(h1 + i * h2) % this.#bits.length);
    return out;
  }
  add(value) { for (const p of this.#positions(value)) this.#bits[p] = 1; return this; }
  has(value) { return this.#positions(value).every((p) => this.#bits[p] === 1); }
}`;
    case "slug-id": return `export function ${camel}SlugId(text, suffixLength = 6) {
  const slug = String(text).toLowerCase().normalize("NFKD")
    .replace(/[\\u0300-\\u036f]/g, "").replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 48) || "${camel}";
  const suffix = Math.random().toString(36).slice(2, 2 + suffixLength).padEnd(suffixLength, "0");
  return slug + "-" + suffix;
}`;
    case "retry-queue": return `export class ${name}RetryQueue {
  #queue = []; #running = false;
  constructor(handler, { maxAttempts = 3, baseDelayMs = 100 } = {}) {
    this.handler = handler; this.maxAttempts = maxAttempts; this.baseDelayMs = baseDelayMs;
  }
  get size() { return this.#queue.length; }
  push(job) { this.#queue.push({ job, attempts: 0 }); this.#pump(); return this; }
  async #pump() {
    if (this.#running) return;
    this.#running = true;
    while (this.#queue.length) {
      const entry = this.#queue[0];
      try { await this.handler(entry.job); this.#queue.shift(); }
      catch (err) {
        entry.attempts++;
        if (entry.attempts >= this.maxAttempts) { this.#queue.shift(); entry.error = err; }
        else await new Promise((r) => setTimeout(r, this.baseDelayMs * 2 ** entry.attempts));
      }
    }
    this.#running = false;
  }
}`;
    case "finite-automaton": return `export function create${name}Machine(transitions, initial) {
  let state = initial;
  const listeners = new Set();
  return {
    get state() { return state; },
    can(event) { return Boolean(transitions[state]?.[event]); },
    send(event) {
      const next = transitions[state]?.[event];
      if (!next) return false;
      const from = state; state = next;
      for (const fn of listeners) fn({ from, to: next, event });
      return true;
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}`;
    default: throw new Error(`unknown generator ${id}`);
  }
}

const IDE5_CATALOG = {
  ide: [
    ["IDE: Natural sort lines (file2 before file10)", "ide5NaturalSort", "transform"],
    ["IDE: Sort lines by last word", "ide5SortByLastWord", "transform"],
    ["IDE: Collapse repeated spaces", "ide5CollapseSpaces", "transform"],
    ["IDE: Trim every line", "ide5TrimLines", "transform"],
    ["IDE: Toggle blockquote prefix", "ide5BlockquoteToggle", "transform"],
    ["IDE: Lines to CSV row", "ide5LinesToCsvRow", "transform"],
    ["IDE: CSV row to lines", "ide5CsvRowToLines", "transform"],
    ["IDE: Extract numbers", "ide5ExtractNumbers", "report"],
    ["IDE: Extract colors", "ide5ExtractColors", "report"],
    ["IDE: Function names with lines", "ide5FunctionNames", "report"],
    ["IDE: Bracket balance audit", "ide5BracketBalance", "report"],
    ["IDE: Indent histogram", "ide5IndentHistogram", "report"],
    ["IDE: Longest lines", "ide5LongestLines", "report"],
    ["IDE: Duplicate words", "ide5DuplicateWords", "report"],
    ["IDE: URL parts", "ide5UrlParts", "report"],
    ["IDE: Bump semver patch", "ide5SemverBump", "transform"],
    ["IDE: Identifiers to kebab-case", "ide5KebabIdentifiers", "transform"],
    ["IDE: Identifiers to SCREAMING_CASE", "ide5ScreamingIdentifiers", "transform"],
    ["IDE: Strip markdown formatting", "ide5StripMarkdown", "transform"],
    ["IDE: Linkify bare URLs (markdown)", "ide5LinkifyUrls", "transform"],
    ["IDE: JSON lines to array", "ide5JsonLinesToArray", "transform"],
    ["IDE: JSON array to JSON lines", "ide5ArrayToJsonLines", "transform"],
    ["IDE: Toggle code fence", "ide5CodeFenceToggle", "transform"],
  ],
  fix: Object.keys(IDE5_FIXES).map((id) => [`Fix generated: ${id.replace(/-/g, " ")}`, id]),
  gen: ["debounce", "throttle", "priority-queue", "ring-buffer", "union-find",
    "graph-bfs", "topo-sort", "levenshtein", "deep-equal", "flatten-object",
    "group-by", "chunk", "zip", "curry", "pipe", "semaphore", "bloom-filter",
    "slug-id", "retry-queue", "finite-automaton"]
    .map((id) => [`Complex app: ${id.replace(/-/g, " ")}`, id]),
};

globalThis.editorIde5Core = {
  ide5NaturalSort, ide5SortByLastWord, ide5CollapseSpaces, ide5TrimLines,
  ide5BlockquoteToggle, ide5LinesToCsvRow, ide5CsvRowToLines, ide5ExtractNumbers,
  ide5ExtractColors, ide5FunctionNames, ide5BracketBalance, ide5IndentHistogram,
  ide5LongestLines, ide5DuplicateWords, ide5UrlParts, ide5SemverBump,
  ide5KebabIdentifiers, ide5ScreamingIdentifiers, ide5StripMarkdown,
  ide5LinkifyUrls, ide5JsonLinesToArray, ide5ArrayToJsonLines, ide5CodeFenceToggle,
  ide5Fix, ide5Gen, IDE5_CATALOG,
};
