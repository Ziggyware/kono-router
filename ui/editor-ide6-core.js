// IDE layer 6: pure transforms/reports/generators (no DOM), unit-tested in
// tests/editor_ide6_test.ts. Commands wiring lives in editor-ide-commands.js.
const i6Lines = (t) => String(t ?? "").split("\n");
const i6Pascal = (s) => String(s).replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase())
  .replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, "") || "Item";
const i6Camel = (s) => { const p = i6Pascal(s); return p[0].toLowerCase() + p.slice(1); };

// ---- IDE features (20) ----------------------------------------------------
function ide6ShuffleLines(text, seed = 42) {
  const lines = i6Lines(text); let state = seed >>> 0 || 1;
  const rand = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let i = lines.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1)); [lines[i], lines[j]] = [lines[j], lines[i]];
  }
  return lines.join("\n");
}
function ide6SortByColumn(text, col = 2) {
  const key = (l) => (l.trim().split(/\s+/)[col - 1] || "").toLowerCase();
  return i6Lines(text).map((l, i) => [l, i])
    .sort((a, b) => key(a[0]).localeCompare(key(b[0]), undefined, { numeric: true }) || a[1] - b[1])
    .map(([l]) => l).join("\n");
}
function ide6DedupeKeepLast(text) {
  const seen = new Set(), out = [];
  for (const l of [...i6Lines(text)].reverse()) {
    if (!seen.has(l)) { seen.add(l); out.push(l); }
  }
  return out.reverse().join("\n");
}
function ide6WrapSelectionHtml(text, tag = "div") {
  const safe = /^[a-z][a-z0-9-]*$/i.test(tag) ? tag.toLowerCase() : "div";
  const body = i6Lines(text).map((l) => l ? `  ${l}` : l).join("\n");
  return `<${safe}>\n${body}\n</${safe}>`;
}
function ide6NumberedList(text) {
  let n = 0;
  return i6Lines(text).map((l) => l.trim() ? `${++n}. ${l.trim()}` : l).join("\n");
}
function ide6CheckboxList(text) {
  return i6Lines(text).map((l) => {
    if (!l.trim()) return l;
    const m = l.match(/^(\s*)- \[([ xX])\]\s*(.*)$/);
    if (m) return `${m[1]}- [${m[2].toLowerCase() === "x" ? " " : "x"}] ${m[3]}`;
    return `- [ ] ${l.trim()}`;
  }).join("\n");
}
function ide6TitleCaseLines(text) {
  const small = new Set(["a", "an", "the", "and", "or", "of", "to", "in", "on", "for"]);
  return i6Lines(text).map((l) => l.toLowerCase().replace(/[a-z][a-z']*/g, (w, off) =>
    off > 0 && small.has(w) ? w : w[0].toUpperCase() + w.slice(1))).join("\n");
}
function ide6SentenceCase(text) {
  return String(text).toLowerCase().replace(/(^\s*[a-z]|[.!?]\s+[a-z])/g,
    (m) => m.toUpperCase());
}
function ide6ExtractEmails(text) {
  const seen = [...new Set(String(text).match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) || [])];
  return seen.length ? seen : ["(no emails)"];
}
function ide6ExtractIps(text) {
  const seen = [...new Set((String(text).match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || [])
    .filter((ip) => ip.split(".").every((o) => Number(o) <= 255)))];
  return seen.length ? seen : ["(no ipv4 addresses)"];
}
function ide6EnvToJson(text) {
  const obj = {};
  for (const l of i6Lines(text)) {
    const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m) obj[m[1]] = m[2].replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  }
  return JSON.stringify(obj, null, 2);
}
function ide6JsonToEnv(text) {
  const obj = JSON.parse(text);
  return Object.entries(obj).map(([k, v]) =>
    `${k}=${typeof v === "string" && !/[\s#"']/.test(v) ? v : JSON.stringify(v)}`).join("\n");
}
function ide6QueryStringToJson(text) {
  const qs = String(text).trim().replace(/^\?/, "").split("#")[0];
  const obj = {};
  for (const [k, v] of new URLSearchParams(qs)) {
    if (k in obj) obj[k] = [].concat(obj[k], v); else obj[k] = v;
  }
  return JSON.stringify(obj, null, 2);
}
function ide6JsonToQueryString(text) {
  const obj = JSON.parse(text), params = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) {
    for (const item of [].concat(v)) params.append(k, String(item));
  }
  return params.toString();
}
function ide6HexToRgb(text) {
  return String(text).replace(/#([0-9a-fA-F]{6})\b/g, (_, h) => {
    const n = parseInt(h, 16);
    return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
  }).replace(/#([0-9a-fA-F]{3})\b/g, (_, h) =>
    `rgb(${[...h].map((c) => parseInt(c + c, 16)).join(", ")})`);
}
function ide6RgbToHex(text) {
  return String(text).replace(/rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)/g,
    (_, r, g, b) => "#" + [r, g, b].map((v) =>
      Math.min(255, Number(v)).toString(16).padStart(2, "0")).join(""));
}
function ide6BytesHuman(text) {
  const m = String(text).match(/-?\d+(?:\.\d+)?/);
  if (!m) return ["(no byte count)"];
  let n = Number(m[0]); const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let u = 0;
  while (Math.abs(n) >= 1024 && u < units.length - 1) { n /= 1024; u++; }
  return [`${m[0]} bytes = ${u === 0 ? n : n.toFixed(2)} ${units[u]}`];
}
function ide6DurationHuman(text) {
  const m = String(text).match(/-?\d+(?:\.\d+)?/);
  if (!m) return ["(no seconds)"];
  let s = Math.round(Number(m[0])); const sign = s < 0 ? "-" : ""; s = Math.abs(s);
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600),
    min = Math.floor(s % 3600 / 60), sec = s % 60;
  const parts = [[d, "d"], [h, "h"], [min, "m"], [sec, "s"]]
    .filter(([v]) => v > 0).map(([v, u]) => `${v}${u}`);
  return [`${m[0]}s = ${sign}${parts.join(" ") || "0s"}`];
}
function ide6Readability(text) {
  const words = String(text).match(/[A-Za-z']+/g) || [];
  const sentences = Math.max(1, (String(text).match(/[.!?]+/g) || []).length);
  const syllables = words.reduce((sum, w) =>
    sum + Math.max(1, (w.toLowerCase().match(/[aeiouy]+/g) || []).length -
      (/e$/.test(w.toLowerCase()) ? 1 : 0)), 0);
  const grade = words.length
    ? (0.39 * (words.length / sentences) + 11.8 * (syllables / words.length) - 15.59) : 0;
  return [`words ${words.length}`, `sentences ${sentences}`,
    `syllables ${syllables}`, `flesch-kincaid grade ${grade.toFixed(1)}`];
}
function ide6ImportGraph(text) {
  const out = [];
  i6Lines(text).forEach((l, i) => {
    const m = l.match(/^\s*import\s+(.+?)\s+from\s+["']([^"']+)["']/) ||
      l.match(/^\s*import\s+["']([^"']+)["']/);
    if (m) out.push(`${i + 1}: ${m[2] || m[1]}${m[2] ? ` (${m[1].trim()})` : ""}`);
    const r = l.match(/\brequire\(["']([^"']+)["']\)/);
    if (r) out.push(`${i + 1}: ${r[1]} (require)`);
  });
  return out.length ? out : ["(no imports)"];
}
function ide6CssVars(text) {
  const defined = new Map(), used = new Map();
  for (const m of String(text).matchAll(/(--[\w-]+)\s*:/g)) defined.set(m[1], (defined.get(m[1]) || 0) + 1);
  for (const m of String(text).matchAll(/var\(\s*(--[\w-]+)/g)) used.set(m[1], (used.get(m[1]) || 0) + 1);
  const out = [];
  for (const name of [...new Set([...defined.keys(), ...used.keys()])].sort()) {
    out.push(`${name}: defined x${defined.get(name) || 0}, used x${used.get(name) || 0}` +
      (!defined.has(name) ? " UNDEFINED" : !used.has(name) ? " unused" : ""));
  }
  return out.length ? out : ["(no css variables)"];
}
function ide6SqlKeywordsUpper(text) {
  const kw = "select|from|where|join|left|right|inner|outer|on|group|by|order|limit|offset|insert|into|values|update|set|delete|create|table|primary|key|not|null|and|or|as|distinct|having|union|all";
  return String(text).replace(new RegExp(`\\b(${kw})\\b`, "gi"), (w) => w.toUpperCase());
}

// ---- Code-generation fixes (20) -------------------------------------------
const IDE6_FIXES = {
  "array-from-map-spread": (t) => t.replace(
    /\bArray\.from\(\s*([A-Za-z_$][\w$.]*)\.keys\(\)\s*\)/g, "[...$1.keys()]"),
  "promise-all-settled-guard": (t) => t.replace(
    /\bawait\s+Promise\.all\(([^()]+)\)\.catch\(\(\)\s*=>\s*\[\]\)/g,
    "(await Promise.allSettled($1)).filter((r) => r.status === \"fulfilled\").map((r) => r.value)"),
  "fetch-ok-check": (t) => t.replace(
    /(\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+fetch\([^;]*\);)/g,
    "$1\nif (!$2.ok) throw new Error(`HTTP ${$2.status}`);"),
  "json-stringify-indent": (t) => t.replace(
    /\bJSON\.stringify\(([^,()]+),\s*null,\s*["']\s{2}["']\)/g, "JSON.stringify($1, null, 2)"),
  "set-has-array-includes": (t) => t.replace(
    /\bnew Set\(\[([^\]]*)\]\)\.has\(([^()]+)\)/g, "[$1].includes($2)"),
  "object-keys-length-empty": (t) => t.replace(
    /\bObject\.keys\(([^()]+)\)\.length\s*===\s*0/g, "!Object.keys($1).length"),
  "string-trim-empty-check": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.trim\(\)\.length\s*===\s*0/g, "!$1.trim()"),
  "array-join-template": (t) => t.replace(
    /\[([^\]]+)\]\.join\(["']["']\)/g, (_, items) =>
      "`" + items.split(",").map((s) => s.trim())
        .map((s) => /^["'].*["']$/.test(s) ? s.slice(1, -1) : `\${${s}}`).join("") + "`"),
  "math-floor-division": (t) => t.replace(
    /\bMath\.floor\(([^()]+?)\s*\/\s*([^()]+?)\)/g, "Math.trunc($1 / $2)"),
  "date-parse-iso": (t) => t.replace(
    /\bnew Date\(Date\.parse\(([^()]+)\)\)/g, "new Date($1)"),
  "regexp-constructor-literal": (t) => t.replace(
    /\bnew RegExp\(["']([A-Za-z0-9 _-]+)["'](?:,\s*["']([gimsuy]*)["'])?\)/g,
    (_, body, flags) => `/${body}/${flags || ""}`),
  "boolean-coerce-double-not": (t) => t.replace(/!!\s*([A-Za-z_$][\w$.]*)/g, "Boolean($1)"),
  "string-coerce-plus": (t) => t.replace(/(?<![\w$.])\+\s*([A-Za-z_$][\w$.]*)\b(?=\s*[;,)\]])/g, "Number($1)"),
  "array-filter-identity": (t) => t.replace(
    /\.filter\(\s*(?:\(?([A-Za-z_$][\w$]*)\)?\s*=>\s*\1|Boolean)\s*\)/g, ".filter(Boolean)"),
  "map-get-or-default": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.has\(([^()]+)\)\s*\?\s*\1\.get\(\2\)\s*:\s*/g, "$1.get($2) ?? "),
  "optional-call-guard": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\s*&&\s*\1\(/g, "$1?.("),
  "spread-arguments-apply": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.apply\(null,\s*args\)/g, "$1(...args)"),
  "console-log-template": (t) => t.replace(
    /\bconsole\.log\(["']([^"']*)["']\s*,\s*([A-Za-z_$][\w$.]*)\)/g,
    (_, label, expr) => "console.log(`" + label + " ${" + expr + "}`)"),
  "throw-string-error": (t) => t.replace(/\bthrow\s+(["'][^"']*["'])\s*;/g, "throw new Error($1);"),
  "empty-array-check": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.length\s*>\s*0\s*\?\s*true\s*:\s*false/g, "$1.length > 0"),
  "starts-with-indexof": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.indexOf\(([^()]+)\)\s*===\s*0/g, "$1.startsWith($2)"),
  "ends-with-slice": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.slice\(-(\d+)\)\s*===\s*(["'][^"']*["'])/g,
    (_, expr, _len, lit) => `${expr}.endsWith(${lit})`),
  "pad-start-manual": (t) => t.replace(
    /\(["']0["']\s*\+\s*([A-Za-z_$][\w$.]*)\)\.slice\(-2\)/g, "String($1).padStart(2, \"0\")"),
  "object-entries-map": (t) => t.replace(
    /\bObject\.keys\(([^()]+)\)\.map\(\(?([A-Za-z_$][\w$]*)\)?\s*=>\s*\[?\2,\s*\1\[\2\]\]?\)/g,
    "Object.entries($1)"),
};
function ide6Fix(text, id) {
  const fn = IDE6_FIXES[id];
  if (!fn) throw new Error(`unknown fix ${id}`);
  const out = fn(String(text));
  return { text: out, changed: out !== String(text) };
}

// ---- Complex-app generators (20, parseable JS) ----------------------------
function ide6Gen(id, spec = "") {
  const name = i6Pascal((i6Lines(spec).find((l) => l.trim()) || "Item").trim());
  const camel = i6Camel(name);
  switch (id) {
    case "event-emitter": return `export class ${name}Emitter {
  #handlers = new Map();
  on(event, fn) {
    if (!this.#handlers.has(event)) this.#handlers.set(event, new Set());
    this.#handlers.get(event).add(fn);
    return () => this.off(event, fn);
  }
  once(event, fn) {
    const off = this.on(event, (...args) => { off(); fn(...args); });
    return off;
  }
  off(event, fn) { this.#handlers.get(event)?.delete(fn); }
  emit(event, ...args) {
    let count = 0;
    for (const fn of [...(this.#handlers.get(event) || [])]) { fn(...args); count++; }
    return count;
  }
}`;
    case "binary-heap": return `export class ${name}Heap {
  #items = []; #compare;
  constructor(compare = (a, b) => a - b) { this.#compare = compare; }
  get size() { return this.#items.length; }
  peek() { return this.#items[0]; }
  push(value) {
    const a = this.#items; a.push(value);
    let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1;
      if (this.#compare(a[i], a[p]) >= 0) break;
      [a[i], a[p]] = [a[p], a[i]]; i = p; }
    return this;
  }
  pop() {
    const a = this.#items; if (!a.length) return undefined;
    const top = a[0], last = a.pop();
    if (a.length) { a[0] = last; let i = 0;
      for (;;) { const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < a.length && this.#compare(a[l], a[m]) < 0) m = l;
        if (r < a.length && this.#compare(a[r], a[m]) < 0) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]]; i = m; } }
    return top;
  }
}`;
    case "deque": return `export class ${name}Deque {
  #front = []; #back = [];
  get size() { return this.#front.length + this.#back.length; }
  pushBack(value) { this.#back.push(value); return this; }
  pushFront(value) { this.#front.push(value); return this; }
  popBack() {
    if (this.#back.length) return this.#back.pop();
    return this.#front.shift();
  }
  popFront() {
    if (this.#front.length) return this.#front.pop();
    return this.#back.shift();
  }
  toArray() { return [...this.#front].reverse().concat(this.#back); }
}`;
    case "linked-list": return `export class ${name}List {
  #head = null; #tail = null; #size = 0;
  get size() { return this.#size; }
  append(value) {
    const node = { value, next: null };
    if (this.#tail) this.#tail.next = node; else this.#head = node;
    this.#tail = node; this.#size++;
    return this;
  }
  prepend(value) {
    this.#head = { value, next: this.#head };
    if (!this.#tail) this.#tail = this.#head;
    this.#size++;
    return this;
  }
  remove(value) {
    let prev = null, node = this.#head;
    while (node) {
      if (Object.is(node.value, value)) {
        if (prev) prev.next = node.next; else this.#head = node.next;
        if (node === this.#tail) this.#tail = prev;
        this.#size--;
        return true;
      }
      prev = node; node = node.next;
    }
    return false;
  }
  *[Symbol.iterator]() {
    for (let node = this.#head; node; node = node.next) yield node.value;
  }
}`;
    case "interval-tree": return `export class ${name}Intervals {
  #items = [];
  add(start, end, value) {
    if (end < start) throw new Error("end before start");
    this.#items.push({ start, end, value });
    this.#items.sort((a, b) => a.start - b.start);
    return this;
  }
  overlapping(start, end) {
    return this.#items.filter((i) => i.start <= end && start <= i.end)
      .map((i) => i.value);
  }
  at(point) { return this.overlapping(point, point); }
  get size() { return this.#items.length; }
}`;
    case "weighted-graph": return `export class ${name}Graph {
  #edges = new Map();
  addEdge(from, to, weight = 1) {
    if (!this.#edges.has(from)) this.#edges.set(from, []);
    if (!this.#edges.has(to)) this.#edges.set(to, []);
    this.#edges.get(from).push({ to, weight });
    return this;
  }
  neighbors(node) { return [...(this.#edges.get(node) || [])]; }
  dijkstra(start) {
    const dist = new Map([...this.#edges.keys()].map((n) => [n, Infinity]));
    dist.set(start, 0);
    const visited = new Set();
    for (;;) {
      let node = null, best = Infinity;
      for (const [n, d] of dist) if (!visited.has(n) && d < best) { best = d; node = n; }
      if (node === null) break;
      visited.add(node);
      for (const { to, weight } of this.#edges.get(node) || []) {
        if (best + weight < dist.get(to)) dist.set(to, best + weight);
      }
    }
    return dist;
  }
}`;
    case "async-pool": return `export async function ${camel}Pool(items, limit, worker) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}`;
    case "observable-store": return `export function create${name}Store(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    get() { return state; },
    set(next) {
      const value = typeof next === "function" ? next(state) : next;
      if (Object.is(value, state)) return state;
      const prev = state; state = value;
      for (const fn of [...listeners]) fn(state, prev);
      return state;
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}`;
    case "form-validator": return `export function validate${name}(values, rules) {
  const errors = {};
  for (const [field, checks] of Object.entries(rules)) {
    const value = values?.[field];
    for (const check of checks) {
      const message = check(value, values);
      if (message) { (errors[field] ??= []).push(message); }
    }
  }
  return { valid: Object.keys(errors).length === 0, errors };
}
export const ${camel}Rules = {
  required: (v) => (v === undefined || v === null || v === "" ? "required" : null),
  minLength: (n) => (v) => (typeof v === "string" && v.length >= n ? null : "too short"),
  pattern: (re, msg = "invalid format") => (v) => (re.test(String(v ?? "")) ? null : msg),
};`;
    case "csv-writer": return `export function ${camel}ToCsv(rows, columns) {
  const cols = columns || [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\\n\\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\\n");
}`;
    case "date-range": return `export function ${camel}DateRange(start, end, stepDays = 1) {
  const out = [];
  const cursor = new Date(start); cursor.setUTCHours(0, 0, 0, 0);
  const last = new Date(end); last.setUTCHours(0, 0, 0, 0);
  if (Number.isNaN(cursor) || Number.isNaN(last)) throw new Error("invalid date");
  while (cursor <= last) {
    out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + stepDays);
  }
  return out;
}`;
    case "money": return `export class ${name}Money {
  #cents; #currency;
  constructor(cents, currency = "USD") {
    if (!Number.isInteger(cents)) throw new Error("cents must be an integer");
    this.#cents = cents; this.#currency = currency;
  }
  static of(amount, currency = "USD") {
    return new ${name}Money(Math.round(amount * 100), currency);
  }
  get cents() { return this.#cents; }
  add(other) {
    if (other.#currency !== this.#currency) throw new Error("currency mismatch");
    return new ${name}Money(this.#cents + other.#cents, this.#currency);
  }
  times(factor) { return new ${name}Money(Math.round(this.#cents * factor), this.#currency); }
  format(locale = "en-US") {
    return new Intl.NumberFormat(locale, { style: "currency", currency: this.#currency })
      .format(this.#cents / 100);
  }
}`;
    case "task-scheduler": return `export class ${name}Scheduler {
  #timers = new Map();
  every(id, intervalMs, fn) {
    this.cancel(id);
    const timer = setInterval(() => { void fn(); }, intervalMs);
    timer.unref?.();
    this.#timers.set(id, timer);
    return this;
  }
  after(id, delayMs, fn) {
    this.cancel(id);
    const timer = setTimeout(() => { this.#timers.delete(id); void fn(); }, delayMs);
    timer.unref?.();
    this.#timers.set(id, timer);
    return this;
  }
  cancel(id) {
    const timer = this.#timers.get(id);
    if (timer) { clearInterval(timer); clearTimeout(timer); this.#timers.delete(id); }
  }
  get size() { return this.#timers.size; }
}`;
    case "id-generator": return `export function create${name}Ids(prefix = "${camel}") {
  let counter = 0;
  return {
    next() {
      counter++;
      return prefix + "_" + counter.toString(36).padStart(4, "0") + "_" +
        Math.random().toString(36).slice(2, 8);
    },
    get issued() { return counter; },
  };
}`;
    case "deep-freeze": return `export function deepFreeze${name}(value, seen = new WeakSet()) {
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze${name}(value[key], seen);
  return Object.freeze(value);
}`;
    case "path-get-set": return `export function ${camel}Get(obj, path, fallback = undefined) {
  let cur = obj;
  for (const part of String(path).split(".").filter(Boolean)) {
    if (cur === null || cur === undefined) return fallback;
    cur = cur[part];
  }
  return cur === undefined ? fallback : cur;
}
export function ${camel}Set(obj, path, value) {
  const parts = String(path).split(".").filter(Boolean);
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}`;
    case "text-search-index": return `export class ${name}SearchIndex {
  #docs = new Map(); #postings = new Map();
  add(id, text) {
    this.remove(id);
    const terms = new Set(String(text).toLowerCase().match(/[a-z0-9]+/g) || []);
    this.#docs.set(id, terms);
    for (const term of terms) {
      if (!this.#postings.has(term)) this.#postings.set(term, new Set());
      this.#postings.get(term).add(id);
    }
    return this;
  }
  remove(id) {
    for (const term of this.#docs.get(id) || []) this.#postings.get(term)?.delete(id);
    this.#docs.delete(id);
  }
  search(query) {
    const terms = String(query).toLowerCase().match(/[a-z0-9]+/g) || [];
    if (!terms.length) return [];
    let hits = null;
    for (const term of terms) {
      const ids = this.#postings.get(term) || new Set();
      hits = hits === null ? new Set(ids) : new Set([...hits].filter((id) => ids.has(id)));
    }
    return [...hits].sort();
  }
}`;
    case "rate-window": return `export class ${name}RateWindow {
  #hits = [];
  constructor(limit, windowMs) { this.limit = limit; this.windowMs = windowMs; }
  allow(now = Date.now()) {
    const cutoff = now - this.windowMs;
    while (this.#hits.length && this.#hits[0] <= cutoff) this.#hits.shift();
    if (this.#hits.length >= this.limit) return false;
    this.#hits.push(now);
    return true;
  }
  get remaining() { return Math.max(0, this.limit - this.#hits.length); }
}`;
    case "snapshot-history": return `export class ${name}History {
  #past = []; #future = []; #current;
  constructor(initial, capacity = 100) { this.#current = initial; this.capacity = capacity; }
  get current() { return this.#current; }
  get canUndo() { return this.#past.length > 0; }
  get canRedo() { return this.#future.length > 0; }
  push(next) {
    this.#past.push(this.#current);
    if (this.#past.length > this.capacity) this.#past.shift();
    this.#current = next; this.#future = [];
    return this.#current;
  }
  undo() {
    if (!this.canUndo) return this.#current;
    this.#future.push(this.#current);
    this.#current = this.#past.pop();
    return this.#current;
  }
  redo() {
    if (!this.canRedo) return this.#current;
    this.#past.push(this.#current);
    this.#current = this.#future.pop();
    return this.#current;
  }
}`;
    case "template-engine": return `export function render${name}(template, data) {
  const escape = (v) => String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  return String(template)
    .replace(/\\{\\{\\{\\s*([\\w.]+)\\s*\\}\\}\\}/g, (_, path) =>
      String(path.split(".").reduce((o, k) => o?.[k], data) ?? ""))
    .replace(/\\{\\{\\s*([\\w.]+)\\s*\\}\\}/g, (_, path) =>
      escape(path.split(".").reduce((o, k) => o?.[k], data)));
}`;
    default: throw new Error(`unknown generator ${id}`);
  }
}

const IDE6_CATALOG = {
  ide: [
    ["IDE: Shuffle lines (seeded)", "ide6ShuffleLines", "transform"],
    ["IDE: Sort lines by second column", "ide6SortByColumn", "transform"],
    ["IDE: Dedupe lines keep last", "ide6DedupeKeepLast", "transform"],
    ["IDE: Wrap selection in div", "ide6WrapSelectionHtml", "transform"],
    ["IDE: Numbered list", "ide6NumberedList", "transform"],
    ["IDE: Checkbox list / toggle", "ide6CheckboxList", "transform"],
    ["IDE: Title case lines", "ide6TitleCaseLines", "transform"],
    ["IDE: Sentence case", "ide6SentenceCase", "transform"],
    ["IDE: Extract emails", "ide6ExtractEmails", "report"],
    ["IDE: Extract IPv4 addresses", "ide6ExtractIps", "report"],
    ["IDE: .env to JSON", "ide6EnvToJson", "transform"],
    ["IDE: JSON to .env", "ide6JsonToEnv", "transform"],
    ["IDE: Query string to JSON", "ide6QueryStringToJson", "transform"],
    ["IDE: JSON to query string", "ide6JsonToQueryString", "transform"],
    ["IDE: Hex colors to rgb()", "ide6HexToRgb", "transform"],
    ["IDE: rgb() colors to hex", "ide6RgbToHex", "transform"],
    ["IDE: Byte count humanized", "ide6BytesHuman", "report"],
    ["IDE: Seconds humanized", "ide6DurationHuman", "report"],
    ["IDE: Readability grade", "ide6Readability", "report"],
    ["IDE: Import graph", "ide6ImportGraph", "report"],
    ["IDE: CSS variables audit", "ide6CssVars", "report"],
    ["IDE: SQL keywords uppercase", "ide6SqlKeywordsUpper", "transform"],
  ],
  fix: Object.keys(IDE6_FIXES).map((id) => [`Fix generated: ${id.replace(/-/g, " ")}`, id]),
  gen: ["event-emitter", "binary-heap", "deque", "linked-list", "interval-tree",
    "weighted-graph", "async-pool", "observable-store", "form-validator",
    "csv-writer", "date-range", "money", "task-scheduler", "id-generator",
    "deep-freeze", "path-get-set", "text-search-index", "rate-window",
    "snapshot-history", "template-engine"]
    .map((id) => [`Complex app: ${id.replace(/-/g, " ")}`, id]),
};

globalThis.editorIde6Core = {
  ide6ShuffleLines, ide6SortByColumn, ide6DedupeKeepLast, ide6WrapSelectionHtml,
  ide6NumberedList, ide6CheckboxList, ide6TitleCaseLines, ide6SentenceCase,
  ide6ExtractEmails, ide6ExtractIps, ide6EnvToJson, ide6JsonToEnv,
  ide6QueryStringToJson, ide6JsonToQueryString, ide6HexToRgb, ide6RgbToHex,
  ide6BytesHuman, ide6DurationHuman, ide6Readability, ide6ImportGraph,
  ide6CssVars, ide6SqlKeywordsUpper, ide6Fix, ide6Gen, IDE6_CATALOG,
};
