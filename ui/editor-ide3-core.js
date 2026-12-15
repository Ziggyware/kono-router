// IDE layer 3: pure transforms/reports/generators (no DOM), unit-tested in
// tests/editor_ide3_test.ts. Commands wiring lives in editor-ide-commands.js.
const i3Lines = (t) => String(t ?? "").split("\n");
const i3Pascal = (s) => String(s).replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase()).replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, "") || "Item";
const i3Camel = (s) => { const p = i3Pascal(s); return p[0].toLowerCase() + p.slice(1); };
const i3Fields = (spec) => i3Lines(spec).map((l) => l.trim()).filter(Boolean).map((l) => {
  const [name, type = "string"] = l.split(/\s+/); return { name: i3Camel(name), type };
});

// ---- IDE features -------------------------------------------------------
function ide3WrapText(text, width = 80) {
  return i3Lines(text).flatMap((line) => {
    if (line.length <= width) return [line];
    const indent = (line.match(/^\s*/) || [""])[0];
    const words = line.trim().split(/\s+/); const out = []; let cur = indent;
    for (const w of words) {
      if (cur.trim() && cur.length + 1 + w.length > width) { out.push(cur); cur = indent + w; }
      else cur = cur.trim() ? cur + " " + w : indent + w;
    }
    if (cur.trim()) out.push(cur);
    return out;
  }).join("\n");
}
function ide3Unwrap(text) {
  return String(text).split(/\n{2,}/).map((p) => p.split("\n").map((l) => l.trim()).filter(Boolean).join(" ")).join("\n\n");
}
function ide3GroupImports(text) {
  const lines = i3Lines(text); const imports = [], rest = [];
  for (const l of lines) (/^\s*import\s/.test(l) ? imports : rest).push(l);
  if (!imports.length) return text;
  const ext = imports.filter((l) => !/from\s+["']\./.test(l)).sort();
  const rel = imports.filter((l) => /from\s+["']\./.test(l)).sort();
  const head = [...ext, ...(ext.length && rel.length ? [""] : []), ...rel];
  while (rest.length && !rest[0].trim()) rest.shift();
  return [...head, "", ...rest].join("\n");
}
function ide3SortCssProps(text) {
  return String(text).replace(/\{([^{}]*)\}/g, (m, body) => {
    if (!body.includes(":")) return m;
    const decls = body.split(";").map((d) => d.trim()).filter(Boolean);
    if (decls.some((d) => !/^(--)?[a-z-]+\s*:/i.test(d))) return m;
    decls.sort((a, b) => a.split(":")[0].localeCompare(b.split(":")[0]));
    return `{\n${decls.map((d) => `  ${d};`).join("\n")}\n}`;
  });
}
function ide3ExtractLinks(text) {
  const urls = [...String(text).matchAll(/https?:\/\/[^\s"'<>\])]+/g)].map((m) => m[0].replace(/[.,;:]$/, ""));
  const emails = [...String(text).matchAll(/[\w.+-]+@[\w-]+\.[\w.]+/g)].map((m) => m[0]);
  return [...new Set([...urls, ...emails])];
}
function ide3LineStats(text) {
  const lines = i3Lines(text);
  const lens = lines.map((l) => l.length);
  const words = (String(text).match(/\S+/g) || []).length;
  let hash = 0x811c9dc5;
  for (let i = 0; i < String(text).length; i++) { hash ^= String(text).charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return [
    `lines ${lines.length}`, `words ${words}`, `chars ${String(text).length}`,
    `longest line ${Math.max(0, ...lens)}`, `blank lines ${lens.filter((n) => n === 0).length}`,
    `avg line ${(lens.reduce((a, b) => a + b, 0) / Math.max(1, lines.length)).toFixed(1)}`,
    `fnv1a ${hash.toString(16).padStart(8, "0")}`,
  ];
}
function ide3RegexTest(pattern, text) {
  let re; try { re = new RegExp(pattern.trim(), "g"); } catch (e) { return [`invalid regex: ${e.message}`]; }
  const hits = [...String(text).matchAll(re)].slice(0, 50);
  return hits.length ? hits.map((m) => `${m.index}: ${JSON.stringify(m[0])}${m.length > 1 ? " groups " + JSON.stringify(m.slice(1)) : ""}`) : ["(no matches)"];
}
function ide3Rot13(text) {
  return String(text).replace(/[a-zA-Z]/g, (c) => {
    const base = c <= "Z" ? 65 : 97;
    return String.fromCharCode(base + (c.charCodeAt(0) - base + 13) % 26);
  });
}
function ide3ReverseLines(text) { return i3Lines(text).map((l) => [...l].reverse().join("")).join("\n"); }
function ide3TableAlign(text) {
  const rows = i3Lines(text).filter((l) => l.trim()).map((l) => l.split("|").map((c) => c.trim()));
  if (!rows.length) return text;
  const cols = Math.max(...rows.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, i) => Math.max(...rows.map((r) => (r[i] || "").length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i])).join(" | ").trimEnd()).join("\n");
}
function ide3ConstantCaseNames(text) {
  // Report SCREAMING names that are assigned non-const (mutable "constants").
  const out = [];
  i3Lines(text).forEach((l, i) => {
    const m = l.match(/^\s*(let|var)\s+([A-Z][A-Z0-9_]{2,})\b/);
    if (m) out.push(`${i + 1}: ${m[2]} declared with ${m[1]} — use const`);
  });
  return out;
}

// ---- Code-generation fixes ----------------------------------------------
const IDE3_FIXES = {
  "json-trailing-commas": (t) => t.replace(/,\s*([}\]])/g, "$1"),
  "json-single-quotes": (t) => t.replace(/'([^'\\]*)'\s*:/g, '"$1":').replace(/:\s*'([^'\\]*)'/g, ': "$1"'),
  "json-unquoted-keys": (t) => t.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":'),
  "json-nan-infinity": (t) => t.replace(/:\s*(-?Infinity|NaN)\b/g, ": null"),
  "parseint-radix": (t) => t.replace(/\bparseInt\(([^,()]+)\)/g, "parseInt($1, 10)"),
  "optional-chain": (t) => t.replace(/\b([A-Za-z_$][\w$]*)\s*&&\s*\1\.([A-Za-z_$][\w$]*)/g, "$1?.$2"),
  "nullish-default": (t) => t.replace(/\b([A-Za-z_$][\w$.]*)\s*!==?\s*(?:null|undefined)\s*\?\s*\1\s*:\s*/g, "$1 ?? "),
  "import-extension": (t) => t.replace(/(from\s+["'])(\.\.?\/[^"']*?)(["'])/g, (m, a, p, b) => /\.[a-z]+$/i.test(p) ? m : `${a}${p}.js${b}`),
  "await-fetch-json": (t) => t.replace(/\b(const|let)\s+(\w+)\s*=\s*await\s+fetch\(([^)]*)\)\s*;/g,
    "$1 $2Res = await fetch($3);\nif (!$2Res.ok) throw new Error(`HTTP ${$2Res.status}`);\n$1 $2 = await $2Res.json();"),
  "arrow-parens": (t) => t.replace(/\(\s*([A-Za-z_$][\w$]*)\s*\)\s*=>/g, "$1 =>"),
  "template-single-var": (t) => t.replace(/`([^`$]*)\$\{([A-Za-z_$][\w$.]*)\}([^`]*)`/g,
    (m, a, v, b) => (!a && !b) ? `String(${v})` : m),
  "empty-catch-log": (t) => t.replace(/catch\s*(\(\s*(\w+)\s*\))?\s*\{\s*\}/g, (_, _p, name) => `catch (${name || "err"}) { console.error(${name || "err"}); }`),
};
function ide3Fix(text, id) {
  const fn = IDE3_FIXES[id];
  if (!fn) throw new Error(`unknown fix ${id}`);
  const out = fn(String(text));
  return { text: out, changed: out !== String(text) };
}

// ---- Complex-app generators (parseable JS) -------------------------------
function ide3Gen(id, spec = "") {
  const name = i3Pascal((i3Lines(spec).find((l) => l.trim()) || "Item").trim());
  const fields = i3Fields(i3Lines(spec).slice(1).join("\n"));
  switch (id) {
    case "websocket-client": return `export function connect${name}(url, { onMessage, maxRetries = 5 } = {}) {
  let ws, retries = 0, closed = false;
  const open = () => {
    ws = new WebSocket(url);
    ws.onmessage = (e) => onMessage?.(JSON.parse(e.data));
    ws.onopen = () => { retries = 0; };
    ws.onclose = () => { if (!closed && retries++ < maxRetries) setTimeout(open, Math.min(30000, 500 * 2 ** retries)); };
  };
  open();
  return { send: (msg) => ws?.readyState === 1 && ws.send(JSON.stringify(msg)), close: () => { closed = true; ws?.close(); } };
}`;
    case "rate-limiter": return `export function rateLimiter({ limit = 100, windowMs = 60000 } = {}) {
  const hits = new Map();
  return (key, now = Date.now()) => {
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) { hits.set(key, arr); return { ok: false, retryAfterMs: windowMs - (now - arr[0]) }; }
    arr.push(now); hits.set(key, arr);
    return { ok: true, remaining: limit - arr.length };
  };
}`;
    case "circuit-breaker": return `export function circuitBreaker(fn, { threshold = 5, cooldownMs = 30000 } = {}) {
  let failures = 0, openUntil = 0;
  return async (...args) => {
    if (Date.now() < openUntil) throw new Error("circuit open");
    try { const r = await fn(...args); failures = 0; return r; }
    catch (err) { if (++failures >= threshold) openUntil = Date.now() + cooldownMs; throw err; }
  };
}`;
    case "feature-flags": return `export const flags = (() => {
  const state = new Map(${JSON.stringify(i3Lines(spec).map((l) => l.trim()).filter(Boolean).map((f) => [i3Camel(f), false]))});
  return {
    isOn: (name) => state.get(name) === true,
    set: (name, on) => state.set(name, !!on),
    all: () => Object.fromEntries(state),
  };
})();`;
    case "store": return `export function create${name}Store(initial = {}) {
  let state = { ...initial };
  const subs = new Set();
  return {
    get: () => state,
    set: (patch) => { state = { ...state, ...patch }; for (const fn of subs) fn(state); },
    subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
  };
}`;
    case "logger": return `export function createLogger(scope = "${i3Camel(name)}") {
  const write = (level, msg, meta) => console[level === "error" ? "error" : "log"](
    JSON.stringify({ ts: new Date().toISOString(), level, scope, msg, ...meta }));
  return { info: (m, meta) => write("info", m, meta), warn: (m, meta) => write("warn", m, meta), error: (m, meta) => write("error", m, meta) };
}`;
    case "migration": return `export async function migrate${name}(db) {
  await db.exec(\`CREATE TABLE IF NOT EXISTS ${i3Camel(name)}s (
    id INTEGER PRIMARY KEY AUTOINCREMENT${fields.length ? ",\n    " + fields.map((f) => `${f.name} ${f.type === "number" ? "REAL" : f.type === "boolean" ? "INTEGER" : "TEXT"}`).join(",\n    ") : ""},
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )\`);
}`;
    case "seed-data": {
      const rows = [1, 2, 3].map((n) => Object.fromEntries([["id", n],
        ...fields.map((f) => [f.name, f.type === "number" ? n : f.type === "boolean" ? n % 2 === 0 : f.name + "-" + n])]));
      return `export const seed${name}s = ${JSON.stringify(rows, null, 2)};`;
    }
    case "metrics": return `export const metrics = (() => {
  const counters = new Map(), timings = new Map();
  return {
    inc: (name, by = 1) => counters.set(name, (counters.get(name) || 0) + by),
    time: async (name, fn) => { const t0 = performance.now(); try { return await fn(); }
      finally { const a = timings.get(name) || []; a.push(performance.now() - t0); timings.set(name, a.slice(-100)); } },
    snapshot: () => ({ counters: Object.fromEntries(counters),
      avgMs: Object.fromEntries([...timings].map(([k, a]) => [k, a.reduce((x, y) => x + y, 0) / a.length])) }),
  };
})();`;
    case "di-container": return `export function createContainer() {
  const factories = new Map(), singletons = new Map();
  const resolve = (name) => {
    if (singletons.has(name)) return singletons.get(name);
    const factory = factories.get(name);
    if (!factory) throw new Error("unregistered: " + name);
    const value = factory(resolve);
    singletons.set(name, value);
    return value;
  };
  return { register: (name, factory) => factories.set(name, factory), resolve };
}`;
    case "cron-scheduler": return `export function schedule${name}(everyMs, fn) {
  let timer = null, running = false;
  const tick = async () => { if (running) return; running = true; try { await fn(); } finally { running = false; } };
  return {
    start: () => { if (!timer) timer = setInterval(tick, everyMs); },
    stop: () => { clearInterval(timer); timer = null; },
    runNow: tick,
  };
}`;
    case "i18n": return `export function createI18n(messages, locale = "en") {
  return {
    t: (key, vars = {}) => {
      let s = messages[locale]?.[key] ?? messages.en?.[key] ?? key;
      for (const [k, v] of Object.entries(vars)) s = s.replaceAll("{" + k + "}", String(v));
      return s;
    },
    setLocale: (next) => { locale = next; },
  };
}`;
    default: throw new Error(`unknown generator ${id}`);
  }
}

const IDE3_CATALOG = {
  ide: [
    ["IDE: Wrap text at 80 cols", "ide3WrapText", "transform"],
    ["IDE: Unwrap paragraphs", "ide3Unwrap", "transform"],
    ["IDE: Group imports (external/relative)", "ide3GroupImports", "transform"],
    ["IDE: Sort CSS properties", "ide3SortCssProps", "transform"],
    ["IDE: Extract links/emails", "ide3ExtractLinks", "report"],
    ["IDE: Buffer stats + checksum", "ide3LineStats", "report"],
    ["IDE: ROT13 selection", "ide3Rot13", "transform"],
    ["IDE: Reverse each line", "ide3ReverseLines", "transform"],
    ["IDE: Align pipe table", "ide3TableAlign", "transform"],
    ["IDE: Mutable CONSTANT audit", "ide3ConstantCaseNames", "report"],
  ],
  fix: Object.keys(IDE3_FIXES).map((id) => [`Fix generated: ${id.replace(/-/g, " ")}`, id]),
  gen: ["websocket-client", "rate-limiter", "circuit-breaker", "feature-flags", "store", "logger",
    "migration", "seed-data", "metrics", "di-container", "cron-scheduler", "i18n"]
    .map((id) => [`Complex app: ${id.replace(/-/g, " ")}`, id]),
};

globalThis.editorIde3Core = {
  ide3WrapText, ide3Unwrap, ide3GroupImports, ide3SortCssProps, ide3ExtractLinks,
  ide3LineStats, ide3RegexTest, ide3Rot13, ide3ReverseLines, ide3TableAlign,
  ide3ConstantCaseNames, ide3Fix, ide3Gen, IDE3_CATALOG,
};
