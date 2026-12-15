import { readFile } from "node:fs/promises";
import vm from "node:vm";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = "not equal") {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
}

const ctx = vm.createContext({ console, btoa, atob, TextEncoder, TextDecoder });
vm.runInContext(await readFile("ui/editor-scan.js", "utf8"), ctx);
vm.runInContext(await readFile("ui/editor-ide-core.js", "utf8"), ctx);
const api = ctx as unknown as {
  editorRainbowBrackets: (s: string) => Array<{ start: number; depth: number }>;
  editorIdeCore: Record<string, (...args: never[]) => unknown>;
};
const core = api.editorIdeCore as unknown as {
  ideJoinLines: (s: string, a: number, b: number) => { text: string } | null;
  ideSortLines: (s: string, a: number, b: number, d?: boolean) => { text: string };
  ideTrimWhitespace: (s: string) => { text: string };
  ideDedupeLines: (s: string, a: number, b: number, e?: boolean) => { text: string };
  ideCaseTransform: (s: string, m: string) => string;
  ideIncrementNumber: (s: string, a: number, b: number, d: number) => { text: string } | null;
  ideMultiEdit: (s: string, r: Array<{ s: number; e: number }>, i: string, m?: string) => { text: string; ranges: Array<{ s: number }> };
  ideColumnRanges: (s: string, a: number, d: number, c1: number, c2: number) => Array<{ s: number; e: number }>;
  ideExpandSelection: (s: string, a: number, b: number) => [number, number];
  ideStickyScopes: (s: string, l: number) => Array<{ line: number; text: string }>;
  ideSignatureAt: (s: string, c: number) => { name: string; params: string[]; active: number } | null;
  ideHoverInfo: (s: string, w: string) => { text: string; doc: string } | null;
  ideInlayHints: (s: string) => Array<{ label: string }>;
  ideDiffLines: (a: string, b: string) => { marks: Map<number, string>; deletedAfter: Set<number> };
  ideOrganizeImports: (s: string) => { text: string } | null;
  ideConvertIndent: (s: string, t: boolean, n?: number) => { text: string };
  ideQuickFixes: (s: string, c: number) => Array<{ id: string }>;
  ideEncodeSelection: (s: string, m: string) => string;
};

Deno.test("rainbow brackets: matching pairs share depth, strings/comments skipped, unmatched flagged", () => {
  const src = 'f({a:[1,(2)]}) // )))\nconst s = "(((";\n}';
  const marks = api.editorRainbowBrackets(src);
  const depths = marks.map((m) => [src[m.start], m.depth]);
  eq(depths, [["(", 0], ["{", 1], ["[", 2], ["(", 3], [")", 3], ["]", 2], ["}", 1], [")", 0], ["}", -1]]);
});

Deno.test("ide transforms: join/sort/trim/dedupe/case/increment", () => {
  eq(core.ideJoinLines("a\n  b\nc", 0, 0)?.text, "a b\nc");
  eq(core.ideSortLines("b10\nb2\na", 0, 8).text, "a\nb2\nb10");
  eq(core.ideSortLines("a\nb", 0, 3, true).text, "b\na");
  eq(core.ideTrimWhitespace("a  \nb\t\n\n\n").text, "a\nb\n");
  eq(core.ideDedupeLines("a\n\na\nb\n", 0, 7, true).text, "a\nb\n");
  eq(core.ideCaseTransform("hello world", "title"), "Hello World");
  eq(core.ideCaseTransform("helloWorld-x", "snake"), "hello_world_x");
  eq(core.ideIncrementNumber("x = 41;", 5, 5, 1)?.text, "x = 42;");
  eq(core.ideIncrementNumber("x = 1.50;", 5, 5, -1)?.text, "x = 0.50;");
});

Deno.test("ide multi-cursor and column edits apply everywhere", () => {
  const r = core.ideMultiEdit("foo foo foo", [{ s: 0, e: 3 }, { s: 4, e: 7 }, { s: 8, e: 11 }], "bar");
  eq(r.text, "bar bar bar");
  eq(r.ranges.map((x) => x.s), [3, 7, 11]);
  const bs = core.ideMultiEdit("ab\ncd", [{ s: 2, e: 2 }, { s: 5, e: 5 }], "", "backspace");
  eq(bs.text, "a\nc");
  const col = core.ideColumnRanges("aaa\nbbb\nccc", 1, 2, 1, 2);
  eq(col, [{ s: 1, e: 2 }, { s: 5, e: 6 }, { s: 9, e: 10 }]);
  eq(core.ideMultiEdit("aaa\nbbb\nccc", col, "X").text, "aXa\nbXb\ncXc");
});

