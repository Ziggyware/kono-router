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
const ctx = vm.createContext({ console, URLSearchParams });
vm.runInContext(await readFile("ui/editor-ide7-core.js", "utf8"), ctx);
const ide7 = (ctx as Any).editorIde7Core as Any;

Deno.test("ide7 IDE features: json/yaml/tables/entities/text/audits", () => {
  eq(ide7.ide7JsonSortKeys('{"b":1,"a":{"d":4,"c":3}}'),
    '{\n  "a": {\n    "c": 3,\n    "d": 4\n  },\n  "b": 1\n}');
  eq(ide7.ide7JsonFlatten('{"a":{"b":1},"c":[2,3]}'),
    '{\n  "a.b": 1,\n  "c[0]": 2,\n  "c[1]": 3\n}');
  eq(ide7.ide7JsonUnflatten('{"a.b":1,"c[0]":2,"c[1]":3}'),
    '{\n  "a": {\n    "b": 1\n  },\n  "c": [\n    2,\n    3\n  ]\n}');
  eq(ide7.ide7YamlToJson("name: app\nport: 8080\ndebug: true\ntags:\n  - web\n  - api"),
    '{\n  "name": "app",\n  "port": 8080,\n  "debug": true,\n  "tags": [\n    "web",\n    "api"\n  ]\n}');
  eq(ide7.ide7JsonToYaml('{"name":"app","port":8080,"tags":["web","api"]}'),
    "name: app\nport: 8080\ntags:\n  - web\n  - api");
  eq(ide7.ide7MarkdownTableToCsv("| Name | Note |\n| --- | --- |\n| Ada | a,b |"),
    'Name,Note\nAda,"a,b"');
  eq(ide7.ide7CsvToMarkdownTable('name,note\nAda,"a,b"'),
    "| name | note |\n| --- | --- |\n| Ada | a,b |");
  eq(ide7.ide7HtmlEntitiesEncode(`<b title="x">Tom & 'Jerry'</b>`),
    "&lt;b title=&quot;x&quot;&gt;Tom &amp; &#39;Jerry&#39;&lt;/b&gt;");
  eq(ide7.ide7HtmlEntitiesDecode("&lt;b&gt; &amp; &#65; &#x42;"), "<b> & A B");
  eq(ide7.ide7UrlEncodeLines("a b&c"), "a%20b%26c");
  eq(ide7.ide7SlugifyLines("Héllo, World! 2026"), "hello-world-2026");
  eq(ide7.ide7CaesarShift("Hello, World!"), "Khoor, Zruog!");
  eq(ide7.ide7CaesarShift("Khoor", -3), "Hello");
  eq(ide7.ide7MorseEncode("SOS help"), "... --- ... / .... . .-.. .--.");
  eq(ide7.ide7MorseDecode("... --- ... / .... . .-.. .--."), "SOS HELP");
  eq(ide7.ide7RomanNumerals("2026\nXLII\n7"), "MMXXVI\n42\nVII");
  eq(ide7.ide7CronExplain("*/15 9-17 * * 1-5"), [
    "minute: every 15", "hour: 9 through 17", "day of month: every",
    "month: every", "day of week: 1 through 5",
  ]);
  eq(ide7.ide7SemverCompare("1.10.0 vs 1.2.3"), ["1.10.0 > 1.2.3", "newer: 1.10.0"]);
  eq(ide7.ide7SemverCompare("1.0.0-alpha vs 1.0.0"), ["1.0.0-alpha < 1.0.0", "newer: 1.0.0"]);
  eq(ide7.ide7GlobToRegex("src/**/*.ts\n*.json"), "^src/(?:.*/)?[^/]*\\.ts$\n^[^/]*\\.json$");
  eq(ide7.ide7RegexEscapeLines("a.b*c?"), "a\\.b\\*c\\?");
  eq(ide7.ide7TodoAudit("// TODO: ship it\nconst x = 1; // FIXME broken"),
    ["1: TODO ship it", "2: FIXME broken"]);
  eq(ide7.ide7ConsoleAudit("console.log(a);\nconsole.warn(b); console.log(c);"),
    ["total 3 (log x2, warn x1)", "1: console.log", "2: console.warn", "2: console.log"]);
  eq(ide7.ide7ImgAltAudit('<img src="a.png">\n<img src="b.png" alt="Bee">'),
    ["1: img missing alt"]);
  eq(ide7.ide7HeadingAudit("# Title\n### Deep"),
    ['2: heading jumps h1 to h3 "Deep"']);
  eq(ide7.ide7CollapseBlankLines("a\n\n\n\nb\n"), "a\n\nb\n");
  eq(ide7.ide7TabsToSpaces("a\tb\n\tc"), "a   b\n    c");
  eq(ide7.ide7AlignEquals("name = Ada\nid = 7"), "name = Ada\nid   = 7");
  eq(ide7.ide7ExtractUuids(
    "id 550E8400-E29B-41D4-A716-446655440000 again 550e8400-e29b-41d4-a716-446655440000"),
    ["550e8400-e29b-41d4-a716-446655440000"]);
});

