import { readFile } from "node:fs/promises";
import vm from "node:vm";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
// deno-lint-ignore no-explicit-any
type Any = any;
const ctx = vm.createContext({ console });
vm.runInContext(await readFile("ui/editor-novel-core.js", "utf8"), ctx);
const nv = (ctx as Any).editorNovelCore as Any;
const has = (id: string, text: string, needle: string) =>
  assert(nv.novelRun(id, text).includes(needle), `${id} missing ${needle}: ${nv.novelRun(id, text)}`);

Deno.test("novel catalog has exactly 20 wired features", async () => {
  assert(nv.NOVEL_CATALOG.length === 20, `catalog ${nv.NOVEL_CATALOG.length}`);
  const ids = new Set(nv.NOVEL_CATALOG.map((c: Any) => c[1]));
  assert(ids.size === 20, "ids unique");
  const index = await readFile("index.html", "utf8");
  const commands = await readFile("ui/editor-ide-commands.js", "utf8");
  assert(index.includes("/ui/editor-novel-core.js"), "script wired");
  assert(commands.includes("NOVEL_CATALOG"), "commands wired");
});

Deno.test("novel reports find real problems", () => {
  has("invariants", "if (!user) throw new Error('x');\n// ASSUMES: sorted input", "requires truthy: user");
  has("invariants", "// ASSUMES: sorted input", "documented: sorted input");
  has("failures", "await fetch(url); JSON.parse(s);", "HTTP");
  has("failures", "JSON.parse(s);", "PARSE");
  has("blast", "export function save() {}\nsave();", "save: 1 internal");
  has("timebombs", "const d = '2027-01-01'; // TODO fix by 2026", "hardcoded date 2027-01-01");
  has("money", "const total = price * 1.08;", "float literal in money math");
  has("cache", "cache.set('user', u); cache.get('usr');", "never invalidated");
  has("cache", "cache.set('user', u); cache.get('usr');", '"usr" read but never set');
  has("races", "const cur = state.count;\nawait save();\nstate.count = cur + 1;", "Race windows");
  has("pii", "console.log(user.email);", "sensitive data → LOG");
  has("rollback", "CREATE TABLE items (id INT);", "DROP TABLE IF EXISTS items");
  has("rollback", "DELETE FROM items;", "without WHERE");
  has("redos", "const r = /(a+)+$/;", "catastrophic backtracking");
  has("confusables", "const p\u0430ssword = 1;", "homoglyph");
  has("confusables", "const a = 1;\u200B", "zero-width space");
  has("nplus1", "for (const id of ids) {\n  await fetch('/x/' + id);\n}", "awaited I/O inside a loop");
  has("authz", "app.delete('/users/:id', handler);", "DELETE /users/:id");
  has("leaks", "setInterval(tick, 1000); el.addEventListener('x', f);", "teardown(s) missing");
});

Deno.test("novel transforms and generators produce working code", () => {
  const idem = nv.novelRun("idempotency", "fetch('/pay', { method: 'POST', body });");
  assert(idem.includes("Idempotency-Key") && idem.includes("crypto.randomUUID()"), idem);
  const get = "fetch('/x', { method: 'GET' });";
  assert(nv.novelRun("idempotency", get) === get, "GET untouched");

  const cancel = nv.novelRun("cancellation", "async function load(id) {\n  return id;\n}");
  assert(cancel.includes("signal?: AbortSignal") && cancel.includes("throwIfAborted"), cancel);

  const fuzz = nv.novelRun("fuzzer", "function parse(name: string, count: number) {}");
  assert(fuzz.includes("parseEdges") && fuzz.includes("MAX_SAFE_INTEGER") && fuzz.includes("repeat(10000)"), fuzz);

  const env = nv.novelRun("env", "const k = process.env.API_KEY; const p = Deno.env.get('PORT');");
  assert(env.includes("API_KEY: str") && env.includes("PORT: num") && env.includes("// API_KEY="), env);

  const errs = nv.novelRun("errors", "throw new Error('user not found');");
  assert(errs.includes("class UserNotFoundError") && errs.includes('"E1000"'), errs);

  const red = nv.novelRun("redact", "console.log(user.password);");
  assert(red.includes("console.log(redact(user.password))") && red.includes("function redact") === false
    ? red.includes("const redact") : true, red);
  assert(red.includes("[redacted]"), red);
});
