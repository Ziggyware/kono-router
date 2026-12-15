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
vm.runInContext(await readFile("ui/editor-ide5-core.js", "utf8"), ctx);
const ide5 = (ctx as Any).editorIde5Core as Any;

Deno.test("ide5 IDE features: sorts/csv/extract/audits/case/markdown/json", () => {
  eq(ide5.ide5NaturalSort("file10\nfile2\nfile1"), "file1\nfile2\nfile10");
  eq(ide5.ide5SortByLastWord("b z\na y"), "a y\nb z");
  eq(ide5.ide5CollapseSpaces("  a   b\t\tc"), "  a b c");
  eq(ide5.ide5TrimLines("  a \n b\t"), "a\nb");
  eq(ide5.ide5BlockquoteToggle("a\n\nb"), "> a\n\n> b");
  eq(ide5.ide5BlockquoteToggle("> a\n> b"), "a\nb");
  eq(ide5.ide5LinesToCsvRow('a\nb,c\nsay "hi"'), 'a,"b,c","say ""hi"""');
  eq(ide5.ide5CsvRowToLines('a,"b,c","say ""hi"""'), 'a\nb,c\nsay "hi"');
  eq(ide5.ide5ExtractNumbers("x2 y -3.5 z1e3"), ["2", "-3.5", "1e3"]);
  eq(ide5.ide5ExtractColors("a #FFF b #112233 c rgb(1,2,3) d #fff"), ["#fff", "#112233", "rgb(1,2,3)"]);
  eq(ide5.ide5FunctionNames("function go() {}\nconst run = () => {}"), ["1: go", "2: run"]);
  eq(ide5.ide5BracketBalance('f(")", [1])'), ["balanced () [] {}"]);
  assert(ide5.ide5BracketBalance("f([)]").length >= 1, "mismatch reported");
  eq(ide5.ide5IndentHistogram("a\n  b\n  c\n    d"), ["indent 0: 1 line", "indent 2: 2 lines", "indent 4: 1 line"]);
  eq(ide5.ide5LongestLines("a\nabcd\nab")[0], "line 2: 4 chars abcd");
  eq(ide5.ide5DuplicateWords("Go go stop go"), ["go x3"]);
  eq(ide5.ide5UrlParts("see https://ex.com/a?x=1#top now"),
    ["protocol https:", "host ex.com", "path /a", "query x=1", "hash #top"]);
  eq(ide5.ide5SemverBump("v1.2.3"), "v1.2.4");
  eq(ide5.ide5SemverBump("1.2.3", "minor"), "1.3.0");
  eq(ide5.ide5KebabIdentifiers("const userName = getHTTPResponse;"), "const user-name = get-http-response;");
  eq(ide5.ide5ScreamingIdentifiers("const userName = max-count;"), "const USER_NAME = MAX_COUNT;");
  eq(ide5.ide5StripMarkdown("# Hi **there**\n> see [docs](https://x) `code`"), "Hi there\nsee docs code");
  eq(ide5.ide5LinkifyUrls("go https://ex.com/a now"), "go [ex.com](https://ex.com/a) now");
  eq(ide5.ide5JsonLinesToArray('{"a":1}\n{"b":2}'), '[\n  {\n    "a": 1\n  },\n  {\n    "b": 2\n  }\n]');
  eq(ide5.ide5ArrayToJsonLines('[{"a":1},{"b":2}]'), '{"a":1}\n{"b":2}');
  eq(ide5.ide5CodeFenceToggle("code"), "```\ncode\n```");
  eq(ide5.ide5CodeFenceToggle("```js\ncode\n```"), "code");
});

Deno.test("ide5 codegen fixes: every catalog fix transforms its defect", () => {
  const cases: Record<string, [string, string]> = {
    "math-pow-exponent": ["const v = Math.pow(x, 2);", "const v = (x ** 2);"],
    "structured-clone": ["const c = JSON.parse(JSON.stringify(src));", "const c = structuredClone(src);"],
    "last-element-at": ["const v = arr[arr.length - 1];", "const v = arr.at(-1);"],
    "slice-copy-spread": ["const c = arr.slice();", "const c = [...arr];"],
    "indexof-gte-includes": ["if (arr.indexOf(x) >= 0) go();", "if (arr.includes(x)) go();"],
    "typeof-undefined": ["if (typeof x === 'undefined') go();", "if (x === undefined) go();"],
    "not-equal-negation": ["if (!(a === b)) go();", "if (a !== b) go();"],
    "boolean-literal-compare": ["if (ready === true) go();", "if (ready) go();"],
    "null-undefined-pair": ["if (x !== null && x !== undefined) go();", "if (x != null) go();"],
    "self-ternary-or": ["const v = name ? name : fallback;", "const v = name || fallback;"],
    "replace-all-literal": ['s.replace(/-/g, "_")', 's.replaceAll("-", "_")'],
    "split-reverse-join": ["s.split('').reverse().join('')", '[...s].reverse().join("")'],
    "math-apply-spread": ["Math.max.apply(null, nums)", "Math.max(...nums)"],
    "arguments-spread": ["const args = Array.prototype.slice.call(arguments);", "const args = [...arguments];"],
    "double-tilde-trunc": ["const n = ~~value;", "const n = Math.trunc(value);"],
    "bitwise-or-zero-trunc": ["const n = value | 0;", "const n = Math.trunc(value);"],
    "empty-string-concat": ['const s = "" + count;', "const s = String(count);"],
    "global-isfinite": ["if (isFinite(x)) go();", "if (Number.isFinite(x)) go();"],
    "escape-uri-component": ["const s = escape(raw);", "const s = encodeURIComponent(raw);"],
    "class-name-append": ["el.className += ' active';", 'el.classList.add("active");'],
    "innerhtml-append": ["el.innerHTML += row;", 'el.insertAdjacentHTML("beforeend", row);'],
    "get-element-by-id": ["document.getElementById('app')", 'document.querySelector("#" + \'app\')'],
    "set-timeout-zero-microtask": ["setTimeout(flush, 0);", "queueMicrotask(flush);"],
    "await-promise-resolve": ["const v = await Promise.resolve(value);", "const v = value;"],
    "object-assign-multi-spread": ["const c = Object.assign({}, a, b);", "const c = { ...a, ...b };"],
  };
  for (const [id, [input, expected]] of Object.entries(cases)) {
    const r = ide5.ide5Fix(input, id);
    assert(r.changed, `${id} should change`);
    eq(r.text, expected, id);
  }
  eq(ide5.ide5Fix("if (arr.indexOf(x) < 0) go();", "indexof-gte-includes").text,
    "if (!arr.includes(x)) go();");
  eq(ide5.ide5Fix("const s = count + \"\";", "empty-string-concat").text, "const s = String(count);");
  // Catalog completeness: >=20 IDE, >=20 fixes, 20 generators.
  assert(ide5.IDE5_CATALOG.ide.length >= 20, "ide count");
  assert(ide5.IDE5_CATALOG.fix.length >= 20, "fix count");
  eq(ide5.IDE5_CATALOG.gen.length, 20);
});