Deno.test("ide7 codegen fixes: every catalog fix transforms its defect", () => {
  const cases: Record<string, [string, string]> = {
    "find-index-to-some": [
      "const found = list.findIndex(x => x.id === id) !== -1;",
      "const found = list.some(x => x.id === id);",
    ],
    "filter-length-to-some": [
      "const any = list.filter(x => x.active).length > 0;",
      "const any = list.some(x => x.active);",
    ],
    "async-return-await": ["return await load();", "return load();"],
    "promise-executor-resolve": [
      "const p = new Promise(resolve => resolve(value));",
      "const p = Promise.resolve(value);",
    ],
    "foreach-push-spread": [
      "items.forEach(item => out.push(item));",
      "out.push(...items);",
    ],
    "date-iso-slice": [
      'const day = new Date().toISOString().split("T")[0];',
      "const day = new Date().toISOString().slice(0, 10);",
    ],
    "fetch-then-json-await": [
      "const data = fetch(url).then(r => r.json());",
      "const data = (await (await fetch(url)).json());",
    ],
    "onclick-add-event-listener": [
      "button.onclick = save;",
      'button.addEventListener("click", save);',
    ],
    "qsa-array-from-spread": [
      'const rows = Array.from(document.querySelectorAll(".row"));',
      'const rows = [...document.querySelectorAll(".row")];',
    ],
    "regex-match-test": [
      "const ok = name.match(/^[a-z]+$/) !== null;",
      "const ok = /^[a-z]+$/.test(name);",
    ],
    "copy-sort": ["const sorted = items.sort();", "const sorted = [...items].sort();"],
    "to-reversed": ["const flipped = items.slice().reverse();", "const flipped = items.toReversed();"],
    "rethrow-catch-remove": ["job.catch(err => { throw err; });", "job;"],
    "if-return-boolean": [
      "if (ready) return true; else return false;",
      "return Boolean(ready);",
    ],
    "var-to-let": ["var count = 0;", "let count = 0;"],
    "function-expression-arrow": [
      "const double = function (n) { return n * 2; };",
      "const double = (n) => n * 2;",
    ],
    "string-concat-template": [
      'const label = "count: " + total + " items";',
      "const label = `count: ${total} items`;",
    ],
    "self-assign-compound": ["total = total + step;", "total += step;"],
    "splice-clear-length": ["items.splice(0, items.length);", "items.length = 0;"],
    "optional-element-access": ["const first = items && items[0];", "const first = items?.[0];"],
    "logical-assign": ["options = options ?? defaults;", "options ??= defaults;"],
    "temp-swap-destructure": [
      "let temp = a; a = b; b = temp;",
      "[a, b] = [b, a];",
    ],
    "destructure-first-element": ["const first = items[0];", "const [first] = items;"],
    "destructure-property": ["const name = user.name;", "const { name } = user;"],
    "default-undefined-nullish-assign": [
      "if (options === undefined) options = {};",
      "options ??= {};",
    ],
    "includes-or-chain": [
      'const ok = kind === "a" || kind === "b";',
      'const ok = ["a", "b"].includes(kind);',
    ],
    "array-is-array-tostring": [
      'const ok = Object.prototype.toString.call(value) === "[object Array]";',
      "const ok = Array.isArray(value);",
    ],
    "localstorage-set-json": [
      'localStorage.setItem("prefs", prefs);',
      'localStorage.setItem("prefs", JSON.stringify(prefs));',
    ],
    "localstorage-get-parse-null": [
      'const prefs = JSON.parse(localStorage.getItem("prefs"));',
      'const prefs = JSON.parse(localStorage.getItem("prefs") ?? "null");',
    ],
    "button-type-button": ["<button>Save</button>", '<button type="button">Save</button>'],
    "anchor-rel-noopener": [
      '<a href="/x" target="_blank">open</a>',
      '<a href="/x" target="_blank" rel="noopener noreferrer">open</a>',
    ],
    "img-lazy-loading": [
      '<img src="a.png" alt="A">',
      '<img loading="lazy" decoding="async" src="a.png" alt="A">',
    ],
    "node-builtin-prefix": ['import fs from "fs";', 'import fs from "node:fs";'],
    "commonjs-default-export": ["module.exports = Widget;", "export default Widget;"],
    "dirname-import-meta": ["const dir = __dirname;", "const dir = import.meta.dirname;"],
    "buffer-constructor": ["const buf = new Buffer(data);", "const buf = Buffer.from(data);"],
    "alert-to-console-warn": ["alert(message);", "console.warn(message);"],
    "document-write-append": ["document.write(message);", "document.body.append(message);"],
    "split-empty-spread": ['const chars = word.split("");', "const chars = [...word];"],
    "error-cause": [
      'throw new Error("failed: " + err.message);',
      'throw new Error("failed: ", { cause: err });',
    ],
  };
  for (const [id, [input, expected]] of Object.entries(cases)) {
    const r = ide7.ide7Fix(input, id);
    assert(r.changed, `${id} should change`);
    eq(r.text, expected, id);
  }
  eq(Object.keys(cases).length, ide7.IDE7_CATALOG.fix.length, "every fix has a case");
  assert(ide7.IDE7_CATALOG.ide.length >= 20, "ide count");
  assert(ide7.IDE7_CATALOG.fix.length >= 20, "fix count");
  eq(ide7.IDE7_CATALOG.gen.length, 20);
  for (const [label, , kind] of ide7.IDE7_CATALOG.ide as Array<[string, string, string]>) {
    assert(label.startsWith("IDE: "), `label prefix ${label}`);
    assert(kind === "transform" || kind === "report", `kind ${label}`);
  }
});

