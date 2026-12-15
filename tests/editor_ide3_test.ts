import { readFile } from "node:fs/promises";
import vm from "node:vm";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = "not equal") {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
  }
}
// deno-lint-ignore no-explicit-any
type Any = any;
const ctx = vm.createContext({ console });
vm.runInContext(await readFile("ui/editor-ide3-core.js", "utf8"), ctx);
const ide3 = (ctx as Any).editorIde3Core as Any;

Deno.test("ide3 IDE features: wrap/unwrap/imports/css/links/stats/regex/rot13/reverse/table/constants", () => {
  const wrapped = ide3.ide3WrapText("  " + "word ".repeat(30).trim(), 40);
  assert(wrapped.split("\n").every((l: string) => l.length <= 40), wrapped);
  eq(ide3.ide3Unwrap("a\nb\n\nc\nd"), "a b\n\nc d");
  const grouped = ide3.ide3GroupImports('import { b } from "./b.js";\nimport fs from "node:fs";\nconst x = 1;');
  assert(grouped.indexOf("node:fs") < grouped.indexOf("./b.js"), grouped);
  assert(grouped.includes('node:fs";\n\nimport'), "blank line between groups: " + grouped);
  eq(ide3.ide3SortCssProps(".a { color: red; background: blue; }"), ".a {\n  background: blue;\n  color: red;\n}");
  eq(ide3.ide3ExtractLinks('see https://x.dev/a, mail me@x.dev "https://x.dev/a"'), ["https://x.dev/a", "me@x.dev"]);
  const stats = ide3.ide3LineStats("a b\n\nccc");
  assert(stats.includes("lines 3") && stats.some((s: string) => s.startsWith("fnv1a ")), stats.join(","));
  eq(ide3.ide3RegexTest("(\\d+)", "a12 b3")[0], '1: "12" groups ["12"]');
  assert(ide3.ide3RegexTest("(", "x")[0].startsWith("invalid regex"));
  eq(ide3.ide3Rot13(ide3.ide3Rot13("Hello, World!")), "Hello, World!");
  eq(ide3.ide3ReverseLines("abc\nde"), "cba\ned");
  eq(ide3.ide3TableAlign("a | long\nlonger | b"), "a      | long\nlonger | b");
  eq(ide3.ide3ConstantCaseNames("let MAX_SIZE = 3;\nconst OK = 1;"), ["1: MAX_SIZE declared with let — use const"]);
});

Deno.test("ide3 codegen fixes: every catalog fix transforms its defect", () => {
  const cases: Record<string, [string, string]> = {
    "json-trailing-commas": ['{"a":1,}', '{"a":1}'],
    "json-single-quotes": ["{'a': 'b'}", '{"a": "b"}'],
    "json-unquoted-keys": ["{a: 1, b: 2}", '{"a": 1, "b": 2}'],
    "json-nan-infinity": ['{"a": NaN, "b": -Infinity}', '{"a": null, "b": null}'],
    "parseint-radix": ["parseInt(x)", "parseInt(x, 10)"],
    "optional-chain": ["a && a.b", "a?.b"],
    "nullish-default": ["x !== null ? x : 5", "x ?? 5"],
    "import-extension": ['import { a } from "./a";', 'import { a } from "./a.js";'],
    "arrow-parens": ["(x) => x + 1", "x => x + 1"],
    "template-single-var": ["`${name}`", "String(name)"],
    "empty-catch-log": ["try {} catch {}", "try {} catch (err) { console.error(err); }"],
  };
  for (const [id, [input, expected]] of Object.entries(cases)) {
    const r = ide3.ide3Fix(input, id);
    assert(r.changed, `${id} should change`);
    eq(r.text, expected, id);
  }
  const fetchFix = ide3.ide3Fix("const data = await fetch(url);", "await-fetch-json");
  assert(fetchFix.text.includes("dataRes.ok") && fetchFix.text.includes("await dataRes.json()"), fetchFix.text);
  new vm.Script(`async () => { ${fetchFix.text} }`);
});