Deno.test("ide5 complex generators: all parse and behave", async () => {
  for (const [, id] of ide5.IDE5_CATALOG.gen as Array<[string, string]>) {
    const code = ide5.ide5Gen(id, "Item");
    new vm.Script(code.replace(/^export\s+/gm, ""));
    assert(code.length > 120, `${id} too small`);
  }
  const run = (code: string, expr: string) => {
    const c = vm.createContext({ console, setTimeout, clearTimeout });
    return vm.runInContext(code.replace(/^export\s+/gm, "") + `\n;(${expr})`, c);
  };
  eq(run(ide5.ide5Gen("priority-queue"), "(() => { const q = new ItemPriorityQueue(); q.push('b',2); q.push('a',1); return [q.pop(), q.pop()]; })()"), ["a", "b"]);
  eq(run(ide5.ide5Gen("ring-buffer"), "(() => { const r = new ItemRingBuffer(2); r.push(1); r.push(2); r.push(3); return r.toArray(); })()"), [2, 3]);
  eq(run(ide5.ide5Gen("union-find"), "(() => { const u = new ItemUnionFind(); u.union('a','b'); return u.connected('a','b'); })()"), true);
  eq(run(ide5.ide5Gen("graph-bfs"), "bfsItem({a:['b','c'],b:['d'],c:[],d:[]}, 'a')"), ["a", "b", "c", "d"]);
  eq(run(ide5.ide5Gen("topo-sort"), "topoSortItem({b:['a'],c:['b'],a:[]})"), ["a", "b", "c"]);
  eq(run(ide5.ide5Gen("levenshtein"), "levenshteinItem('kitten','sitting')"), 3);
  eq(run(ide5.ide5Gen("deep-equal"), "deepEqualItem({a:[1,{b:2}]},{a:[1,{b:2}]})"), true);
  eq(run(ide5.ide5Gen("flatten-object"), "flattenItem({a:{b:1},c:2})"), { "a.b": 1, c: 2 });
  eq(run(ide5.ide5Gen("chunk"), "chunkItem([1,2,3,4,5],2)"), [[1, 2], [3, 4], [5]]);
  eq(run(ide5.ide5Gen("zip"), "zipItem([1,2],['a','b'])"), [[1, "a"], [2, "b"]]);
  eq(run(ide5.ide5Gen("curry"), "curryItem((a,b) => a+b)(2)(3)"), 5);
  eq(run(ide5.ide5Gen("pipe"), "pipeItem((x)=>x+1,(x)=>x*2)(3)"), 8);
  eq(run(ide5.ide5Gen("bloom-filter"), "(() => { const b = new ItemBloomFilter(); b.add('x'); return b.has('x'); })()"), true);
  eq(run(ide5.ide5Gen("finite-automaton"), "(() => { const m = createItemMachine({draft:{go:'live'}},'draft'); return [m.send('go'), m.state]; })()"), [true, "live"]);
  const sem = run(ide5.ide5Gen("semaphore"), "new ItemSemaphore(1).run(async () => 7)");
  eq(await sem, 7);
});

Deno.test("ide5 wired into page, commands, and 20 UI fixes present", async () => {
  const html = await readFile("index.html", "utf8");
  assert(html.indexOf("editor-ide5-core.js") > html.indexOf("editor-ide4-core.js"), "ide5 loads after ide4");
  assert(html.indexOf("editor-ide5-core.js") < html.indexOf("editor-ide-commands.js"), "ide5 loads before commands");
  const commands = await readFile("ui/editor-ide-commands.js", "utf8");
  assert(commands.includes("editorIde5Core") && commands.includes("...ide5Items"), "commands register ide5");
  const css = await readFile("ui/polish.css", "utf8");
  eq((css.match(/\/\* ui-fix:/g) || []).length, 20, "20 ui fixes");
  assert(css.includes("forced-colors:active"), "forced colors");
  assert(css.includes("@media print"), "print chrome hidden");
});
