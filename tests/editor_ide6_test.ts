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
vm.runInContext(await readFile("ui/editor-ide6-core.js", "utf8"), ctx);
const ide6 = (ctx as Any).editorIde6Core as Any;

Deno.test("ide6 IDE features: lists/case/extract/env/query/color/human/audits", () => {
  eq(ide6.ide6ShuffleLines("a\nb\nc\nd", 42), ide6.ide6ShuffleLines("a\nb\nc\nd", 42));
  eq([...ide6.ide6ShuffleLines("a\nb\nc\nd", 7).split("\n")].sort(), ["a", "b", "c", "d"]);
  eq(ide6.ide6SortByColumn("x 10\ny 2\nz 1"), "z 1\ny 2\nx 10");
  eq(ide6.ide6DedupeKeepLast("a\nb\na\nc\nb"), "a\nc\nb");
  eq(ide6.ide6WrapSelectionHtml("hi"), "<div>\n  hi\n</div>");
  eq(ide6.ide6NumberedList("a\n\nb"), "1. a\n\n2. b");
  eq(ide6.ide6CheckboxList("a\n- [ ] b\n- [x] c"), "- [ ] a\n- [x] b\n- [ ] c");
  eq(ide6.ide6TitleCaseLines("the lord of the rings"), "The Lord of the Rings");
  eq(ide6.ide6SentenceCase("hello world. bye now! ok"), "Hello world. Bye now! Ok");
  eq(ide6.ide6ExtractEmails("a@x.com b@y.org a@x.com"), ["a@x.com", "b@y.org"]);
  eq(ide6.ide6ExtractIps("10.0.0.1 999.1.1.1 192.168.1.1"), ["10.0.0.1", "192.168.1.1"]);
  eq(ide6.ide6EnvToJson('A=1\nexport B="two words"\n# note'), '{\n  "A": "1",\n  "B": "two words"\n}');
  eq(ide6.ide6JsonToEnv('{"A":"1","B":"two words"}'), 'A=1\nB="two words"');
  eq(ide6.ide6QueryStringToJson("?a=1&b=two+words&a=2"),
    '{\n  "a": [\n    "1",\n    "2"\n  ],\n  "b": "two words"\n}');
  eq(ide6.ide6JsonToQueryString('{"a":["1","2"],"b":"two words"}'), "a=1&a=2&b=two+words");
  eq(ide6.ide6HexToRgb("color:#ff8000; bg:#0f8"), "color:rgb(255, 128, 0); bg:rgb(0, 255, 136)");
  eq(ide6.ide6RgbToHex("rgb(255, 128, 0) rgba(0,255,136,.5)"), "#ff8000 #00ff88");
  eq(ide6.ide6BytesHuman("1536"), ["1536 bytes = 1.50 KiB"]);
  eq(ide6.ide6DurationHuman("90061"), ["90061s = 1d 1h 1m 1s"]);
  assert(ide6.ide6Readability("The cat sat. It purred softly.")[0] === "words 6", "readability words");
  eq(ide6.ide6ImportGraph('import fs from "node:fs";\nimport "./x.js";\nconst y = require("y");'),
    ["1: node:fs (fs)", "2: ./x.js", "3: y (require)"]);
  eq(ide6.ide6CssVars(":root{--a:1px;--b:2px} p{color:var(--a);top:var(--c)}"),
    ["--a: defined x1, used x1", "--b: defined x1, used x0 unused",
     "--c: defined x0, used x1 UNDEFINED"]);
  eq(ide6.ide6SqlKeywordsUpper("select id from users where id = 1"),
    "SELECT id FROM users WHERE id = 1");
});

