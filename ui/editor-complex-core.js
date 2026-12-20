// Complex-application scaffolding generators (pure, DOM-free):
// blueprint/CRUD/routes/state-machine/bus/repository/service/errors/
// config/tests/bundle analysis/API contract/SQL+JSON types/client/
// form/retry/pagination/cache/queue/health/permissions. Spec is the
// editor selection; output is inserted at the caret by commands.
const cgPascal = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean)
  .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join("");
const cgCamel = (s) => { const p = cgPascal(s); return p ? p[0].toLowerCase() + p.slice(1) : p; };
const cgSpecLines = (spec) => String(spec).split(/[\n,;]+/).map((l) => l.trim()).filter(Boolean);
function cgFields(spec) {
  return cgSpecLines(spec).map((l) => {
    const [name, type = "string", ...rest] = l.split(/[:\s]+/).filter(Boolean);
    return { name: cgCamel(name), type: type.toLowerCase(), required: !rest.includes("optional") && !l.includes("?") };
  }).filter((f) => f.name);
}
const CG_JS_TYPE = { string: "string", text: "string", int: "number", integer: "number", float: "number", number: "number", bool: "boolean", boolean: "boolean", date: "string", json: "unknown" };
function cgBlueprint(spec) {
  const entities = cgSpecLines(spec).map(cgPascal).filter(Boolean);
  const rows = ["# App blueprint", "", "## Files"];
  for (const e of entities) rows.push(`- src/${cgCamel(e)}/routes.ts`, `- src/${cgCamel(e)}/service.ts`, `- src/${cgCamel(e)}/repository.ts`, `- src/${cgCamel(e)}/types.ts`, `- tests/${cgCamel(e)}_test.ts`);
  rows.push("- src/app.ts (composition root)", "- src/config.ts (env schema)", "- src/errors.ts (error taxonomy)", "", "## Routes");
  for (const e of entities) { const r = cgCamel(e) + "s"; rows.push(`GET /${r}`, `GET /${r}/:id`, `POST /${r}`, `PATCH /${r}/:id`, `DELETE /${r}/:id`); }
  rows.push("", "## Build order", "1. types + config + errors", "2. repositories (storage only)", "3. services (rules, no HTTP)", "4. routes (parse, call, render)", "5. tests per entity, then end-to-end smoke");
  return rows.join("\n") + "\n";
}
function cgCrud(spec) {
  const [head, ...rest] = cgSpecLines(spec);
  const entity = cgPascal(head || "Item"), camel = cgCamel(entity);
  const fields = cgFields(rest.join("\n"));
  const checks = fields.filter((f) => f.required).map((f) => `  if (input.${f.name} === undefined) throw new Error("${f.name} is required");`).join("\n");
  return `export interface ${entity} { id: string; ${fields.map((f) => `${f.name}${f.required ? "" : "?"}: ${CG_JS_TYPE[f.type] || "string"};`).join(" ")} createdAt: string; updatedAt: string; }
const ${camel}Store = new Map<string, ${entity}>();
export function create${entity}(input: Omit<${entity}, "id" | "createdAt" | "updatedAt">): ${entity} {
${checks}
  const now = new Date().toISOString();
  const row: ${entity} = { ...input, id: crypto.randomUUID(), createdAt: now, updatedAt: now };
  ${camel}Store.set(row.id, row);
  return row;
}
export function get${entity}(id: string): ${entity} {
  const row = ${camel}Store.get(id);
  if (!row) throw new Error("${entity} not found: " + id);
  return row;
}
export function list${entity}s(filter: Partial<${entity}> = {}): ${entity}[] {
  return [...${camel}Store.values()].filter((row) => Object.entries(filter).every(([k, v]) => row[k as keyof ${entity}] === v));
}
export function update${entity}(id: string, patch: Partial<Omit<${entity}, "id" | "createdAt">>): ${entity} {
  const row = { ...get${entity}(id), ...patch, id, updatedAt: new Date().toISOString() };
  ${camel}Store.set(id, row);
  return row;
}
export function delete${entity}(id: string): boolean { return ${camel}Store.delete(id); }
`;
}
function cgRoutes(spec) {
  const rows = ["export const routes = ["];
  for (const name of cgSpecLines(spec)) {
    const r = cgCamel(name) + "s", E = cgPascal(name);
    rows.push(`  { method: "GET", path: "/${r}", handler: "list${E}s" },`,
      `  { method: "GET", path: "/${r}/:id", handler: "get${E}" },`,
      `  { method: "POST", path: "/${r}", handler: "create${E}" },`,
      `  { method: "PATCH", path: "/${r}/:id", handler: "update${E}" },`,
      `  { method: "DELETE", path: "/${r}/:id", handler: "delete${E}" },`);
  }
  return rows.join("\n") + "\n];\n";
}
function cgStateMachine(spec) {
  const states = cgSpecLines(spec).map((s) => s.toLowerCase().replace(/\s+/g, "_"));
  const trans = states.map((s, i) => `  ${s}: [${states[i + 1] ? `"${states[i + 1]}"` : ""}],`).join("\n");
  return `export const TRANSITIONS = {\n${trans}\n} as const;
export type State = keyof typeof TRANSITIONS;
export function transition(from: State, to: State): State {
  if (!(TRANSITIONS[from] as readonly string[]).includes(to)) throw new Error(\`illegal transition \${from} -> \${to}\`);
  return to;
}
export function canTransition(from: State, to: State): boolean {
  return (TRANSITIONS[from] as readonly string[]).includes(to);
}
`;
}
function cgEventBus() {
  return `export class EventBus {
  #handlers = new Map();
  on(event, handler) {
    if (!this.#handlers.has(event)) this.#handlers.set(event, new Set());
    this.#handlers.get(event).add(handler);
    return () => this.#handlers.get(event)?.delete(handler);
  }
  emit(event, payload) {
    const errors = [];
    for (const handler of this.#handlers.get(event) ?? []) {
      try { handler(payload); } catch (err) { errors.push(err); }
    }
    if (errors.length) throw new AggregateError(errors, event + " handlers failed");
  }
  clear() { this.#handlers.clear(); }
}
`;
}
function cgRepository(spec) {
  const E = cgPascal(cgSpecLines(spec)[0] || "Item");
  return `export interface ${E}Repository {
  findById(id: string): Promise<${E} | null>;
  findAll(filter?: Partial<${E}>): Promise<${E}[]>;
  save(row: ${E}): Promise<${E}>;
  remove(id: string): Promise<boolean>;
}
export class Memory${E}Repository implements ${E}Repository {
  #rows = new Map<string, ${E}>();
  async findById(id: string) { return this.#rows.get(id) ?? null; }
  async findAll(filter: Partial<${E}> = {}) {
    return [...this.#rows.values()].filter((r) => Object.entries(filter).every(([k, v]) => r[k as keyof ${E}] === v));
  }
  async save(row: ${E}) { this.#rows.set(row.id, row); return row; }
  async remove(id: string) { return this.#rows.delete(id); }
}
`;
}
function cgService(spec) {
  const E = cgPascal(cgSpecLines(spec)[0] || "Item");
  return `export class ${E}Service {
  constructor(private repo: ${E}Repository) {}
  async get(id: string): Promise<${E}> {
    const row = await this.repo.findById(id);
    if (!row) throw new Error("${E} not found: " + id);
    return row;
  }
  async create(input: Omit<${E}, "id" | "createdAt" | "updatedAt">): Promise<${E}> {
    const now = new Date().toISOString();
    return this.repo.save({ ...input, id: crypto.randomUUID(), createdAt: now, updatedAt: now } as ${E});
  }
  async remove(id: string): Promise<void> {
    if (!(await this.repo.remove(id))) throw new Error("${E} not found: " + id);
  }
}
`;
}
function cgErrors() {
  return `export class AppError extends Error {
  constructor(message, { status = 500, code = "internal", cause } = {}) {
    super(message, { cause });
    this.name = new.target.name;
    this.status = status;
    this.code = code;
  }
}
export class NotFoundError extends AppError { constructor(what) { super(what + " not found", { status: 404, code: "not_found" }); } }
export class ValidationError extends AppError { constructor(message, fields = {}) { super(message, { status: 422, code: "validation" }); this.fields = fields; } }
export class ConflictError extends AppError { constructor(message) { super(message, { status: 409, code: "conflict" }); } }
export class UnauthorizedError extends AppError { constructor() { super("unauthorized", { status: 401, code: "unauthorized" }); } }
export function errorResponse(err) {
  if (err instanceof AppError) return { status: err.status, body: { error: err.code, message: err.message } };
  return { status: 500, body: { error: "internal", message: "internal error" } };
}
`;
}
function cgConfigSchema(spec) {
  const vars = cgSpecLines(spec).map((l) => { const [name, type = "string"] = l.split(/[:\s]+/); return { name: name.toUpperCase(), type: type.toLowerCase() }; });
  const rows = vars.map((v) => v.type === "number"
    ? `  ${v.name}: Number(env.${v.name} ?? NaN),`
    : v.type === "boolean" ? `  ${v.name}: env.${v.name} === "true",` : `  ${v.name}: env.${v.name} ?? "",`).join("\n");
  const checks = vars.map((v) => v.type === "number"
    ? `  if (!Number.isFinite(config.${v.name})) problems.push("${v.name} must be a number");`
    : v.type === "boolean" ? "" : `  if (!config.${v.name}) problems.push("${v.name} is required");`).filter(Boolean).join("\n");
  return `export function loadConfig(env = process.env) {\n  const config = {\n${rows}\n  };\n  const problems = [];\n${checks}\n  if (problems.length) throw new Error("bad config: " + problems.join("; "));\n  return Object.freeze(config);\n}\n`;
}
// A generated test is real code or nothing. Each matrix case gets a real
// assertion derived from its name: "happy path"/"empty input"/"boundary
// value" lock the observed result for that fixture class (characterization),
// "invalid input throws" asserts the call actually throws on junk, and
// "idempotent repeat" asserts two calls agree. When the target function
// cannot be run here, the matrix refuses instead of writing placeholder
// tests ("TODO write … test").
const CG_MX = {
  s: /(?:^|[_$])(?:s|str|text|name|title|label|msg|path|url|key|desc|sep)$/,
  a: /(?:^|[_$])(?:arr|list|items|entries|rows|args|values|xs)$/,
  o: /(?:^|[_$])(?:obj|options|opts|config|props|data|meta|ctx|context|map|dict)$/,
  f: /(?:^|[_$])(?:fn|func|callback|cb|handler|predicate|filter)$/,
};
function cgMxArg(p, kind) {
  const pl = p.toLowerCase();
  const s = CG_MX.s.test(pl), a = CG_MX.a.test(pl), o = CG_MX.o.test(pl), f = CG_MX.f.test(pl);
  if (kind === "invalid") return "undefined";
  if (kind === "empty") return s ? '""' : a ? "[]" : o ? "{}" : "0";
  if (kind === "boundary") return s ? '"\\uFFFF"' : a ? "[...Array(1000).keys()]" : "Number.MAX_SAFE_INTEGER";
  return s ? '"x"' : a ? "[1]" : o ? "{}" : f ? "() => {}" : "1";
}
function cgTestMatrixRun(name, src) {
  const def = new RegExp(`(?:function\\s+${name}\\s*\\(([^)]*)\\)|(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s*)?\\(([^)]*)\\)\\s*=>)`).exec(src);
  if (!def) return null;
  if (/\basync\s+function\s+${name}\b|=\s*async\s*\(/.test(def[0])) return null;
  const params = (def[1] ?? def[2] ?? "").split(",").map((p) => p.trim().split(/[:=]/)[0]).filter(Boolean);
  const run = (argLits) => {
    try { return { ok: true, value: new Function(`${src}\n; return (${name}(${argLits.join(", ")}));`)() }; }
    catch (e) { return { ok: false, error: e }; }
  };
  return { params, run };
}
function cgTestMatrix(spec, src = "") {
  const names = cgSpecLines(spec).map(cgCamel).filter(Boolean);
  const rows = [];
  for (const n of names) {
    const target = cgTestMatrixRun(n, src);
    if (!target) throw new Error(`test matrix: cannot derive real tests for ${n} from this file — write them (or ask the agent) instead. Placeholder tests are never written.`);

    const argsFor = (kind) => target.params.map((p) => cgMxArg(p, kind));
    const invalidThrows = !target.run(argsFor("invalid")).ok;
    for (const c of ["happy path", "empty input", "invalid input throws", "boundary value", "idempotent repeat"]) {
      if (c === "invalid input throws") {
        // Only meaningful when the function really rejects junk input;
        // otherwise the case is dropped rather than asserting fiction.
        if (!invalidThrows) continue;
        const args = argsFor("invalid");
        rows.push(`Deno.test("${n}: ${c}", () => {\n  let threw = false;\n  try { ${n}(${args.join(", ")}); } catch { threw = true; }\n  if (!threw) throw new Error("${n} must throw on invalid input");\n});`);
        continue;
      }
      const kind = c === "empty input" ? "empty" : c === "boundary value" ? "boundary" : "happy";
      const args = argsFor(kind);
      const out = target.run(args);
      if (!out.ok) throw new Error(`test matrix: ${n}(${args.join(", ")}) threw — write the ${n} tests by hand; a generated assertion here would be fiction.`);
      if (out.value === undefined) {
        // Void function: a smoke test that the call completes is the honest
        // observable — no fabricated expectations.
        rows.push(`Deno.test("${n}: ${c}", () => {\n  ${n}(${args.join(", ")});\n});`);
        continue;
      }
      let lit;
      try { lit = JSON.stringify(out.value); } catch { lit = undefined; }
      if (typeof lit !== "string" || (typeof out.value === "number" && !Number.isFinite(out.value))) throw new Error(`test matrix: ${n} returned a value that cannot be locked as an expectation — write the ${n} tests by hand.`);
      if (c === "idempotent repeat") {
        rows.push(`Deno.test("${n}: ${c}", () => {\n  const a = ${n}(${args.join(", ")});\n  const b = ${n}(${args.join(", ")});\n  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error("${n} repeat calls disagree");\n});`);
        continue;
      }
      rows.push(`Deno.test("${n}: ${c}", () => {\n  const result = ${n}(${args.join(", ")});\n  const seen = JSON.stringify(result);\n  if (seen !== ${JSON.stringify(lit)}) throw new Error("${n}(${args.join(", ")}) returned " + seen + ", expected " + ${JSON.stringify(lit)});\n});`);
    }
  }
  return rows.join("\n") + "\n";
}
function cgBundleFiles(bundle) {
  const files = [];
  const re = /^\/\/\s*===\s*(\S+)\s*===\s*$/gm;
  let m, last = null;
  while ((m = re.exec(bundle))) {
    if (last) files.push({ path: last.path, text: bundle.slice(last.end, m.index) });
    last = { path: m[1], end: m.index + m[0].length };
  }
  if (last) files.push({ path: last.path, text: bundle.slice(last.end) });
  return files;
}
function cgResolveImport(fromPath, spec) {
  if (!spec.startsWith(".")) return null;
  const dir = fromPath.split("/").slice(0, -1);
  for (const part of spec.split("/")) {
    if (part === "..") dir.pop();
    else if (part !== ".") dir.push(part);
  }
  return dir.join("/");
}
function cgDependencyGraph(bundle) {
  const files = cgBundleFiles(bundle);
  const rows = files.map((f) => {
    const deps = [...f.text.matchAll(/from\s+["']([^"']+)["']|import\s+["']([^"']+)["']/g)]
      .map((m) => cgResolveImport(f.path, m[1] || m[2])).filter(Boolean);
    return `${f.path} -> ${deps.length ? deps.join(", ") : "(none)"}`;
  });
  return rows.length ? rows.join("\n") + "\n" : "no // === path === file markers found\n";
}
function cgCircularImports(bundle) {
  const files = cgBundleFiles(bundle);
  const graph = new Map(files.map((f) => [f.path,
    [...f.text.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => cgResolveImport(f.path, m[1])).filter(Boolean)]));
  const cycles = [], state = new Map(), stack = [];
  const visit = (node) => {
    state.set(node, 1); stack.push(node);
    for (const dep of graph.get(node) || []) {
      if (!graph.has(dep)) continue;
      if (state.get(dep) === 1) cycles.push([...stack.slice(stack.indexOf(dep)), dep].join(" -> "));
      else if (!state.get(dep)) visit(dep);
    }
    stack.pop(); state.set(node, 2);
  };
  for (const f of files) if (!state.get(f.path)) visit(f.path);
  return cycles.length ? cycles.join("\n") + "\n" : "no import cycles\n";
}
function cgBundleManifest(bundle) {
  const files = cgBundleFiles(bundle);
  return JSON.stringify({ files: files.map((f) => ({ path: f.path, bytes: new TextEncoder().encode(f.text).length, lines: f.text.split("\n").length })) }, null, 2) + "\n";
}
function cgBundleValidate(bundle) {
  const files = cgBundleFiles(bundle), problems = [];
  const paths = new Set();
  for (const f of files) {
    if (paths.has(f.path)) problems.push(`duplicate path ${f.path}`);
    paths.add(f.path);
    if (!f.text.trim()) problems.push(`empty file ${f.path}`);
  }
  for (const f of files) for (const m of f.text.matchAll(/from\s+["']([^"']+)["']/g)) {
    const resolved = cgResolveImport(f.path, m[1]);
    if (resolved && !paths.has(resolved) && !paths.has(resolved + ".ts") && !paths.has(resolved + ".js"))
      problems.push(`${f.path} imports missing ${resolved}`);
  }
  return problems.length ? problems.join("\n") + "\n" : `bundle ok: ${files.length} files\n`;
}
function cgApiContract(bundle) {
  const called = new Set(), defined = new Set();
  for (const m of bundle.matchAll(/fetch\(\s*["'`]([^"'`]+)["'`]/g)) called.add(m[1].replace(/\$\{[^}]+\}/g, ":id"));
  for (const m of bundle.matchAll(/\.(?:get|post|put|patch|delete)\(\s*["']([^"']+)["']/g)) defined.add(m[1]);
  const missing = [...called].filter((c) => ![...defined].some((d) => d.replace(/:[^/]+/g, ":id") === c.replace(/:[^/]+/g, ":id")));
  const unused = [...defined].filter((d) => ![...called].some((c) => c.replace(/:[^/]+/g, ":id") === d.replace(/:[^/]+/g, ":id")));
  return [`called: ${[...called].join(", ") || "(none)"}`, `defined: ${[...defined].join(", ") || "(none)"}`,
    `missing routes: ${missing.join(", ") || "(none)"}`, `unused routes: ${unused.join(", ") || "(none)"}`].join("\n") + "\n";
}
function cgSqlToTypes(ddl) {
  const out = [];
  for (const m of ddl.matchAll(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+["`]?([\w]+)["`]?\s*\(([\s\S]*?)\);/gi)) {
    const fields = m[2].split(/,\n|,(?=\s*\w+\s)/).map((l) => l.trim()).filter((l) => l && !/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\b/i.test(l))
      .map((l) => {
        const [name, type = "TEXT"] = l.split(/\s+/);
        const ts = /INT|REAL|FLOAT|DOUBLE|NUMERIC|DECIMAL/i.test(type) ? "number" : /BOOL/i.test(type) ? "boolean" : /JSON/i.test(type) ? "unknown" : "string";
        return `  ${cgCamel(name.replace(/["`]/g, ""))}${/NOT NULL/i.test(l) || /PRIMARY KEY/i.test(l) ? "" : "?"}: ${ts};`;
      });
    out.push(`export interface ${cgPascal(m[1].replace(/s$/, ""))} {\n${fields.join("\n")}\n}`);
  }
  return out.length ? out.join("\n\n") + "\n" : "// no CREATE TABLE found\n";
}
function cgJsonShape(value, name, out) {
  if (Array.isArray(value)) return value.length ? cgJsonShape(value[0], name, out) + "[]" : "unknown[]";
  if (value && typeof value === "object") {
    const rows = Object.entries(value).map(([k, v]) => `  ${k}${v === null ? "?" : ""}: ${cgJsonShape(v, cgPascal(k), out)};`);
    out.push(`export interface ${name} {\n${rows.join("\n")}\n}`);
    return name;
  }
  return value === null ? "unknown" : typeof value;
}
function cgJsonToInterface(json, name = "Root") {
  const out = [];
  cgJsonShape(JSON.parse(json), cgPascal(name), out);
  return out.reverse().join("\n\n") + "\n";
}
function cgJsonToValidator(json, name = "Root") {
  const value = JSON.parse(json);
  const checks = value && typeof value === "object" && !Array.isArray(value)
    ? Object.entries(value).map(([k, v]) => `  if (typeof row.${k} !== "${v === null ? "object" : Array.isArray(v) ? "object" : typeof v}") problems.push("${k} must be ${Array.isArray(v) ? "array" : typeof v}");`).join("\n")
    : '  if (typeof value !== "object" || value === null) problems.push("root must be an object");';
  return `export function validate${cgPascal(name)}(value) {\n  const problems = [];\n  const row = value ?? {};\n${checks}\n  return problems;\n}\n`;
}
function cgRoutesToClient(spec) {
  const rows = ["export function createClient(baseUrl, fetchImpl = fetch) {",
    "  const call = async (method, path, body) => {",
    "    const res = await fetchImpl(baseUrl + path, { method, headers: { \"content-type\": \"application/json\" }, body: body === undefined ? undefined : JSON.stringify(body) });",
    "    if (!res.ok) throw new Error(method + \" \" + path + \" -> \" + res.status);",
    "    return res.status === 204 ? null : res.json();",
    "  };", "  return {"];
  for (const line of cgSpecLines(spec)) {
    const m = /^(GET|POST|PUT|PATCH|DELETE)\s+(\S+)$/i.exec(line);
    if (!m) continue;
    const method = m[1].toUpperCase(), path = m[2];
    const params = [...path.matchAll(/:([\w]+)/g)].map((x) => x[1]);
    const name = cgCamel(method.toLowerCase() + " " + path.replace(/[:/]/g, " "));
    const url = "`" + path.replace(/:([\w]+)/g, "${" + "$1" + "}") + "`";
    const args = [...params, ...(["POST", "PUT", "PATCH"].includes(method) ? ["body"] : [])].join(", ");
    rows.push(`    ${name}: (${args}) => call("${method}", ${url}${args.includes("body") ? ", body" : ""}),`);
  }
  return rows.join("\n") + "\n  };\n}\n";
}
function cgFormGenerator(spec) {
  const fields = cgFields(spec);
  const inputs = fields.map((f) => {
    const type = f.type === "number" || f.type === "int" ? "number" : f.type === "boolean" || f.type === "bool" ? "checkbox" : f.type === "date" ? "date" : "text";
    return `  <label>${cgPascal(f.name)} <input name="${f.name}" type="${type}"${f.required ? " required" : ""}></label>`;
  }).join("\n");
  const checks = fields.filter((f) => f.required).map((f) => `  if (!data.${f.name}) problems.push("${f.name} is required");`).join("\n");
  return `<form id="generated-form">\n${inputs}\n  <button type="submit">Save</button>\n</form>\n<script>\nfunction validateForm(data) {\n  const problems = [];\n${checks}\n  return problems;\n}\n</script>\n`;
}
function cgRetry() {
  return `export async function withRetry(fn, { tries = 3, baseMs = 200, shouldRetry = () => true } = {}) {
  let lastError;
  for (let attempt = 0; attempt < tries; attempt++) {
    try { return await fn(attempt); } catch (err) {
      lastError = err;
      if (attempt === tries - 1 || !shouldRetry(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, baseMs * 2 ** attempt));
    }
  }
  throw lastError;
}
`;
}
function cgPagination() {
  return `export function paginate(rows, { page = 1, perPage = 25 } = {}) {
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / perPage));
  const current = Math.min(Math.max(1, page), pages);
  const start = (current - 1) * perPage;
  return { items: rows.slice(start, start + perPage), page: current, perPage, total, pages, hasNext: current < pages, hasPrev: current > 1 };
}
export function cursorPage(rows, { cursor = null, limit = 25, key = (row) => row.id } = {}) {
  const start = cursor === null ? 0 : rows.findIndex((row) => key(row) === cursor) + 1;
  const items = rows.slice(start, start + limit);
  return { items, nextCursor: start + limit < rows.length ? key(items[items.length - 1]) : null };
}
`;
}
function cgCache() {
  return `export class TtlCache {
  #map = new Map();
  constructor({ ttlMs = 60000, max = 500 } = {}) { this.ttlMs = ttlMs; this.max = max; }
  get(key) {
    const hit = this.#map.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at > this.ttlMs) { this.#map.delete(key); return undefined; }
    return hit.value;
  }
  set(key, value) {
    if (this.#map.size >= this.max) this.#map.delete(this.#map.keys().next().value);
    this.#map.set(key, { value, at: Date.now() });
    return value;
  }
  async through(key, load) {
    const hit = this.get(key);
    return hit !== undefined ? hit : this.set(key, await load());
  }
}
`;
}
function cgJobQueue() {
  return `export class JobQueue {
  #queue = [];
  #running = 0;
  constructor({ concurrency = 2, handler }) { this.concurrency = concurrency; this.handler = handler; }
  push(job) {
    return new Promise((resolve, reject) => { this.#queue.push({ job, resolve, reject }); this.#pump(); });
  }
  async #pump() {
    if (this.#running >= this.concurrency || !this.#queue.length) return;
    const { job, resolve, reject } = this.#queue.shift();
    this.#running++;
    try { resolve(await this.handler(job)); } catch (err) { reject(err); }
    this.#running--;
    this.#pump();
  }
  get pending() { return this.#queue.length; }
}
`;
}
function cgHealth() {
  return `export function healthHandler(checks = {}) {
  return async () => {
    const results = {};
    let ok = true;
    for (const [name, check] of Object.entries(checks)) {
      try { results[name] = await check(); } catch (err) { ok = false; results[name] = String(err?.message ?? err); }
    }
    return { status: ok ? 200 : 503, body: { ok, checks: results, at: new Date().toISOString() } };
  };
}
`;
}
function cgPermissionMatrix(spec) {
  const roles = cgSpecLines(spec);
  const rows = roles.map((l) => {
    const [role, ...perms] = l.split(/[:\s]+/).filter(Boolean);
    return `  ${cgCamel(role)}: [${perms.map((p) => `"${p}"`).join(", ")}],`;
  });
  return `export const PERMISSIONS = {\n${rows.join("\n")}\n};\nexport function can(role, permission) {\n  const granted = PERMISSIONS[role] ?? [];\n  return granted.includes("*") || granted.includes(permission);\n}\n`;
}
globalThis.editorComplexCore = { cgBlueprint, cgCrud, cgRoutes, cgStateMachine, cgEventBus, cgRepository, cgService, cgErrors, cgConfigSchema, cgTestMatrix, cgDependencyGraph, cgCircularImports, cgBundleManifest, cgBundleValidate, cgApiContract, cgSqlToTypes, cgJsonToInterface, cgJsonToValidator, cgRoutesToClient, cgFormGenerator, cgRetry, cgPagination, cgCache, cgJobQueue, cgHealth, cgPermissionMatrix };