Deno.test("ide7 complex generators: all parse and behave", () => {
  for (const [, id] of ide7.IDE7_CATALOG.gen as Array<[string, string]>) {
    const code = ide7.ide7Gen(id, "Item");
    new vm.Script(code.replace(/^export\s+/gm, ""));
    assert(code.length > 120, `${id} too small`);
    assert(code.startsWith("export "), `${id} export-prefixed`);
    assert(!/\beval\s*\(|innerHTML|\balert\s*\(|\bvar\s/.test(code), `${id} unsafe pattern`);
  }
  const run = (code: string, expr: string) => {
    const c = vm.createContext({
      console, setTimeout, clearTimeout, structuredClone, atob, btoa,
      crypto: globalThis.crypto,
    });
    return vm.runInContext(code.replace(/^export\s+/gm, "") + `\n;(${expr})`, c);
  };
  eq(run(ide7.ide7Gen("a-star-pathfinding"),
    "itemPath([[0,0,0],[1,1,0],[0,0,0]], {x:0,y:0}, {x:2,y:2}).length"), 5);
  eq(run(ide7.ide7Gen("a-star-pathfinding"),
    "itemPath([[0,1],[1,0]], {x:0,y:0}, {x:1,y:1})"), null);
  eq(run(ide7.ide7Gen("knapsack-solver"),
    "(() => { const r = itemKnapsack([{weight:2,value:3},{weight:3,value:4},{weight:4,value:5}], 5); return [r.value, r.items.map(i => i.weight)]; })()"),
    [7, [2, 3]]);
  eq(run(ide7.ide7Gen("expression-parser"), "itemEvaluate('2 + 3 * (4 - 1)^2')"), 29);
  eq(run(ide7.ide7Gen("expression-parser"), "itemEvaluate('-(2 + 3) * 2 + 10 % 3')"), -9);
  eq(run(ide7.ide7Gen("json-patch"),
    "(() => { const a = {x:1, nested:{y:2}}; const b = {x:1, nested:{y:3}, z:4}; return itemApplyPatch(a, itemDiff(a, b)); })()"),
    { x: 1, nested: { y: 3 }, z: 4 });
  eq(run(ide7.ide7Gen("json-schema"),
    "validateItemSchema({age:-1, extra:1}, {type:'object', required:['name'], properties:{name:{type:'string'}, age:{type:'number', minimum:0}}, additionalProperties:false}).length"),
    3);
  const md = run(ide7.ide7Gen("safe-markdown"),
    "renderItemMarkdown('# Hi <script>\\n\\n- **bold** [x](https://example.com) [bad](javascript:steal)')") as string;
  assert(md.includes("&lt;script&gt;") && md.includes("<strong>bold</strong>"), "markdown escapes + formats");
  assert(md.includes('href="https://example.com"') && !md.includes('href="javascript:'), "markdown link safety");
  eq(run(ide7.ide7Gen("color-palette"), "itemPalette(210).base"), "hsl(210 70% 50%)");
  eq(run(ide7.ide7Gen("color-palette"), "Math.round(itemContrastRatio('#000000', '#ffffff'))"), 21);
  eq(run(ide7.ide7Gen("cursor-pagination"),
    "(() => { const items = [1,2,3,4,5].map(id => ({id})); const p1 = itemPage(items, {limit:2}); const p2 = itemPage(items, {limit:2, cursor:p1.nextCursor}); return [p1.items.map(i=>i.id), p2.items.map(i=>i.id), p2.hasMore]; })()"),
    [[1, 2], [3, 4], true]);
  eq(run(ide7.ide7Gen("semver-range"),
    "[itemSatisfies('1.9.0','^1.2.3'), itemSatisfies('2.0.0','^1.2.3'), itemSatisfies('1.2.9','~1.2.3'), itemSatisfies('1.3.0','~1.2.3'), itemSatisfies('3.0.0','>=2.0.0 <4.0.0')]"),
    [true, false, true, false, true]);
  eq(run(ide7.ide7Gen("geo-tools"),
    "Math.round(itemDistanceKm({lat:0,lon:0},{lat:0,lon:1}))"), 111);
  eq(run(ide7.ide7Gen("geo-tools"),
    "Math.round(itemBearingDeg({lat:0,lon:0},{lat:1,lon:0}))"), 0);
  eq(run(ide7.ide7Gen("password-strength"), "itemPasswordStrength('password').score"), 0);
  assert(run(ide7.ide7Gen("password-strength"),
    "itemPasswordStrength('Tr7!qZ9#mW2$xL8p').score") >= 3, "strong password scores high");
  eq(run(ide7.ide7Gen("password-strength"), "itemGeneratePassword(20).length"), 20);
  const b64url = (obj: unknown) => btoa(JSON.stringify(obj))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const token = `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ sub: "42", exp: 2000 })}.sig`;
  eq(run(ide7.ide7Gen("jwt-inspector"),
    `(() => { const r = inspectItemJwt(${JSON.stringify(token)}, 1000); return [r.algorithm, r.payload.sub, r.expired, r.expiresInSeconds]; })()`),
    ["HS256", "42", false, 1000]);
  eq(run(ide7.ide7Gen("sse-parser"),
    "(() => { const p = new ItemSseParser(); const a = p.push('event: ping\\ndata: hel'); const b = p.push('lo\\n\\ndata: next\\n\\n'); return [a.length, b.map(e => e.event + ':' + e.data)]; })()"),
    [0, ["ping:hello", "message:next"]]);
  const issues = run(ide7.ide7Gen("accessibility-audit"),
    `auditItemAccessibility('<h1>T</h1><h3>S</h3><img src="a.png"><button></button><a href="/x">click here</a><input type="text">')`) as string[];
  assert(issues.length >= 5, `a11y issues ${issues}`);
  assert(issues.some((i) => i.includes("alt")), "a11y alt");
  eq(run(ide7.ide7Gen("flashcard-srs"),
    "(() => { const c = reviewItemCard({}, 5, 0); return [c.repetitions, c.intervalDays, c.dueAt]; })()"),
    [1, 1, 86400000]);
  eq(run(ide7.ide7Gen("flashcard-srs"),
    "(() => { const c = reviewItemCard({repetitions:3, intervalDays:16, ease:2.5}, 2, 0); return [c.repetitions, c.intervalDays]; })()"),
    [0, 1]);
  eq(run(ide7.ide7Gen("sql-query-builder"),
    "new ItemQuery('users').select('id','name').where('age','>=',21).where('role','IN',['admin','mod']).orderBy('name').limit(10).build()"),
    {
      sql: "SELECT id, name FROM users WHERE age >= ? AND role IN (?, ?) ORDER BY name ASC LIMIT ?",
      params: [21, "admin", "mod", 10],
    });
  eq(run(ide7.ide7Gen("sql-query-builder"),
    "(() => { try { new ItemQuery('users; DROP TABLE users'); return 'no throw'; } catch (e) { return e.message; } })()"),
    "invalid table name");
  eq(run(ide7.ide7Gen("consistent-hashing"),
    "(() => { const ring = new ItemHashRing(['a','b','c']); return [ring.get('user-1') === ring.get('user-1'), ring.nodes.sort()]; })()"),
    [true, ["a", "b", "c"]]);
  eq(run(ide7.ide7Gen("merkle-tree"),
    "(() => { const t = new ItemMerkleTree(['a','b','c','d']); return [ItemMerkleTree.verify('c', t.proof(2), t.root), ItemMerkleTree.verify('x', t.proof(2), t.root)]; })()"),
    [true, false]);
  eq(run(ide7.ide7Gen("k-means"),
    "(() => { const r = itemKMeans([[0,0],[0,1],[10,10],[10,11]], 2); return [r.assignments[0] === r.assignments[1], r.assignments[2] === r.assignments[3], r.assignments[0] !== r.assignments[2]]; })()"),
    [true, true, true]);
  eq(run(ide7.ide7Gen("tsp-optimizer"),
    "Math.round(itemTour([{x:0,y:0},{x:0,y:1},{x:1,y:1},{x:1,y:0}]).length)"), 4);
});

Deno.test("ide7 wired into page, commands, and 20 UI fixes present", async () => {
  const html = await readFile("index.html", "utf8");
  assert(html.indexOf("editor-ide7-core.js") > html.indexOf("editor-ide6-core.js"), "ide7 loads after ide6");
  assert(html.indexOf("editor-ide7-core.js") < html.indexOf("editor-ide-commands.js"), "ide7 loads before commands");
  const commands = await readFile("ui/editor-ide-commands.js", "utf8");
  assert(commands.includes("editorIde7Core") && commands.includes("...ide7Items"), "commands register ide7");
  const css = await readFile("ui/polish.css", "utf8");
  eq((css.match(/\/\* ui-fix7:/g) || []).length, 20, "20 ui fixes");
  assert(!/padding:\s*(?:[5-9]|\d{2,})px/.test(css.slice(css.indexOf("IDE layer 7"))), "spacing within 4px cap");
});