Deno.test("ide6 codegen fixes: every catalog fix transforms its defect", () => {
  const cases: Record<string, [string, string]> = {
    "array-from-map-spread": ["const k = Array.from(map.keys());", "const k = [...map.keys()];"],
    "promise-all-settled-guard": [
      "const v = await Promise.all(jobs).catch(() => []);",
      'const v = (await Promise.allSettled(jobs)).filter((r) => r.status === "fulfilled").map((r) => r.value);',
    ],
    "fetch-ok-check": [
      "const res = await fetch(url);",
      "const res = await fetch(url);\nif (!res.ok) throw new Error(`HTTP ${res.status}`);",
    ],
    "json-stringify-indent": ['JSON.stringify(obj, null, "  ")', "JSON.stringify(obj, null, 2)"],
    "set-has-array-includes": ["if (new Set(['a','b']).has(x)) go();", "if (['a','b'].includes(x)) go();"],
    "object-keys-length-empty": ["if (Object.keys(obj).length === 0) go();", "if (!Object.keys(obj).length) go();"],
    "string-trim-empty-check": ["if (name.trim().length === 0) go();", "if (!name.trim()) go();"],
    "array-join-template": ["const s = ['a', name, 'b'].join('');", "const s = `a${name}b`;"],
    "math-floor-division": ["const q = Math.floor(total / count);", "const q = Math.trunc(total / count);"],
    "date-parse-iso": ["const d = new Date(Date.parse(iso));", "const d = new Date(iso);"],
    "regexp-constructor-literal": ['const re = new RegExp("abc", "gi");', "const re = /abc/gi;"],
    "boolean-coerce-double-not": ["const b = !!value;", "const b = Boolean(value);"],
    "string-coerce-plus": ["const n = +count;", "const n = Number(count);"],
    "array-filter-identity": ["const v = list.filter(x => x);", "const v = list.filter(Boolean);"],
    "map-get-or-default": ["const v = map.has(k) ? map.get(k) : fallback;", "const v = map.get(k) ?? fallback;"],
    "optional-call-guard": ["cb && cb(value);", "cb?.(value);"],
    "spread-arguments-apply": ["fn.apply(null, args);", "fn(...args);"],
    "console-log-template": ['console.log("count", total);', "console.log(`count ${total}`);"],
    "throw-string-error": ['throw "bad input";', 'throw new Error("bad input");'],
    "empty-array-check": ["const has = list.length > 0 ? true : false;", "const has = list.length > 0;"],
    "starts-with-indexof": ["if (name.indexOf(prefix) === 0) go();", "if (name.startsWith(prefix)) go();"],
    "ends-with-slice": ["if (name.slice(-3) === '.js') go();", "if (name.endsWith('.js')) go();"],
    "pad-start-manual": ["const s = ('0' + n).slice(-2);", 'const s = String(n).padStart(2, "0");'],
    "object-entries-map": ["const e = Object.keys(obj).map(k => [k, obj[k]]);", "const e = Object.entries(obj);"],
  };
  for (const [id, [input, expected]] of Object.entries(cases)) {
    const r = ide6.ide6Fix(input, id);
    assert(r.changed, `${id} should change`);
    eq(r.text, expected, id);
  }
  assert(ide6.IDE6_CATALOG.ide.length >= 20, "ide count");
  assert(ide6.IDE6_CATALOG.fix.length >= 20, "fix count");
  eq(ide6.IDE6_CATALOG.gen.length, 20);
});