Deno.test("ide3 complex generators: all parse and carry their contract", () => {
  const spec = "Item\nname string\nprice number\nactive boolean";
  for (const [, id] of ide3.IDE3_CATALOG.gen as Array<[string, string]>) {
    const code = ide3.ide3Gen(id, id === "feature-flags" ? "darkMode\nbetaSearch" : spec);
    const js = code.replace(/^export\s+/gm, "");
    new vm.Script(js); // throws if unparseable
    assert(code.length > 80, `${id} too small`);
  }
  assert(ide3.ide3Gen("rate-limiter").includes("retryAfterMs"));
  assert(ide3.ide3Gen("circuit-breaker").includes("circuit open"));
  assert(ide3.ide3Gen("migration", spec).includes("price REAL"));
  assert(ide3.ide3Gen("seed-data", spec).includes('"name": "name-1"'));
  assert(ide3.ide3Gen("di-container").includes("unregistered"));
  assert(ide3.ide3Gen("websocket-client", spec).includes("2 ** retries"));
  // Catalog completeness: 11 IDE (incl. regex command) + 12 fixes + 12 generators.
  eq(ide3.IDE3_CATALOG.ide.length, 10);
  eq(ide3.IDE3_CATALOG.fix.length, 12);
  eq(ide3.IDE3_CATALOG.gen.length, 12);
});

Deno.test("ide3 wiring + UI fixes are present", async () => {
  const [index, commands, css] = await Promise.all([
    readFile("index.html", "utf8"), readFile("ui/editor-ide-commands.js", "utf8"), readFile("ui/editor.css", "utf8"),
  ]);
  assert(index.includes("/ui/editor-ide3-core.js"), "script tag");
  assert(index.indexOf("editor-ide3-core") < index.indexOf("editor-ide-commands"), "core loads before commands");
  assert(commands.includes("...ide3Items"), "commands spread");
  for (const decl of ["scrollbar-gutter:stable", "tabular-nums", "overscroll-behavior:contain",
    "pointer:coarse", "min-height:36px", "box-shadow:-4px 4px 12px"]) {
    assert(css.includes(decl), `css fix ${decl}`);
  }
});

Deno.test("ide3 commands registry builds and invokes transform/report/gen items", async () => {
  const c2 = vm.createContext({ console });
  vm.runInContext(await readFile("ui/editor-ide3-core.js", "utf8"), c2);
  vm.runInContext(await readFile("ui/editor-ide-commands.js", "utf8"), c2);
  const api = c2 as Any;
  let replaced = "", inserted = "", popup = "";
  const items = api.editorIdeCommands({
    ed: { selectionStart: 0, selectionEnd: 5, value: "hello world" },
    core: { ideQuickFixes: () => [] },
    applyResult: (r: Any) => { replaced = r.text; },
    replaceAll: (t: string) => { replaced = t; },
    insertText: (t: string) => { inserted = t; },
    offsetToXY: () => ({ x: 0, y: 0 }), lineHeight: () => 18,
    showPopup: (h: string) => { popup = h; },
    bookmarks: [], extraCursors: [], column: null,
  });
  const byLabel = new Map<string, Any>((items as Any[]).map((i: Any) => [i[0] as string, i]));
  assert(byLabel.has("IDE: ROT13 selection") && byLabel.has("Complex app: rate limiter")
    && byLabel.has("Fix generated: parseint radix"), [...byLabel.keys()].filter((k: string) => k.includes("ROT")).join(","));
  byLabel.get("IDE: ROT13 selection")[2]();
  eq(replaced, "uryyb world");
  byLabel.get("IDE: Buffer stats + checksum")[2]();
  assert(popup.includes("fnv1a"), popup);
  byLabel.get("Complex app: rate limiter")[2]();
  assert(inserted.includes("rateLimiter"), inserted.slice(0, 60));
});
