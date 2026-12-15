// Novel overlooked developer superpowers: pure text analysis/transforms
// (no DOM), unit-tested in tests/editor_novel_test.ts. Wiring: editor-ide-commands.js.
const nvLines = (t) => String(t ?? "").split("\n");
const nvAt = (t, i) => nvLines(t.slice(0, i)).length;
const nvHead = (title, rows, empty) =>
  [title, ...(rows.length ? rows : [empty || "  ✓ nothing found"])].join("\n");
const nvScan = (t, re, fmt) => {
  const rows = [];
  for (const m of String(t).matchAll(re)) rows.push(fmt(m, nvAt(t, m.index)));
  return rows;
};

// 1. Invariant miner: the contract a file already assumes, made explicit.
function novelInvariantMiner(t) {
  const rows = [
    ...nvScan(t, /if\s*\(\s*!?\s*([\w$.[\]]+)\s*\)\s*(?:\{\s*)?throw/g,
      (m, l) => `  L${l} requires truthy: ${m[1]}`),
    ...nvScan(t, /if\s*\(\s*([\w$.[\]]+)\s*(===?|!==?|<=?|>=?)\s*([^)]+?)\)\s*(?:\{\s*)?throw/g,
      (m, l) => `  L${l} forbids: ${m[1]} ${m[2]} ${m[3].trim()}`),
    ...nvScan(t, /\b(?:assert|invariant|expect)\s*\(\s*([^,)]+)/g,
      (m, l) => `  L${l} asserted: ${m[1].trim()}`),
    ...nvScan(t, /\/\/\s*(?:NOTE|ASSUMES?|REQUIRES?|INVARIANT)[:\s]+(.+)/gi,
      (m, l) => `  L${l} documented: ${m[1].trim()}`),
  ];
  return nvHead("Invariant ledger — test each line or delete the assumption:", rows,
    "  no guards/assertions found — this file assumes everything, checks nothing");
}

// 2. Failure-mode matrix: every external call x the ways it can betray you.
function novelFailureMatrix(t) {
  const kinds = [
    [/\bfetch\s*\(/g, "HTTP", "timeout? non-2xx? retry safe? partial body?"],
    [/\b(?:query|execute|prepare)\s*\(/g, "DB", "tx boundary? deadlock retry? pool exhausted?"],
    [/\b(?:readFile|writeFile|createReadStream|createWriteStream)\b/g, "FS", "ENOENT? disk full? atomic rename?"],
    [/\bJSON\.parse\s*\(/g, "PARSE", "throws on bad input — caught? size capped?"],
    [/\b(?:setTimeout|setInterval)\s*\(/g, "TIMER", "cleared on teardown? drift acceptable?"],
    [/\bnew WebSocket\s*\(/g, "WS", "reconnect/backoff? heartbeat? auth refresh?"],
  ];
  const rows = kinds.flatMap(([re, k, q]) =>
    nvScan(t, re, (_m, l) => `  L${l} ${k}: ${q}`));
  return nvHead("Failure-mode matrix — answer every row before shipping:", rows);
}

// 3. Blast radius: what breaks if this file changes.
function novelBlastRadius(t) {
  const exports_ = [...String(t).matchAll(/export\s+(?:async\s+)?(?:function|class|const|let|interface|type|enum)\s+(\w+)/g)]
    .map((m) => m[1]);
  const rows = exports_.map((name) => {
    const uses = (String(t).match(new RegExp(`\\b${name}\\b`, "g")) || []).length - 1;
    return `  ${name}: ${uses} internal use(s) — every external importer is a contract`;
  });
  const side = nvScan(t, /^\s*(?:await\s+)?(?:fetch|connect|listen|setInterval|addEventListener)\b/gm,
    (m, l) => `  L${l} import-time side effect: ${m[0].trim()} — importing runs it`);
  return nvHead(`Blast radius — ${exports_.length} exported symbol(s):`, [...rows, ...side],
    "  no exports: changes stay inside this file");
}

// 4. Time-bomb audit: code that expires while nobody watches.
function novelTimeBombAudit(t) {
  const rows = [
    ...nvScan(t, /\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g,
      (m, l) => `  L${l} hardcoded date ${m[0]} — still true next year?`),
    ...nvScan(t, /(?:TODO|FIXME|HACK)[^\n]*\b(20\d{2})\b/g,
      (m, l) => `  L${l} dated TODO (${m[1]}) — overdue debt compounds`),
    ...nvScan(t, /\bsetTimeout\s*\([^,]+,\s*(\d{7,})\s*\)/g,
      (m, l) => `  L${l} timer ${m[1]}ms exceeds 2^31-1 cap risk / restart loss`),
    ...nvScan(t, /\b(?:getFullYear|getYear)\s*\(\s*\)\s*(?:===?|!==?|<|>)\s*(20\d{2})/g,
      (m, l) => `  L${l} year comparison vs ${m[1]} — behaviour flips on Jan 1`),
    ...nvScan(t, /\bexpires?(?:At|_at)?\s*[:=]\s*['"]?(20\d{2})/gi,
      (m, l) => `  L${l} expiry pinned to ${m[1]} — rotation plan?`),
  ];
  return nvHead("Time-bomb audit:", rows);
}

// 5. Money-math audit: floats where cents belong.
function novelMoneyMathAudit(t) {
  const rows = nvLines(t).flatMap((line, i) => {
    if (!/\b(price|amount|total|cost|balance|fee|tax|salary|payment|charge|refund)\w*\b/i.test(line)) return [];
    const out = [];
    if (/[+\-*/]/.test(line) && /\d+\.\d+/.test(line))
      out.push(`  L${i + 1} float literal in money math: ${line.trim().slice(0, 80)}`);
    if (/\.toFixed\s*\(/.test(line))
      out.push(`  L${i + 1} toFixed rounds for display, not storage: ${line.trim().slice(0, 80)}`);
    if (/\bparseFloat\s*\(/.test(line))
      out.push(`  L${i + 1} parseFloat on money — use integer minor units`);
    return out;
  });
  return nvHead("Money-math audit (store integer cents, round once, explicitly):", rows);
}

// 6. Idempotency injector: make mutating fetches safely retryable.
function novelIdempotencyInjector(t) {
  let changed = 0;
  const out = String(t).replace(/fetch\s*\(\s*([^,)]+?)\s*,\s*\{/g, (whole, url, off) => {
    const ahead = String(t).slice(off, off + 400);
    if (!/method\s*:\s*['"](?:POST|PUT|PATCH)['"]/i.test(ahead)) return whole;
    if (/Idempotency-Key/i.test(ahead)) return whole;
    changed++;
    return `fetch(${url}, { headers: { "Idempotency-Key": crypto.randomUUID() },`;
  });
  return changed ? out : t;
}

// 7. Cancellation wirer: thread AbortSignal into an async function.
function novelCancellationWirer(t) {
  return String(t).replace(
    /async\s+function\s+(\w+)\s*\(([^)]*)\)\s*\{/,
    (whole, name, params) => {
      if (/\bsignal\b/.test(params)) return whole;
      const p = params.trim() ? `${params.trim()}, signal?: AbortSignal` : "signal?: AbortSignal";
      return `async function ${name}(${p}) {\n  signal?.throwIfAborted();`;
    });
}

// 8. Boundary fuzzer: edge inputs derived from the signature, not imagination.
function novelBoundaryFuzzer(t) {
  const m = String(t).match(/(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)/) ||
    String(t).match(/(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/);
  if (!m) return "// boundary fuzzer: no function signature found in selection/file";
  const [, name, raw] = m;
  const params = raw.split(",").map((p) => p.trim()).filter(Boolean)
    .map((p) => { const [n, ty] = p.split(":").map((s) => s.trim()); return { n: n.replace(/[?=].*$/, ""), ty: ty || "" }; });
  const edges = (ty) =>
    /number|int|float/.test(ty) ? ["0", "-1", "1", "Number.MAX_SAFE_INTEGER", "NaN", "Infinity", "0.1 + 0.2"]
    : /string/.test(ty) ? ['""', '" "', '"\\u0000"', '"x".repeat(10000)', '"💣".repeat(100)', '"\\u202Eevil"']
    : /boolean/.test(ty) ? ["true", "false"]
    : /\[\]|Array/.test(ty) ? ["[]", "[undefined]", "Array(10000).fill(0)"]
    : ["undefined", "null", "{}", "[]", "0", '""'];
  const cases = params.length
    ? params.flatMap((p, i) => edges(p.ty).map((v) =>
        `  [${params.map((q, j) => j === i ? v : "/* valid */ undefined").join(", ")}], // ${p.n} edge`))
    : ["  [],"];
  return [`// Boundary fuzz cases for ${name} — each must not crash or corrupt state:`,
    `const ${name}Edges = [`, ...cases, "];",
    `for (const args of ${name}Edges) {`,
    `  try { await ${name}(...args); } catch (e) { /* typed rejection is a pass */ }`,
    "}"].join("\n");
}

// 9. Env contract: every env read becomes validated, documented config.
function novelEnvContract(t) {
  const names = [...new Set([
    ...[...String(t).matchAll(/(?:process\.env|Deno\.env\.get\(|import\.meta\.env)\.?\[?['"]?([A-Z][A-Z0-9_]{2,})/g)].map((m) => m[1]),
  ])].sort();
  if (!names.length) return "// env contract: no environment reads found";
  const rows = names.map((n) => {
    const secret = /KEY|SECRET|TOKEN|PASSWORD|PRIVATE/.test(n);
    const num = /PORT|COUNT|LIMIT|TIMEOUT|SIZE|MAX|MIN/.test(n);
    return `  ${n}: ${num ? "num" : "str"}(${JSON.stringify(n)})${secret ? ", // secret: never log" : ""},`;
  });
  return ["// Typed env contract — fail at boot, not at 3am:",
    "const req = (n: string) => { const v = Deno.env.get(n) ?? process.env[n];",
    "  if (!v) throw new Error(`missing env ${n}`); return v; };",
    "const str = req, num = (n: string) => { const v = Number(req(n));",
    "  if (!Number.isFinite(v)) throw new Error(`env ${n} must be a number`); return v; };",
    "export const config = Object.freeze({", ...rows, "});",
    "// .env.example:", ...names.map((n) => `// ${n}=`)].join("\n");
}

// 10. Error taxonomy from throws: stringly errors become typed, coded, alertable.
function novelErrorTaxonomy(t) {
  const msgs = [...new Set([...String(t).matchAll(/throw new (?:Error|TypeError|RangeError)\s*\(\s*['"`]([^'"`]{3,80})['"`]/g)]
    .map((m) => m[1]))];
  if (!msgs.length) return "// error taxonomy: no literal throws found";
  const cls = (s) => s.replace(/[^a-zA-Z0-9]+(.)/g, (_x, c) => c.toUpperCase())
    .replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, "").slice(0, 40) + "Error";
  return ["// Typed errors — catch by class, alert by code, never parse messages:",
    "export class AppError extends Error { constructor(readonly code: string, msg: string) { super(msg); } }",
    ...msgs.map((msg, i) =>
      `export class ${cls(msg)} extends AppError { constructor() { super("E${1000 + i}", ${JSON.stringify(msg)}); } }`),
  ].join("\n");
}

// 11. Log redactor: secrets stop leaking into logs by construction.
function novelLogRedactor(t) {
  if (!/console\.(?:log|info|warn|error|debug)\s*\(/.test(t)) return t;
  let out = String(t).replace(/console\.(log|info|warn|error|debug)\s*\(([^;\n]*?(?:password|token|secret|apiKey|authorization|cookie|ssn|card)[^;\n]*?)\)/gi,
    (_w, level, arg) => `console.${level}(redact(${arg.trim()}))`);
  if (out !== t && !/function redact\b/.test(out)) {
    out = ["const redact = (v: unknown): unknown => {",
      "  if (Array.isArray(v)) return v.map(redact);",
      "  if (v && typeof v === \"object\") return Object.fromEntries(Object.entries(v).map(([k, x]) =>",
      "    [/pass|token|secret|key|auth|cookie|ssn|card/i.test(k) ? k : k,",
      "     /pass|token|secret|key|auth|cookie|ssn|card/i.test(k) ? \"[redacted]\" : redact(x)]));",
      "  return v; };", out].join("\n");
  }
  return out;
}

// 12. Cache-coherence audit: keys written vs keys invalidated.
function novelCacheCoherence(t) {
  const grab = (re) => new Set([...String(t).matchAll(re)].map((m) => m[1]));
  const set = grab(/\bcache\.set\s*\(\s*['"`]([^'"`]+)['"`]/g);
  const get = grab(/\bcache\.get\s*\(\s*['"`]([^'"`]+)['"`]/g);
  const del = grab(/\bcache\.(?:delete|del|invalidate)\s*\(\s*['"`]([^'"`]+)['"`]/g);
  const rows = [
    ...[...set].filter((k) => !del.has(k)).map((k) => `  "${k}" set but never invalidated — stale forever? TTL?`),
    ...[...get].filter((k) => !set.has(k)).map((k) => `  "${k}" read but never set here — typo or other writer?`),
    ...[...del].filter((k) => !set.has(k)).map((k) => `  "${k}" invalidated but never set here — dead invalidation`),
  ];
  return nvHead("Cache-coherence audit:", rows,
    set.size ? "  ✓ every literal key is set, read and invalidated" : "  no literal cache keys found");
}

// 13. Race-window detector: await between read and write of shared state.
function novelRaceWindows(t) {
  const lines = nvLines(t), rows = [];
  lines.forEach((line, i) => {
    const read = line.match(/(?:const|let|var)\s+(\w+)\s*=\s*(?:this\.|state\.|store\.|cache\.get|db\.)/);
    if (!read) return;
    const window_ = lines.slice(i + 1, i + 8).join("\n");
    if (/\bawait\b/.test(window_) && new RegExp(`\\b${read[1]}\\b`).test(window_.split(/\bawait\b/)[1] || ""))
      rows.push(`  L${i + 1} ${read[1]} read, then await, then used — another task may have changed it`);
  });
  return nvHead("Race windows (check-then-act across await):", rows);
}

// 14. PII flow map: sensitive fields and where they can escape.
function novelPiiFlow(t) {
  const sensitive = /\b(email|password|ssn|social|phone|address|dob|birth|card|iban|passport|token|secret)\w*\b/i;
  const sinks = [
    [/console\.\w+\s*\(/, "LOG"], [/localStorage|sessionStorage/, "WEB STORAGE"],
    [/fetch\s*\(|axios|XMLHttpRequest/, "NETWORK"], [/innerHTML|document\.write/, "DOM/XSS"],
    [/analytics|track\s*\(|gtag/, "ANALYTICS"], [/throw new Error/, "ERROR MSG"],
  ];
  const rows = nvLines(t).flatMap((line, i) => {
    if (!sensitive.test(line)) return [];
    return sinks.filter(([re]) => re.test(line))
      .map(([, k]) => `  L${i + 1} sensitive data → ${k}: ${line.trim().slice(0, 80)}`);
  });
  return nvHead("PII flow map — every row needs a lawful reason:", rows);
}

// 15. SQL rollback planner: the undo nobody writes until production.
function novelSqlRollback(t) {
  const rows = [
    ...nvScan(t, /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["'`]?(\w+)/gi,
      (m, l) => `  L${l} rollback: DROP TABLE IF EXISTS ${m[1]};`),
    ...nvScan(t, /ALTER TABLE\s+["'`]?(\w+)["'`]?\s+ADD COLUMN\s+["'`]?(\w+)/gi,
      (m, l) => `  L${l} rollback: ALTER TABLE ${m[1]} DROP COLUMN ${m[2]};`),
    ...nvScan(t, /CREATE (?:UNIQUE )?INDEX\s+(?:IF NOT EXISTS\s+)?["'`]?(\w+)/gi,
      (m, l) => `  L${l} rollback: DROP INDEX IF EXISTS ${m[1]};`),
    ...nvScan(t, /\bDROP TABLE\s+(?:IF EXISTS\s+)?["'`]?(\w+)/gi,
      (m, l) => `  L${l} ⚠ DROP TABLE ${m[1]} is IRREVERSIBLE — snapshot first, expand-contract instead`),
    ...nvScan(t, /\bDELETE FROM\s+["'`]?(\w+)(?![^;]*\bWHERE\b)/gi,
      (m, l) => `  L${l} ⚠ DELETE FROM ${m[1]} without WHERE in statement — full-table wipe?`),
    ...nvScan(t, /\bUPDATE\s+["'`]?(\w+)(?![^;]*\bWHERE\b)/gi,
      (m, l) => `  L${l} ⚠ UPDATE ${m[1]} without WHERE in statement — every row changes`),
  ];
  return nvHead("Rollback plan (write it before you run it):", rows, "  no DDL/DML found");
}

// 16. ReDoS audit: regexes an attacker can turn into a CPU fire.
function novelRegexDos(t) {
  const rows = [];
  for (const m of String(t).matchAll(/\/((?:\\.|[^\/\\\n])+)\/[gimsuy]*/g)) {
    const body = m[1];
    if (/(\([^)]*[+*][^)]*\))[+*]/.test(body) || /(\.\*){2,}/.test(body) || /(\.\+){2,}/.test(body))
      rows.push(`  L${nvAt(t, m.index)} nested quantifier /${body}/ — catastrophic backtracking risk`);
    else if (/\(\?:[^)]*\|[^)]*\)[+*]/.test(body) && /\|/.test(body))
      rows.push(`  L${nvAt(t, m.index)} quantified alternation /${body}/ — check overlap between branches`);
  }
  return nvHead("ReDoS audit (cap input length, anchor, avoid nested quantifiers):", rows);
}

// 17. Confusable audit: invisible/homoglyph code — supply-chain tripwire.
function novelConfusableAudit(t) {
  const rows = [];
  const invisible = { "\u200B": "zero-width space", "\u200C": "ZWNJ", "\u200D": "ZWJ",
    "\uFEFF": "BOM", "\u202E": "RTL override", "\u00AD": "soft hyphen" };
  nvLines(t).forEach((line, i) => {
    for (const [ch, name] of Object.entries(invisible))
      if (line.includes(ch)) rows.push(`  L${i + 1} ${name} (U+${ch.codePointAt(0).toString(16).toUpperCase()}) hidden in line`);
    for (const m of line.matchAll(/[A-Za-z_$][\w$]*[^\x00-\x7F][\w$]*/g))
      rows.push(`  L${i + 1} non-ASCII identifier "${m[0]}" — homoglyph impersonation risk`);
  });
  return nvHead("Confusable/invisible-code audit:", rows, "  ✓ no invisible or homoglyph identifiers");
}

// 18. N+1 detector: awaited I/O inside iteration.
function novelNPlusOne(t) {
  const lines = nvLines(t), rows = [];
  let depth = 0;
  lines.forEach((line, i) => {
    if (/\b(?:for|while)\s*\(|\.forEach\s*\(|\.map\s*\(\s*async/.test(line)) depth = Math.max(depth, 1);
    if (depth > 0 && /\bawait\b[^;\n]*(?:fetch|query|find|get|load|request)\b/.test(line))
      rows.push(`  L${i + 1} awaited I/O inside a loop: ${line.trim().slice(0, 80)} — batch it (IN clause / Promise.all with cap)`);
    if (/^\s*\}/.test(line) && depth > 0) depth--;
  });
  return nvHead("N+1 / serial-I/O audit:", rows);
}

// 19. Authz-gap audit: handlers that never check who is asking.
function novelAuthzGaps(t) {
  const rows = [];
  const handler = /(?:app|router|server)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/g;
  for (const m of String(t).matchAll(handler)) {
    const body = String(t).slice(m.index, m.index + 600);
    if (!/auth|session|token|permission|role|guard|requireUser|currentUser/i.test(body))
      rows.push(`  L${nvAt(t, m.index)} ${m[1].toUpperCase()} ${m[2]} — no auth check in handler window`);
  }
  return nvHead("Authorization-gap audit (authentication ≠ authorization):", rows,
    "  ✓ every route handler window mentions an auth check (or no routes found)");
}

// 20. Leak-pattern audit: subscriptions without teardown.
function novelLeakPatterns(t) {
  const pairs = [
    [/addEventListener\s*\(/g, /removeEventListener\s*\(/g, "addEventListener", "removeEventListener"],
    [/setInterval\s*\(/g, /clearInterval\s*\(/g, "setInterval", "clearInterval"],
    [/\.subscribe\s*\(/g, /unsubscribe\s*\(/g, "subscribe", "unsubscribe"],
    [/new MutationObserver\s*\(/g, /\.disconnect\s*\(/g, "MutationObserver", "disconnect"],
    [/requestAnimationFrame\s*\(/g, /cancelAnimationFrame\s*\(/g, "requestAnimationFrame", "cancelAnimationFrame"],
  ];
  const rows = pairs.flatMap(([open, close, a, b]) => {
    const o = [...String(t).matchAll(open)].length, c = [...String(t).matchAll(close)].length;
    return o > c ? [`  ${a} x${o} vs ${b} x${c} — ${o - c} teardown(s) missing`] : [];
  });
  return nvHead("Leak-pattern audit (every open needs a close):", rows,
    "  ✓ opens and teardowns balance");
}

const NOVEL_CATALOG = [
  ["Novel: Invariant ledger (mined contract)", "invariants", "report"],
  ["Novel: Failure-mode matrix", "failures", "report"],
  ["Novel: Blast-radius report", "blast", "report"],
  ["Novel: Time-bomb audit", "timebombs", "report"],
  ["Novel: Money-math audit", "money", "report"],
  ["Novel: Inject idempotency keys into mutating fetch", "idempotency", "transform"],
  ["Novel: Wire AbortSignal cancellation", "cancellation", "transform"],
  ["Novel: Boundary fuzzer from signature", "fuzzer", "insert-sel"],
  ["Novel: Typed env contract from env reads", "env", "insert-file"],
  ["Novel: Typed error taxonomy from throws", "errors", "insert-file"],
  ["Novel: Redact sensitive logs", "redact", "transform"],
  ["Novel: Cache-coherence audit", "cache", "report"],
  ["Novel: Race-window detector", "races", "report"],
  ["Novel: PII flow map", "pii", "report"],
  ["Novel: SQL rollback planner", "rollback", "report"],
  ["Novel: ReDoS audit", "redos", "report"],
  ["Novel: Confusable/invisible-code audit", "confusables", "report"],
  ["Novel: N+1 serial-I/O detector", "nplus1", "report"],
  ["Novel: Authorization-gap audit", "authz", "report"],
  ["Novel: Leak-pattern audit", "leaks", "report"],
];
const NOVEL_FNS = {
  invariants: novelInvariantMiner, failures: novelFailureMatrix, blast: novelBlastRadius,
  timebombs: novelTimeBombAudit, money: novelMoneyMathAudit,
  idempotency: novelIdempotencyInjector, cancellation: novelCancellationWirer,
  fuzzer: novelBoundaryFuzzer, env: novelEnvContract, errors: novelErrorTaxonomy,
  redact: novelLogRedactor, cache: novelCacheCoherence, races: novelRaceWindows,
  pii: novelPiiFlow, rollback: novelSqlRollback, redos: novelRegexDos,
  confusables: novelConfusableAudit, nplus1: novelNPlusOne,
  authz: novelAuthzGaps, leaks: novelLeakPatterns,
};
function novelRun(id, text) {
  const fn = NOVEL_FNS[id];
  if (!fn) throw new Error(`unknown novel feature: ${id}`);
  return fn(String(text ?? ""));
}
globalThis.editorNovelCore = { NOVEL_CATALOG, novelRun, ...NOVEL_FNS };
