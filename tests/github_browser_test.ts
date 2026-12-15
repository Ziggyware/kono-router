import { readFile } from "node:fs/promises";
import vm from "node:vm";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
// deno-lint-ignore no-explicit-any
type Any = any;
const ctx = vm.createContext({ console });
vm.runInContext(await readFile("ui/github-browser.js", "utf8"), ctx);
const core = (ctx as Any).githubBrowserCore as Any;

const SRC = `import { helper } from "./helper";
/** Widget docs. */
export class Widget extends Base implements Renderable {
  render() { return helper("}"); }
}
class Internal { secret() {} }
export abstract class Shape { abstract area(): number; }
`;

Deno.test("github browser parses and extracts classes", () => {
  const classes = core.ghbParseClasses(SRC);
  assert(classes.map((c: Any) => c.name).join(",") === "Widget,Internal,Shape", "class list");
  assert(classes[0].extends === "Base" && classes[0].exported, "extends/export");
  const pulled = core.ghbExtractClass(SRC, "Widget");
  assert(pulled.text.includes("Widget docs") && pulled.text.includes("render()"), "doc + body");
  assert(!pulled.text.includes("Internal"), "stops at class end");
  assert(pulled.imports.length === 1, "source imports surfaced");
  const internal = core.ghbExtractClass(SRC, "Internal");
  assert(internal.text.startsWith("export class Internal"), "export added on pull");
});

Deno.test("github pull conflict detection and precedence modes", () => {
  const current = `import { x } from "./x";\nclass Widget { old() {} }\nconst w = new Widget();\n`;
  assert(core.ghbConflict(current, "Widget") === "declaration", "declaration conflict");
  assert(core.ghbConflict(`import { Widget } from "./w";`, "Widget") === "import", "import conflict");
  assert(core.ghbConflict(current, "Gadget") === "", "no conflict");
  const path = core.ghbRelativeImport("src/app.ts", "github/acme-widgets/src/widget.ts");
  assert(path === "../github/acme-widgets/src/widget", `relative import: ${path}`);
  const pulledWins = core.ghbHook(current, { name: "Widget", repo: "acme/widgets", importPath: path, mode: "pulled" });
  assert(pulledWins.text.includes(`import { Widget } from "${path}";`), "pulled import plain");
  assert(pulledWins.text.includes("class LocalWidget") && pulledWins.text.includes("new LocalWidget()"), "existing renamed");
  const existingWins = core.ghbHook(current, { name: "Widget", repo: "acme/widgets", importPath: path, mode: "existing" });
  assert(existingWins.usage === "WidgetsWidget" && existingWins.text.includes("class Widget"), "existing kept, pulled aliased");
  const both = core.ghbHook(current, { name: "Widget", repo: "acme/widgets", importPath: path, mode: "namespaces" });
  assert(both.usage === "ghWidgets.Widget" && both.text.includes("import * as ghWidgets"), "both namespaces");
  assert(both.text.includes("class Widget"), "local untouched in namespace mode");
});

Deno.test("github browser wired into page, drawer, and editor commands", async () => {
  const html = await readFile("index.html", "utf8");
  const commands = await readFile("ui/editor-ide-commands.js", "utf8");
  assert(html.includes("/ui/github-browser.js"), "script loaded");
  assert(html.includes('id="gh-browse"'), "drawer browse button");
  assert(commands.includes("GitHub: browse repos / pull class"), "editor command");
});
