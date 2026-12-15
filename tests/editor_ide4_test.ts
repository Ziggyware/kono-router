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
vm.runInContext(await readFile("ui/editor-ide4-core.js", "utf8"), ctx);
const ide4 = (ctx as Any).editorIde4Core as Any;

Deno.test("ide4 IDE features: quote/sort/rotate/indent/comment/stats/freq/case/ansi/toc", () => {
  eq(ide4.ide4QuoteLines('a\nb "c"\n'), '"a",\n"b \\"c\\""');
  eq(ide4.ide4UnquoteLines('"a",\n\'b\''), "a\nb");
  eq(ide4.ide4SortByLength("ccc\na\nbb"), "a\nbb\nccc");
  eq(ide4.ide4RotateLines("a\nb\nc"), "c\na\nb");
  eq(ide4.ide4IndentBlock("a\n\nb"), "  a\n\n  b");
  eq(ide4.ide4OutdentBlock("  a\n\tb\nc"), "a\nb\nc");
  eq(ide4.ide4CommentToggle("const a = 1;\n  run();"), "// const a = 1;\n  // run();");
  eq(ide4.ide4CommentToggle("// const a = 1;"), "const a = 1;");
  eq(ide4.ide4NumberStats("x 2 y 4 z -1"), ["count 3", "sum 5", "avg 1.6667", "min -1", "max 4"]);
  eq(ide4.ide4WordFrequency("Beta alpha beta ALPHA beta")[0], "beta x3");
  eq(ide4.ide4CamelToSnake("const userName = getHTTPResponse();"), "const user_name = get_http_response();");
  eq(ide4.ide4SnakeToCamel("const user_name = get_http_response();"), "const userName = getHttpResponse();");
  eq(ide4.ide4StripAnsi("\x1b[31mred\x1b[0m plain"), "red plain");
  eq(ide4.ide4MarkdownToc("# Title Here\n```\n# fake\n```\n## Sub Section!"),
    ["- [Title Here](#title-here)", "  - [Sub Section!](#sub-section)"]);
});

Deno.test("ide4 codegen fixes: every catalog fix transforms its defect", () => {
  const cases: Record<string, [string, string]> = {
    "indexof-includes": ["if (arr.indexOf(x) !== -1) go();", "if (arr.includes(x)) go();"],
    "object-assign-spread": ["const c = Object.assign({}, src);", "const c = { ...src };"],
    "concat-spread": ["const c = a.concat(b);", "const c = [...a, ...b];"],
    "hasownproperty": ["if (obj.hasOwnProperty(key)) go();", "if (Object.hasOwn(obj, key)) go();"],
    "substr-slice": ["s.substr(2, 3)", "s.slice(2, 2 + 3)"],
    "charat-at": ["s.charAt(i)", '(s.at(i) ?? "")'],
    "new-array-object": ["const a = new Array(); const o = new Object();", "const a = []; const o = {};"],
    "innerhtml-textcontent": ["el.innerHTML = label;", "el.textContent = label;"],
    "eval-json-parse": ['const v = eval("(" + raw + ")");', "const v = JSON.parse(raw);"],
    "global-isnan": ["if (isNaN(x)) go();", "if (Number.isNaN(x)) go();"],
    "date-gettime-now": ["const t = new Date().getTime();", "const t = Date.now();"],
    "numeric-sort": ["[10, 2, 1].sort()", "[10, 2, 1].sort((a, b) => a - b)"],
    "void-zero-undefined": ["if (x === void 0) go();", "if (x === undefined) go();"],
    "delete-array-splice": ["delete arr[i];", "arr.splice(i, 1);"],
  };
  for (const [id, [input, expected]] of Object.entries(cases)) {
    const r = ide4.ide4Fix(input, id);
    assert(r.changed, `${id} should change`);
    eq(r.text, expected, id);
  }
  eq(ide4.ide4Fix("if (arr.indexOf(x) === -1) go();", "indexof-includes").text,
    "if (!arr.includes(x)) go();");
  // innerHTML with literal markup is intentional HTML: untouched.
  assert(!ide4.ide4Fix('el.innerHTML = "<b>x</b>";', "innerhtml-textcontent").changed);
});

Deno.test("ide4 complex generators: all parse, run, and carry their contract", async () => {
  const spec = "Item\nname string\nprice number\nactive boolean";
  for (const [, id] of ide4.IDE4_CATALOG.gen as Array<[string, string]>) {
    const code = ide4.ide4Gen(id, spec);
    new vm.Script(code.replace(/^export\s+/gm, ""));
    assert(code.length > 120, `${id} too small`);
  }
  const run = (code: string, expr: string) => {
    const c = vm.createContext({ console, process: { env: {} } });
    return vm.runInContext(code.replace(/^export\s+/gm, "") + `\n;(${expr})`, c);
  };
  eq(run(ide4.ide4Gen("binary-search"), "searchItem([1,3,5], 3)"), 1);
  eq(run(ide4.ide4Gen("binary-search"), "searchItem([1,3,5], 4)"), -3);
  eq(run(ide4.ide4Gen("csv-parser"), 'parseItemCsv("a,b\\n\\"x,y\\",2")'), [{ a: "x,y", b: "2" }]);
  eq(run(ide4.ide4Gen("trie"), '(() => { const t = new ItemTrie(); t.insert("cart"); t.insert("car"); return t.complete("ca"); })()'),
    ["car", "cart"]);
  eq(run(ide4.ide4Gen("validator", spec), 'validateItem({ name: "n", price: 1, active: true }).ok'), true);
  eq(run(ide4.ide4Gen("validator", spec), 'validateItem({ name: 1 }).errors.length'), 3);
  eq(run(ide4.ide4Gen("diff-lines"), 'diffItemLines("a\\nb", "a\\nc")'), "  a\n- b\n+ c");
  eq(run(ide4.ide4Gen("lru-cache"), '(() => { const c = new ItemLru(2); c.set("a",1); c.set("b",2); c.get("a"); c.set("c",3); return [c.get("b"), c.get("a")]; })()'),
    [undefined, 1]);
  assert(ide4.ide4Gen("http-router").includes("decodeURIComponent"));
  assert(ide4.ide4Gen("worker-pool").includes("queue.shift()"));
  // Catalog completeness: 13 IDE + 14 fixes + 12 generators.
  eq(ide4.IDE4_CATALOG.ide.length, 13);
  eq(ide4.IDE4_CATALOG.fix.length, 14);
  eq(ide4.IDE4_CATALOG.gen.length, 12);
});

Deno.test("ide4 wired into page, commands, and UI fixes present", async () => {
  const html = await readFile("index.html", "utf8");
  assert(html.indexOf("editor-ide4-core.js") > html.indexOf("editor-ide3-core.js"), "ide4 loads after ide3");
  assert(html.indexOf("editor-ide4-core.js") < html.indexOf("editor-ide-commands.js"), "ide4 loads before commands");
  const commands = await readFile("ui/editor-ide-commands.js", "utf8");
  assert(commands.includes("editorIde4Core") && commands.includes("...ide4Items"), "commands register ide4");
  const css = await readFile("ui/polish.css", "utf8");
  assert(css.includes(".wi-ctx-menu button:focus-visible"), "menu focus ring");
  assert(css.includes("prefers-reduced-motion"), "reduced motion");
  assert(css.includes("overflow-wrap:anywhere"), "report long-token wrap");
});