Deno.test("ide6 complex generators: all parse and behave", async () => {
  for (const [, id] of ide6.IDE6_CATALOG.gen as Array<[string, string]>) {
    const code = ide6.ide6Gen(id, "Item");
    new vm.Script(code.replace(/^export\s+/gm, ""));
    assert(code.length > 120, `${id} too small`);
  }
  const run = (code: string, expr: string) => {
    const c = vm.createContext({ console, setTimeout, clearTimeout, setInterval, clearInterval });
    return vm.runInContext(code.replace(/^export\s+/gm, "") + `\n;(${expr})`, c);
  };
  eq(run(ide6.ide6Gen("event-emitter"),
    "(() => { const e = new ItemEmitter(); let n = 0; e.once('x', () => n++); e.emit('x'); e.emit('x'); return n; })()"), 1);
  eq(run(ide6.ide6Gen("binary-heap"),
    "(() => { const h = new ItemHeap(); [5,1,3].forEach(v => h.push(v)); return [h.pop(), h.pop(), h.pop()]; })()"),
    [1, 3, 5]);
  eq(run(ide6.ide6Gen("deque"),
    "(() => { const d = new ItemDeque(); d.pushBack(2); d.pushFront(1); d.pushBack(3); return [d.popFront(), d.toArray()]; })()"),
    [1, [2, 3]]);
  eq(run(ide6.ide6Gen("linked-list"),
    "(() => { const l = new ItemList(); l.append(1); l.append(2); l.remove(1); return [...l]; })()"), [2]);
  eq(run(ide6.ide6Gen("interval-tree"),
    "(() => { const t = new ItemIntervals(); t.add(1, 5, 'a'); t.add(10, 12, 'b'); return t.at(3); })()"), ["a"]);
  eq(run(ide6.ide6Gen("weighted-graph"),
    "(() => { const g = new ItemGraph(); g.addEdge('a','b',2); g.addEdge('a','c',5); g.addEdge('b','c',1); return g.dijkstra('a').get('c'); })()"), 3);
  eq(await run(ide6.ide6Gen("async-pool"), "itemPool([1,2,3], 2, async (x) => x * 2)"), [2, 4, 6]);
  eq(run(ide6.ide6Gen("observable-store"),
    "(() => { const s = createItemStore(1); const seen = []; s.subscribe(v => seen.push(v)); s.set(2); s.set(2); return seen; })()"), [2]);
  eq(run(ide6.ide6Gen("form-validator"),
    "validateItem({name:''}, {name:[itemRules.required]}).valid"), false);
  eq(run(ide6.ide6Gen("csv-writer"), 'itemToCsv([{a:1,b:"x,y"}])'), 'a,b\n1,"x,y"');
  eq(run(ide6.ide6Gen("date-range"), "itemDateRange('2026-01-30','2026-02-01')"),
    ["2026-01-30", "2026-01-31", "2026-02-01"]);
  eq(run(ide6.ide6Gen("money"), "ItemMoney.of(1.5).add(ItemMoney.of(2)).cents"), 350);
  eq(run(ide6.ide6Gen("deep-freeze"),
    "(() => { const o = deepFreezeItem({a:{b:1}}); return Object.isFrozen(o.a); })()"), true);
  eq(run(ide6.ide6Gen("path-get-set"),
    "(() => { const o = {}; itemSet(o, 'a.b', 7); return itemGet(o, 'a.b'); })()"), 7);
  eq(run(ide6.ide6Gen("text-search-index"),
    "(() => { const i = new ItemSearchIndex(); i.add('1','red fox'); i.add('2','red hen'); return i.search('red fox'); })()"), ["1"]);
  eq(run(ide6.ide6Gen("rate-window"),
    "(() => { const w = new ItemRateWindow(2, 1000); return [w.allow(0), w.allow(1), w.allow(2), w.allow(2000)]; })()"),
    [true, true, false, true]);
  eq(run(ide6.ide6Gen("snapshot-history"),
    "(() => { const h = new ItemHistory('a'); h.push('b'); h.undo(); return [h.current, h.redo()]; })()"), ["a", "b"]);
  eq(run(ide6.ide6Gen("template-engine"),
    "renderItem('Hi {{user.name}} {{{raw}}}', {user:{name:'<A>'}, raw:'<b>x</b>'})"),
    "Hi &lt;A&gt; <b>x</b>");
  eq(run(ide6.ide6Gen("id-generator"),
    "(() => { const g = createItemIds('item'); g.next(); return g.issued; })()"), 1);
});

Deno.test("ide6 wired into page, commands, and 20 UI fixes present", async () => {
  const html = await readFile("index.html", "utf8");
  assert(html.indexOf("editor-ide6-core.js") > html.indexOf("editor-ide5-core.js"), "ide6 loads after ide5");
  assert(html.indexOf("editor-ide6-core.js") < html.indexOf("editor-ide-commands.js"), "ide6 loads before commands");
  const commands = await readFile("ui/editor-ide-commands.js", "utf8");
  assert(commands.includes("editorIde6Core") && commands.includes("...ide6Items"), "commands register ide6");
  const css = await readFile("ui/polish.css", "utf8");
  eq((css.match(/\/\* ui-fix6:/g) || []).length, 20, "20 ui fixes");
  assert(!/padding:\s*(?:[5-9]|\d{2,})px/.test(css.slice(css.indexOf("IDE layer 6"))), "spacing within 4px cap");
});
