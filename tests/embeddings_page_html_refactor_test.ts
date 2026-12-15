import { readFile } from "node:fs/promises";
import vm from "node:vm";

function assert(v: unknown, m = "assertion failed"): asserts v {
  if (!v) throw new Error(m);
}

Deno.test("embeddings page: dedicated view, nav, and admin wiring", async () => {
  const html = await readFile("index.html", "utf8");
  assert(html.includes('data-v="embeddings"'), "nav tab");
  assert(html.includes('id="v-embeddings"'), "view section");
  assert(html.includes("/ui/embeddings-page.js"), "script");
  assert(html.includes("/ui/embeddings-page.css"), "css");
  const js = await readFile("ui/embeddings-page.js", "utf8");
  for (const ep of [
    "/v1/rag/service", "/v1/rag/admin/overview", "/v1/rag/admin/chunks",
    "/v1/rag/admin/embed", "/v1/rag/admin/index-workspace",
    "/v1/rag/admin/index-file", "/v1/rag/backfill", "/v1/rag/jobs",
    "/v1/rag/search", "/reindex",
  ]) assert(js.includes(ep), `page calls ${ep}`);
  assert(js.includes("enter.embeddings"), "refresh on enter");
});

const ctx = vm.createContext({ console }) as Record<string, unknown>;
vm.runInContext(await readFile("ui/editor-scan.js", "utf8"), ctx);
vm.runInContext(await readFile("ui/editor-ctx-core.js", "utf8"), ctx);
vm.runInContext(await readFile("ui/editor-ctx-gen.js", "utf8"), ctx);
// deno-lint-ignore no-explicit-any
const core = (ctx as any).ctxCore;

const page = [
  "<h1>greet page</h1>",
  '<button onclick="greet()">hi</button>',
  '<script type="application/json">{"greet": 1}</script>',
  "<script>",
  "function greet() { return 1; }",
  "const total = greet() + greet();",
  "</script>",
  "<p>greet in markup text</p>",
].join("\n");

Deno.test("html embedded JS: go-to, references, rename stay inside scripts", () => {
  const files = new Map([["index.html", page], ["app.ts", "export const x = greet;\n"]]);
  const defs = core.ctxDefinitions(files, "greet");
  assert(defs.length === 1 && defs[0].path === "index.html" && defs[0].line === 5, JSON.stringify(defs));
  const refs = core.ctxReferences(files, "greet", "plain");
  // onclick handler + definition + 2 calls + app.ts; not JSON/markup/h1.
  assert(refs.length === 5, JSON.stringify(refs));
  assert(core.ctxLangAt("index.html", page, page.indexOf("function greet")) === "htmljs");
  assert(core.ctxLangAt("index.html", page, 2) === "html");
  const caret = page.indexOf("greet() +");
  const plan = core.ctxPlanRename(files, "index.html", caret, "salute");
  const after = plan.files.find((f: { path: string }) => f.path === "index.html").after;
  assert(after.includes('onclick="salute()"'), "handler renamed");
  assert(after.includes("function salute()"), "definition renamed");
  assert(after.includes("<h1>greet page</h1>"), "markup untouched");
  assert(after.includes('{"greet": 1}'), "JSON script untouched");
});

Deno.test("html embedded JS: extract lands inside the script; menu enables refactor/go-to", () => {
  const src = "<script>\nconst a = 1;\nconst b = a + 2;\nconsole.log(b);\n</script>\n";
  const selStart = src.indexOf("const b");
  const selEnd = src.indexOf("\n", selStart);
  const plan = core.ctxPlanExtractFunction(new Map([["index.html", src]]), "index.html", selStart, selEnd, "compute");
  const after = plan.files[0].after;
  assert(after.indexOf("function compute") > after.indexOf("<script>"), "inside script");
  assert(after.indexOf("function compute") < after.indexOf("</script>"), "before close");
  const model = core.ctxMenuModel({ lang: "htmljs", hasSelection: true, symbol: { name: "greet", keyword: false }, diagnosticsAtCursor: 0 });
  const flat = new Map<string, { enabled: boolean }>();
  // deno-lint-ignore no-explicit-any
  const walk = (items: any[]) => items.forEach((i) => { flat.set(i.id, i); if (i.children) walk(i.children); });
  walk(model);
  for (const id of ["def", "refs", "impl", "typedef", "rename", "extract-fn", "inline", "signature", "move-file"]) {
    assert(flat.get(id)?.enabled, `${id} enabled in html script`);
  }
  assert(!flat.get("organize")?.enabled, "organize imports stays JS-file only");
  assert(!flat.get("rename-local")?.enabled, "semantic rename stays JS/TS-file only");
});
