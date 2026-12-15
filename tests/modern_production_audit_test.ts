// Dec 2026 production audit: editor/themes/settings/github/solution/modern-gate.
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { modernAudit } from "../toolbox/testing/modern.ts";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
// deno-lint-ignore no-explicit-any
type Any = any;
async function loadCore(file: string, globalName: string): Promise<Any> {
  const ctx = vm.createContext({ console });
  vm.runInContext(await readFile(file, "utf8"), ctx);
  return (ctx as Any)[globalName];
}

Deno.test("modern gate: zoom lock, contrast, role=button, unsafe sinks, known tokens block", () => {
  const a = modernAudit(new Map([
    ["index.html", `<!doctype html><html lang="en"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, user-scalable=no">
      <title>x</title></head><body><header><h1>a</h1><h1>b</h1></header>
      <main><div role="button">go</div><label>Name <input autocomplete="name"></label>
      <button title="Close"></button></main><footer>f</footer>
      <script>fetch("/api"); el.innerHTML = userInput; setTimeout("go()", 1);
      const k = "ghp_1234567890abcdefghijklmnopqrst";</script></body></html>`],
    ["style.css", `body{margin:0;color-scheme:light dark} .dim{color:#aaaaaa;background:#ffffff}
      :focus{outline:none} @media (max-width:40rem){main{padding:1rem}} main{width:100%;padding:clamp(1rem,2vw,2rem)}`],
  ]));
  const ids = a.findings.map((f) => f.id);
  for (const id of ["viewport-zoom", "h1", "interactive-roles", "contrast", "focus-visible",
    "fetch-errors", "no-unsafe-html-sinks", "no-eval", "no-hardcoded-secrets"]) {
    assert(ids.includes(id), `missing ${id}: ${ids.join(",")}`);
  }
  // Wrapping label + title-named button are valid, not findings.
  assert(!ids.includes("labels") && !ids.includes("button-names"), ids.join(","));
});

Deno.test("modern gate: placeholders and static innerHTML are not false positives", () => {
  const a = modernAudit(new Map([
    ["index.html", `<!doctype html><html lang="en"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1"><title>App</title></head>
      <body><header><h1>App</h1></header><main><p>hi</p></main><footer>f</footer>
      <script type="module" src="app.js"></script></body></html>`],
    ["app.js", `const apiKey = "your-api-key-placeholder-value";
      document.querySelector("main").innerHTML = "<p>static</p>";
      const o = { alert: (m) => m }; o.alert("hi");`],
    ["style.css", `*,*::before,*::after{box-sizing:border-box} body{margin:0;color-scheme:light dark}
      main{width:100%;max-width:60rem;padding:clamp(1rem,2vw,2rem)} :focus-visible{outline:2px solid currentColor}
      @media (max-width:40rem){main{padding:.5rem}}`],
  ]));
  const ids = a.findings.map((f) => f.id);
  assert(!ids.includes("no-hardcoded-secrets"), ids.join(","));
  assert(!ids.includes("no-unsafe-html-sinks") && !ids.includes("safe-innerhtml"), ids.join(","));
  assert(!ids.includes("no-alert"), ids.join(","));
});

Deno.test("github browser: multiline comments/templates, import-conflict rename, validation", async () => {
  const core = await loadCore("ui/github-browser.js", "githubBrowserCore");
  const src = `/* class Fake { x() { return "}"; } }
still comment } */
export class Real {
  render() { return \`}\${1}\`; }
}
class After {}`;
  assert(core.ghbParseClasses(src).map((c: Any) => c.name).join(",") === "Real,After", "commented class excluded");
  const pulled = core.ghbExtractClass(src, "Real");
  assert(pulled.text.includes("render()") && !pulled.text.includes("After"), "extract stops at real end");
  const current = `import { Widget } from "./w";\nconst w = new Widget(); const s = "Widget"; obj.Widget();\n`;
  const hooked = core.ghbHook(current, { name: "Widget", repo: "acme/widgets", importPath: "./gh/widget", mode: "pulled" });
  assert(hooked.text.includes("Widget as LocalWidget"), "existing import aliased: " + hooked.text);
  assert(hooked.text.includes("new LocalWidget()"), "usage renamed");
  assert(hooked.text.includes('"Widget"') && hooked.text.includes("obj.Widget()"), "string/property untouched");
  assert(!core.ghbValidRepo("../user") && !core.ghbValidRepo("a/..") && core.ghbValidRepo("acme/widgets"), "repo validation");
  assert(core.ghbPullDecision(null, "x") === "write" && core.ghbPullDecision("x", "x") === "same"
    && core.ghbPullDecision("y", "x") === "confirm", "overwrite decision");
});