Deno.test("ide expand selection grows word -> bracket -> line", () => {
  const src = "const x = f(alpha + 1);";
  const at = src.indexOf("alpha");
  const [a, b] = core.ideExpandSelection(src, at, at);
  eq(src.slice(a, b), "alpha");
  const [a2, b2] = core.ideExpandSelection(src, a, b);
  assert(b2 - a2 > b - a, "expands further");
});

Deno.test("ide sticky/signature/hover/inlay", () => {
  const src = "function outer(a, b) {\n  if (a) {\n    return a;\n  }\n}";
  const scopes = core.ideStickyScopes(src, 2);
  assert(scopes.some((s) => s.text.includes("outer")), JSON.stringify(scopes));
  const closed = "void main(){\n  run();\n}\nvoid other(){\n  go();\n}";
  eq(core.ideStickyScopes(closed, 3), [], "closed main not pinned over following code");
  assert(core.ideStickyScopes(closed, 4).some((s) => s.text.includes("other")), "open scope pinned");
  eq(core.ideStickyScopes("void main()\n{\n}\nnext();", 3), [], "Allman closed scope not pinned");
  const call = "function add(x, y) { return x + y; }\nadd(1, ";
  const sig = core.ideSignatureAt(call, call.length);
  eq(sig?.name, "add"); eq(sig?.params, ["x", "y"]); eq(sig?.active, 1);
  const hover = core.ideHoverInfo("// Adds things.\nfunction add(x, y) {}\nadd(1,2);", "add");
  assert(hover?.doc.includes("Adds things"), JSON.stringify(hover));
  const hints = core.ideInlayHints("const n = 5;\nconst s = 'x';\nlet o = {};\nconst t: string = 'y';");
  eq(hints.map((h) => h.label), [": number", ": string", ": object"]);
});

Deno.test("ide diff gutter marks add/mod/delete", () => {
  const d = core.ideDiffLines("a\nb\nc\nd", "a\nB\nc\ne");
  eq(d.marks.get(1), "mod");
  eq(d.marks.get(3), "mod");
  const d2 = core.ideDiffLines("a\nb\nc", "a\nc");
  assert(d2.deletedAfter.has(0), "deletion after line 0");
});

Deno.test("ide organize imports / indent / quick fixes / encode", () => {
  eq(core.ideOrganizeImports('import b from "b";\nimport a from "a";\nimport a from "a";\ncode();')?.text,
    'import a from "a";\nimport b from "b";\ncode();');
  eq(core.ideConvertIndent("\tx\n    y", false, 2).text, "  x\n    y");
  eq(core.ideConvertIndent("    y", true, 2).text, "\t\ty");
  const fixes = core.ideQuickFixes("var x = a == b  ", 5).map((f) => f.id);
  assert(fixes.includes("var-const") && fixes.includes("strict-eq") && fixes.includes("trim-line"), fixes.join(","));
  eq(core.ideEncodeSelection("a b", "uri"), "a%20b");
  eq(core.ideEncodeSelection(core.ideEncodeSelection("héllo", "b64"), "b64-decode"), "héllo");
});

Deno.test("ide wiring: scripts loaded, attach/detach, menu items, rainbow css", async () => {
  const html = await readFile("index.html", "utf8");
  for (const f of ["editor-ide-core.js", "editor-ide-commands.js", "editor-ide.js"]) assert(html.includes(f), f);
  const editor = await readFile("ui/workspace-editor.js", "utf8");
  assert(editor.includes("editorIdeAttach") && editor.includes("detachIde()"), "attach/detach");
  const actions = await readFile("ui/editor-actions.js", "utf8");
  assert(actions.includes("editorIdeMenuItems"), "actions menu");
  const tokens = await readFile("ui/editor-tokens.css", "utf8");
  for (let i = 0; i < 6; i++) assert(tokens.includes(`.rb-${i}`), `rb-${i}`);
  const adorn = await readFile("ui/editor-adorn.js", "utf8");
  assert(adorn.includes("applyRainbow") && adorn.includes("editorRainbowBrackets"), "rainbow applied");
  for (const f of ["ui/editor-ide.js", "ui/editor-ide-core.js", "ui/editor-ide-commands.js"]) {
    const bytes = (await Deno.stat(f)).size;
    assert(bytes < 24000, `${f} ${bytes}B over ceiling`);
  }
});
