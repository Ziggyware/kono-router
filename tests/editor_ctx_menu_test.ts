import { readFile } from "node:fs/promises";
import vm from "node:vm";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = "not equal") {
  if (actual !== expected) throw new Error(`${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
}

const ctx = vm.createContext({ console }) as Record<string, unknown>;
vm.runInContext(await readFile("ui/editor-scan.js", "utf8"), ctx);
vm.runInContext(await readFile("ui/editor-ctx-core.js", "utf8"), ctx);
vm.runInContext(await readFile("ui/editor-ctx-gen.js", "utf8"), ctx);
type Plan = { title: string; precision: string; files: Array<{ path: string; before: string; after: string; diff: Array<{ sign: string; text: string }> }> };
const core = (ctx as { ctxCore: Record<string, (...a: never[]) => unknown> }).ctxCore as unknown as {
  ctxSymbolAt: (s: string, c: number) => { name: string; kind: string; context: string } | null;
  ctxDefinitions: (f: Map<string, string>, n: string) => Array<{ path: string; line: number; kind: string }>;
  ctxReferences: (f: Map<string, string>, n: string, c?: string) => Array<{ path: string; line: number }>;
  ctxPlanRename: (f: Map<string, string>, p: string, c: number, n: string) => Plan;
  ctxVerifyPlan: (p: Plan, cur: Map<string, string>) => Map<string, string>;
  ctxPlanExtractFunction: (f: Map<string, string>, p: string, a: number, b: number, n: string) => Plan;
  ctxPlanInlineVariable: (f: Map<string, string>, p: string, c: number) => Plan;
  ctxPlanOrganizeImports: (f: Map<string, string>, p: string) => Plan;
  ctxPlanChangeSignature: (f: Map<string, string>, p: string, c: number, n: string, d: string) => Plan;
  ctxPlanMoveToFile: (f: Map<string, string>, p: string, c: number, t: string) => Plan;
  ctxMenuModel: (c: object) => Array<{ id: string; label: string; enabled: boolean; children?: Array<{ id: string; enabled: boolean; children?: unknown[] }> }>;
};

const files = () => new Map([
  ["src/a.ts", "export function greet(name) {\n  return 'hi ' + name;\n}\nconst msg = greet('x');\n"],
  ["src/b.ts", "import { greet } from './a';\nconst out = greet('y');\n// greet in a comment\nconst s = 'greet in a string';\n"],
]);

Deno.test("ctx menu: model is context-aware (symbol, selection, language)", () => {
  const withSym = core.ctxMenuModel({ lang: "js", hasSelection: false, symbol: { name: "greet", keyword: false }, diagnosticsAtCursor: 2 });
  const flat = new Map<string, { enabled: boolean }>();
  const walk = (items: ReturnType<typeof core.ctxMenuModel>) => items.forEach((i) => { flat.set(i.id, i); if (i.children) walk(i.children as never); });
  walk(withSym);
  for (const id of ["def", "peek", "refs", "impl", "typedef", "callh", "typeh", "rename", "signature", "move-file", "organize", "gen-ctor", "implement", "override", "quickfix", "ai-explain", "copy-ref", "reveal"]) {
    assert(flat.has(id), `menu has ${id}`);
    assert(flat.get(id)!.enabled, `${id} enabled with symbol`);
  }
  eq(flat.get("extract-fn")!.enabled, false, "extract needs a selection");
  const noSym = core.ctxMenuModel({ lang: "js", hasSelection: true, symbol: null, diagnosticsAtCursor: 0 });
  const flat2 = new Map<string, { enabled: boolean }>();
  const walk2 = (items: ReturnType<typeof core.ctxMenuModel>) => items.forEach((i) => { flat2.set(i.id, i); if (i.children) walk2(i.children as never); });
  walk2(noSym);
  eq(flat2.get("def")!.enabled, false, "no symbol, no go-to-def");
  eq(flat2.get("extract-fn")!.enabled, true, "selection enables extract");
  const json = core.ctxMenuModel({ lang: "json", hasSelection: false, symbol: null, diagnosticsAtCursor: 0 });
  const flat3 = new Map<string, { enabled: boolean }>();
  const walk3 = (items: ReturnType<typeof core.ctxMenuModel>) => items.forEach((i) => { flat3.set(i.id, i); if (i.children) walk3(i.children as never); });
  walk3(json);
  eq(flat3.get("rename")!.enabled, false, "rename disabled for non-code");
  eq(flat3.get("format-doc")!.enabled, true, "format always available");
});

Deno.test("ctx: go to definition and references across files, strings/comments excluded", () => {
  const f = files();
  const defs = core.ctxDefinitions(f, "greet");
  eq(defs.length, 1);
  eq(defs[0].path, "src/a.ts"); eq(defs[0].line, 1); eq(defs[0].kind, "function");
  const refs = core.ctxReferences(f, "greet", "plain");
  eq(refs.length, 4, "decl + call in a, import + call in b; comment/string excluded");
  const sym = core.ctxSymbolAt(f.get("src/b.ts")!, f.get("src/b.ts")!.indexOf("greet('y')") + 2);
  eq(sym?.name, "greet"); eq(sym?.kind, "call");
});

Deno.test("ctx: rename previews every touched file and applies all-or-nothing", () => {
  const f = files();
  const caret = f.get("src/a.ts")!.indexOf("greet");
  const plan = core.ctxPlanRename(f, "src/a.ts", caret, "salute");
  eq(plan.files.length, 2, "both files in preview");
  assert(plan.precision.includes("Name-based"), "precision labelled");
  assert(plan.files.every((x) => x.diff.some((d) => d.sign === "+")), "diffs present");
  const applied = core.ctxVerifyPlan(plan, f);
  assert(applied.get("src/a.ts")!.includes("function salute(name)"));
  assert(applied.get("src/b.ts")!.includes("import { salute }"));
  assert(applied.get("src/b.ts")!.includes("// greet in a comment"), "comment untouched");
  // Hash drift in ANY file aborts everything.
  const drifted = new Map(f); drifted.set("src/b.ts", drifted.get("src/b.ts") + "// changed\n");
  let threw = "";
  try { core.ctxVerifyPlan(plan, drifted); } catch (e) { threw = (e as Error).message; }
  assert(threw.includes("nothing applied") && threw.includes("src/b.ts"), threw);
  // Collision and keyword names refused.
  let collision = "";
  try { core.ctxPlanRename(f, "src/a.ts", caret, "msg"); } catch (e) { collision = (e as Error).message; }
  assert(collision.includes("collide"), collision);
});

Deno.test("ctx: extract function captures free variables as parameters", () => {
  const src = "function main() {\n  const total = 3;\n  const label = 'x';\n  print(total + label);\n  print(total * 2);\n}\n";
  const f = new Map([["m.ts", src]]);
  const start = src.indexOf("print(total + label);");
  const end = src.indexOf("print(total * 2);") + "print(total * 2);".length;
  const plan = core.ctxPlanExtractFunction(f, "m.ts", start, end, "report");
  const after = plan.files[0].after;
  assert(after.includes("function report(total, label)"), after);
  assert(after.includes("report(total, label);"), after);
  assert(!after.slice(after.indexOf("function main")).includes("print(total"), "body moved out");
});

Deno.test("ctx: inline, organize imports, signature, move-to-file plans", () => {
  const f = new Map([
    ["a.ts", "import { used, unused } from './x';\nimport { used } from './x';\nconst base = 40;\nconst y = base + 2;\nused(y);\n"],
    ["x.ts", "export function used(v) { return v; }\nexport const unused = 1;\n"],
  ]);
  const inline = core.ctxPlanInlineVariable(f, "a.ts", f.get("a.ts")!.indexOf("base + 2"));
  assert(inline.files[0].after.includes("(40) + 2"), inline.files[0].after);
  assert(!inline.files[0].after.includes("const base"), "declaration removed");
  const org = core.ctxPlanOrganizeImports(f, "a.ts");
  assert(!org.files[0].after.includes("unused"), org.files[0].after);
  eq((org.files[0].after.match(/from '.\/x'/g) || []).length, 1, "duplicate import deduped");
  const sig = core.ctxPlanChangeSignature(files(), "src/a.ts", files().get("src/a.ts")!.indexOf("greet"), "punct", "'!'")
  eq(sig.files.length, 2, "decl + call sites across files");
  assert(sig.files.find((x) => x.path === "src/b.ts")!.after.includes("greet('y', '!')"));
  const move = core.ctxPlanMoveToFile(files(), "src/a.ts", files().get("src/a.ts")!.indexOf("greet"), "src/greet.ts");
  eq(move.files.length, 2);
  assert(move.files.find((x) => x.path === "src/greet.ts")!.after.includes("export function greet"));
  assert(move.files.find((x) => x.path === "src/a.ts")!.after.includes('import { greet } from "./greet";'));
});

Deno.test("ctx: menu assets are wired and geometry-safe", async () => {
  const html = await readFile("index.html", "utf8");
  for (const s of ["/ui/editor-ctx-core.js", "/ui/editor-ctx-gen.js", "/ui/editor-ctx-nav.js", "/ui/editor-ctx-menu.js"]) {
    assert(html.includes(s), `${s} loaded`);
  }
  const menu = await readFile("ui/editor-ctx-menu.js", "utf8");
  assert(menu.includes('"contextmenu"') && menu.includes("550"), "right-click and long-press both open it");
  assert(menu.includes("ctxVerifyPlan") && menu.includes("expect_sha256"), "hash-checked apply");
  const css = await readFile("ui/editor.css", "utf8");
  assert(css.includes(".wi-ctx-menu") && css.includes("min-height:44px"), "44px touch targets");
  const editor = await readFile("ui/workspace-editor.js", "utf8");
  assert(editor.includes("editorCtxAttach"), "attached in editor lifecycle");
});