Deno.test("github linked: validation, secret names, cap prioritizes source over docs", async () => {
  const core = await loadCore("ui/github-linked.js", "githubLinkedCore");
  assert(!core.ghlValidRepo("../user") && core.ghlValidRepo("Ziggyware/kono-router"), "repo validation");
  assert(!core.ghlValidBranch("../main") && !core.ghlValidBranch("-x") && core.ghlValidBranch("feature/x"), "branch validation");
  const clean = core.ghlSanitizeLinked([{ repo: "../user" }, { repo: "a/b", branch: "bad branch" }]);
  assert(clean.length === 1 && clean[0].branch === "main", "sanitize drops traversal, fixes branch");
  const tree: Any[] = [{ type: "blob", path: "credentials.json", size: 10 }];
  for (let i = 0; i < 320; i++) tree.push({ type: "blob", path: `docs/page${i}.md`, size: 10 });
  tree.push({ type: "blob", path: "src/main.ts", size: 10 }, { type: "blob", path: "package.json", size: 10 });
  const { files, skipped } = core.ghlSelectFiles(tree);
  assert(files.length === 300 && skipped.secret === 1 && skipped.overCap > 0, "cap + secret skip");
  assert(files.some((f: Any) => f.path === "src/main.ts") && files.some((f: Any) => f.path === "package.json"),
    "entry/config survive the cap");
});

Deno.test("solution: nested markers do not promote folders; empty scope stays empty", async () => {
  const sol = await loadCore("ui/solution-view.js", "solutionViewCore");
  const projects = sol.solProjects([
    { path: "docs/guide/index.html" }, { path: "docs/readme.md" },
    { path: "tools/package.json" }, { path: "tools/src/index.ts" },
  ], []);
  assert(projects.length === 2 && projects[0].name === "Workspace (root)" && projects[0].files === 2,
    projects.map((p: Any) => p.name).join("|"));
  assert(sol.solScopePrefixes("chat", "tools", []).length === 0, "chat with no linked repos searches nothing");
  assert(sol.solScopePrefixes("project", null, []).length === 0, "no selected project searches nothing");
  const msgs = sol.solMessageMatches([{ role: "user", content: "widget and widget again" }], "widget");
  assert(msgs.length === 2, "every message occurrence reported");
});

Deno.test("editor: EditorConfig brace globs, end_of_line, save transforms", async () => {
  const ctx = vm.createContext({ console });
  vm.runInContext(await readFile("ui/editor-rules.js", "utf8"), ctx);
  const { parseEditorConfig, editorApplySaveTransforms } = ctx as Any;
  const cfg = parseEditorConfig("[*.{js,ts}]\ntrim_trailing_whitespace = true\nend_of_line = crlf\ninsert_final_newline = true\n", "src/app.ts");
  assert(cfg.trimTrailingWhitespace && cfg.endOfLine === "crlf" && cfg.insertFinalNewline, JSON.stringify(cfg));
  assert(editorApplySaveTransforms("a  \nb", cfg, { path: "src/app.ts" }) === "a\r\nb\r\n", "trim + crlf + final newline");
  assert(editorApplySaveTransforms("a  \n", {}, { path: "notes.md", trimTrailingWhitespace: true }) === "a  \n",
    "markdown double-space break exempt from pref trim");
  const unset = parseEditorConfig("[*]\nindent_size = 4\n[*.md]\nindent_size = unset\n", "x.md");
  assert(unset.indentSize === undefined, "unset clears inherited value");
});

Deno.test("settings: export/import round-trip with unknown-key reporting", async () => {
  const ctx = vm.createContext({ console, KONO_UI_TIMINGS: {} });
  vm.runInContext(await readFile("ui/preferences.js", "utf8"), ctx);
  const { serializePreferences, parseImportedPreferences, parsePreferences } = ctx as Any;
  const text = serializePreferences({ uiTheme: "vsDark", editorAutosaveSeconds: 30, bogus: 1 }, 0);
  const back = parseImportedPreferences(text);
  assert(back.ok && back.preferences.uiTheme === "vsDark" && back.preferences.editorAutosaveSeconds === 30, "round-trip");
  assert(parseImportedPreferences("{nope").ok === false, "bad JSON rejected");
  const partial = parseImportedPreferences(JSON.stringify({ uiTheme: "navy", nope: 1, editorFontSize: 999 }));
  assert(partial.ok && partial.ignored.includes("nope"), "unknown keys reported");
  assert(partial.preferences.editorFontSize === parsePreferences(null).editorFontSize, "out-of-range falls back");
});

Deno.test("wiring: autosave, save race guard, import/export, cross-tab, editor color-scheme", async () => {
  const editor = await readFile("ui/workspace-editor.js", "utf8");
  assert(editor.includes("editorAutosaveSeconds") && editor.includes("wsp.stale !== path"), "autosave idle + stale guard");
  const analyze = await readFile("ui/workspace-analyze.js", "utf8");
  assert(analyze.includes("snapshot") && analyze.includes("editorApplySaveTransforms"), "save snapshot + transforms");
  const view = await readFile("ui/preferences-view.js", "utf8");
  assert(view.includes("export-preferences") && view.includes("import-preferences"), "settings export/import UI");
  assert(view.includes('addEventListener("storage"'), "cross-tab settings sync");
  const contrast = await readFile("ui/contrast.css", "utf8");
  assert(contrast.includes('[data-editor-theme="githubLight"]') && contrast.includes("#wsp-ed .wi-hl-wrap { color-scheme:light; }"),
    "light editor color-scheme");
  const linked = await readFile("ui/github-linked.js", "utf8");
  assert(linked.includes("deleted upstream") && linked.includes("X-GitHub-Api-Version") === false, "upstream deletion handling");
  const library = await readFile("ui/library.js", "utf8");
  assert(library.includes("X-GitHub-Api-Version"), "pinned GitHub API version");
});
