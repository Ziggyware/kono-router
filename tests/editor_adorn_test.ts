import { readFile } from "node:fs/promises";
import vm from "node:vm";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = "not equal") {
  if (actual !== expected) throw new Error(`${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
}

const ctx = vm.createContext({ console });
vm.runInContext(await readFile("ui/editor-rules.js", "utf8"), ctx);
vm.runInContext(await readFile("ui/editor-adorn.js", "utf8"), ctx);
const api = ctx as unknown as {
  editorScanTokens: (s: string) => Array<{ start: number; end: number; kind: string; text: string }>;
  editorFindOccurrences: (s: string, t: unknown[], caret: number) => Array<{ start: number; end: number }>;
  editorBracketMatch: (s: string, t: unknown[], caret: number) => [number, number] | null;
  editorEvaluateAt: (s: string, t: unknown[], caret: number) => string | null;
  editorWordOccurrences: (s: string, caret: number) => Array<{ start: number; end: number }>;
  editorRulesRun: (s: string, p: string, c?: object) => Array<{ rule: string; severity: string; message: string }>;
  parseEditorConfig: (text: string, path: string) => Record<string, unknown>;
};

Deno.test("adorn: occurrence search is context-aware (property vs plain vs key)", () => {
  const src = "let total = 1;\nobj.total = 2;\nconst o = { total: 3 };\ntotal += 4;";
  const plain = api.editorWordOccurrences(src, src.indexOf("total"));
  eq(plain.length, 2, "plain caret matches plain identifiers only");
  const prop = api.editorWordOccurrences(src, src.indexOf("obj.total") + 4);
  eq(prop.length, 1, "property caret matches properties only");
  const key = api.editorWordOccurrences(src, src.indexOf("{ total") + 2);
  eq(key.length, 3, "key caret matches keys and plain uses");
  const withString = 'const s = "total"; // total\nlet total = 1;';
  eq(api.editorWordOccurrences(withString, withString.lastIndexOf("total")).length, 1, "strings and comments excluded");
});

Deno.test("adorn: bracket matching skips strings and nests correctly", () => {
  const src = 'const s = "{";\nif (x) { f({ a: 1 }); }';
  const tokens = api.editorScanTokens(src);
  const open = src.lastIndexOf("{");
  const m = api.editorBracketMatch(src, tokens, open);
  assert(m, "outer brace matched");
  eq(m[0], open);
  eq(src[m[1]], "}");
  const inner = src.indexOf("{ a: 1 }");
  const m2 = api.editorBracketMatch(src, tokens, inner);
  assert(m2 && src[m2[1]] === "}", "inner brace matched");
  eq(api.editorBracketMatch(src, tokens, src.indexOf('"')), null, "bracket in string ignored");
});

Deno.test("adorn: evaluated values without eval", () => {
  const src = "const base = 6;\nlet y = base * 7;\nconst z = 2 * (3 + 4);";
  const tokens = api.editorScanTokens(src);
  eq(api.editorEvaluateAt(src, tokens, src.indexOf("7;")), "base * 7 = 42");
  eq(api.editorEvaluateAt(src, tokens, src.indexOf("base")), "base = 6");
  eq(api.editorEvaluateAt(src, tokens, src.indexOf("3 +")), "2 * (3 + 4) = 14");
  eq(api.editorEvaluateAt('const s = "hello";', api.editorScanTokens('const s = "hello";'), 12), "string · 5 chars");
  const arr = "const a = [1, 2, 3];";
  eq(api.editorEvaluateAt(arr, api.editorScanTokens(arr), arr.indexOf("[")), "array · 3 items");
  const div0 = "let q = x / y;";
  eq(api.editorEvaluateAt(div0, api.editorScanTokens(div0), div0.indexOf("x")), null, "unknown identifiers do not evaluate");
});

Deno.test("adorn: rules engine findings", () => {
  const src = "const a = 1;  \n// TODO: fix\nlet x = \"a very long line here\";\nend";
  const findings = api.editorRulesRun(src, "a.ts", { maxLineLength: 10, insertFinalNewline: true });
  const rules = findings.map((f) => f.rule);
  assert(rules.includes("trailing-whitespace"), rules.join(","));
  assert(rules.includes("todo-marker"), rules.join(","));
  assert(rules.includes("long-line"), rules.join(","));
  assert(rules.includes("missing-final-newline"), rules.join(","));
  const clean = api.editorRulesRun("const a = 1;\n", "a.ts", {});
  assert(!clean.some((f) => f.rule === "trailing-whitespace"), "clean source has no findings");
  const mixed = api.editorRulesRun("\t mixed();\n", "a.ts", { indentStyle: "space" });
  assert(mixed.some((f) => f.rule === "mixed-indent"), "mixed indent flagged");
  assert(mixed.some((f) => f.rule === "tab-indentation"), "tab flagged when spaces preferred");
});

Deno.test("adorn: EditorConfig subset parsing picks the best section", () => {
  const text = "[*]\nindent_size = 4\nmax_line_length = 100\n\n[*.ts]\nindent_size = 2\n";
  eq(api.parseEditorConfig(text, "src/a.ts").indentSize, 2);
  eq(api.parseEditorConfig(text, "src/a.py").indentSize, 4);
  eq(api.parseEditorConfig(text, "src/a.ts").maxLineLength, 100);
  eq(api.parseEditorConfig("[*.{js,ts}]\nindent_size = 3\n", "a.ts").indentSize, undefined, "brace globs unsupported → no match");
});

Deno.test("adorn: semantic panel fully removed from shipped UI", async () => {
  const html = await readFile("index.html", "utf8");
  assert(!html.includes("semantic-global-dock"), "dock HTML gone");
  assert(!html.includes("/ui/editor-semantic"), "old script/css refs gone");
  assert(html.includes("/ui/editor-adorn.js") && html.includes("/ui/editor-rules.js"), "new layers loaded");
  assert(html.includes("/ui/editor.css"), "renamed stylesheet loaded");
  const files = ["ui/editor-css", "ui/editor-adorn.js", "ui/editor-rules.js", "ui/workspace-editor.js", "ui/workspace-analyze.js", "ui/workspace-kit-editor.js"];
  for (const f of files) {
    const src = await readFile(f.replace("editor-css", "editor.css"), "utf8");
    assert(!src.includes("wspSemanticAtCaret"), `${f} has no semantic caret consumer`);
    assert(!src.includes("sem-panel"), `${f} has no semantic panel`);
  }
});
