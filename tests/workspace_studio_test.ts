// Workspace Studio: programming-intent auto-open, reply-code harvesting,
// touch-editor formatting, and wiring invariants across shell + scripts.
import { readUiBundle } from "./ui_src.ts";

const kitSrc = await readUiBundle("ui/workspace-kit.js");
const kitCss = await Deno.readTextFile(new URL("../ui/workspace.css", import.meta.url));
const dashCss = await Deno.readTextFile(new URL("../ui/dashboard.css", import.meta.url));
const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
const libSrc = await readUiBundle("ui/library.js");
const wsSrc = await readUiBundle("ui/workspace.js");

const assert = (v: unknown, msg: string) => { if (!v) throw new Error(msg); };
const eq = (a: unknown, b: unknown, msg: string) => {
  if (a !== b) throw new Error(`${msg}\n  actual: ${JSON.stringify(a)}\n  expect: ${JSON.stringify(b)}`);
};

function slice(src: string, from: string, to: string): string {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error(`slice markers not found: ${from} .. ${to}`);
  return src.slice(a, b);
}

const { wspProgrammingIntent } = new Function(
  `${slice(kitSrc, "// ---- 1. programming intent", "// ---- 2. auto-open")}; return { wspProgrammingIntent };`,
)() as { wspProgrammingIntent: (s: string) => string };

const { wspHarvestBlocks } = new Function(
  `${slice(kitSrc, "// ---- 6. harvest", "function kitLastAssistantText()")}; return { wspHarvestBlocks };`,
)() as { wspHarvestBlocks: (md: string) => { path: string; content: string }[] };

const { wspFormatCode } = new Function(
  `${slice(kitSrc, "// Pure formatter:", "function kitFormatEditor()")}; return { wspFormatCode };`,
)() as { wspFormatCode: (code: string, lang?: string) => { code: string; error?: string } };

Deno.test("studio intent: programming requests auto-open, prose requests do not", () => {
  const codeRequests: [string, string][] = [
    ["Build a todo app with localStorage", "build"],
    ["Create a responsive landing page for a coffee shop", "build"],
    ["Fix TypeError: Cannot read properties of undefined (reading 'map')", "build"],
    ["Refactor src/utils/date.ts to use UTC", "build"],
    ["Write a Python script that parses CSV files", "build"],
    ["How do I center a div in CSS?", "code"],
    ["Explain how promises work in JavaScript", "code"],
    ["Debug this:\n```js\nconst a = ;\n```", "build"],
    ["Build a Web Audio synth pad with touch controls", "build"],
    ["Add dark mode to my dashboard", "build"],
    ["[App Builder] A kanban board with drag and drop", "build"],
    ["Make a snake game on canvas", "build"],
    ["Write a SQL query to find duplicate emails", "build"],
  ];
  for (const [text, kind] of codeRequests) eq(wspProgrammingIntent(text), kind, `should detect programming intent: ${text}`);

  const prose = [
    "Write a poem about rain",
    "Tell me a joke",
    "What is the capital of France?",
    "Make me a recipe for gumbo",
    "Summarize this essay on the French revolution",
    "Write a short story about an app that falls in love",
    "Can you review my resume?",
    "Write a cover letter for a software developer job",
    "Give me a workout plan for beginners",
    "",
  ];
  for (const text of prose) eq(wspProgrammingIntent(text), "", `must NOT auto-open for: ${text}`);
});

Deno.test("studio harvest: splits reply code blocks and wires html/css/js together", () => {
  const md = [
    "Here is your app:",
    "```html",
    "<!DOCTYPE html>",
    "<html><head><title>Counter</title></head><body><div id=\"app\"></div></body></html>",
    "```",
    "```css",
    "body { margin: 0; background: #111; }",
    "```",
    "```js",
    "import { mount } from './counter.js';",
    "mount(document.getElementById('app'));",
    "```",
    "// src/counter.js",
    "export function mount(el) { el.textContent = 'ready'; }",
    "",
  ].join("\n");
  // Put the fourth block inside a fence.
  const fenced = md.replace("// src/counter.js\nexport function mount(el) { el.textContent = 'ready'; }",
    "```js\n// src/counter.js\nexport function mount(el) { el.textContent = 'ready'; }\n```");
  const blocks = wspHarvestBlocks(fenced);
  eq(blocks.map((b) => b.path).join(","), "index.html,style.css,app.js,src/counter.js", "paths inferred and named");
  const page = blocks[0].content;
  assert(page.includes('<link rel="stylesheet" href="style.css">'), "css linked into head");
  assert(page.includes('<script type="module" src="app.js"></script>'), "entry module linked into body");
  assert(!page.includes('src="counter.js"'), "imported module is not double-loaded as a script tag");
});

Deno.test("studio harvest: prose comments do not rename files and duplicates are deduped", () => {
  const md = [
    "```js",
    "// Open index.html in your browser to see the result.",
    "const x = 1; console.log(x);",
    "```",
    "```js",
    "// app.js",
    "const y = 2; console.log(y);",
    "```",
    "```js",
    "const z = 3; console.log(z);",
    "```",
  ].join("\n");
  const blocks = wspHarvestBlocks(md);
  eq(blocks[0].path, "app.js", "prose comment mentioning index.html must not rename js block");
  eq(blocks[1].path, "app-2.js", "second app.js deduped");
  eq(blocks[2].path, "app-3.js", "third app.js deduped");
});

Deno.test("studio formatter: JSON, JS strings/regexes, CSS and HTML stay valid", () => {
  const json = wspFormatCode('{"b":[1,2],"a":{"x":true}}', "json");
  eq(json.code, '{\n  "b": [\n    1,\n    2\n  ],\n  "a": {\n    "x": true\n  }\n}\n', "json pretty-printed");
  assert(wspFormatCode("{bad", "json").error, "invalid JSON reports an error instead of mangling");

  const js = wspFormatCode('const re = /[{};]/g;function f(x){if(x){return "{;}"}else{return `a;b{c}`}}', "js");
  assert(js.code.includes('const re = /[{};]/g;'), "regex literal braces untouched");
  assert(js.code.includes('  if (x) {'), "brace block indented and if ( spaced");
  assert(js.code.includes('    return "{;}"'), "string literal untouched and indented");
  assert(js.code.includes("  } else {"), "else stays on closing-brace line");

  const css = wspFormatCode(":root{--a:1;--b:2}.btn:hover{color:red}", "css");
  assert(css.code.includes(":root {\n  --a: 1;\n  --b: 2;\n}\n"), "css declarations indented and spaced");
  assert(css.code.includes("\n.btn:hover {\n  color: red;\n}\n"), "css rules separated onto new lines");

  const h = wspFormatCode('<div><span>hi</span><br><pre>  keep\n    me</pre></div>', "html");
  assert(h.code.includes("  <span>hi</span>"), "short inline element stays inline");
  assert(h.code.includes("  <br>"), "void tag does not increase depth");
  assert(h.code.includes("  keep\n    me"), "pre whitespace preserved");
  eq(h.code.trim().endsWith("</div>"), true, "closing root tag back at depth 0");
});

Deno.test("studio contract: every wspKit hook called across ui/ is implemented", async () => {
  const called = new Set<string>();
  for (const name of ["chat.js", "core.js", "library.js", "studio.js", "ui2.js", "workspace.js"]) {
    const src = await readUiBundle(`ui/${name}`);
    for (const m of src.matchAll(/\bwspKit\??\.([A-Za-z_][A-Za-z0-9_]*)/g)) called.add(m[1]);
  }
  for (const m of kitSrc.matchAll(/\bwspKit\??\.([A-Za-z_][A-Za-z0-9_]*)/g)) called.add(m[1]);
  // Hook table lives in workspace-kit.js (same-file hoisted hooks) + workspace-kit-wiring.js (cross-slice hooks).
  const hookTables = kitSrc.slice(0, kitSrc.indexOf("const WSP_TABS")) + "\n" +
    kitSrc.slice(kitSrc.indexOf("Object.assign(wspKit, {"));
  for (const fn of called) {
    assert(new RegExp(`^\\s*${fn}:`, "m").test(hookTables), `wspKit.${fn} is called but not defined on globalThis.wspKit`);
  }
  assert(called.size >= 25, `expected rich hook surface, saw ${called.size}`);
});

Deno.test("studio DOM integrity: top-level kit element ids and SVG symbols all resolve", () => {
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const dynamicIds = new Set([...kitSrc.matchAll(/\bid="([^"]+)"/g), ...wsSrc.matchAll(/\bid="([^"]+)"/g), ...kitSrc.matchAll(/\.\bid\s*=\s*"([^"]+)"/g)].map((m) => m[1]));
  const wiring = kitSrc.slice(kitSrc.indexOf("// ---- 12. event wiring"));
  const staticShellIds = ["wsp", "wsp-bar", "wsp-subbar", "wsp-body", "wsp-dock", "wsp-kit", "wsp-kit-q", "wsp-kit-x", "wsp-kit-body", "wsp-kit-out", "wsp-file-sheet", "wsp-file-sheet-title", "wsp-file-sheet-body", "ws-pill", "wsp-fq", "wsp-f-new", "wsp-f-dir", "wsp-f-toggle", "wsp-recent", "wsp-repl", "wsp-repl-in", "wsp-inspect-btn", "wsp-agent-chip", "wsp-save-top", "wsp-stat"];
  for (const id of staticShellIds) assert(ids.has(id), `required Studio shell #${id} missing from index.html`);
  assert(wiring.includes('$("#wsp-dock")'), "dock must be wired at load time");
  assert(!ids.has("wsp-agent"), "removed Agent panel must not return to index.html");
  assert(!html.includes("Message agent"), "removed Agent panel action must not return");
  assert(!kitSrc.includes("kitAgentPanel") && !kitSrc.includes("agent-on"), "Agent tab must navigate to chat without replacing the workspace view");
  for (const m of kitSrc.matchAll(/\$\("#([A-Za-z0-9_-]+)"\)/g)) {
    assert(ids.has(m[1]) || dynamicIds.has(m[1]), `#${m[1]} referenced in workspace-kit.js exists neither in index.html nor in generated markup`);
  }

  const symbols = new Set([...html.matchAll(/<symbol\s+id="(i-[^"]+)"/g)].map((m) => m[1]));
  for (const [label, src] of [["index.html", html], ["workspace.js", wsSrc], ["workspace-kit.js", kitSrc]] as const) {
    for (const m of src.matchAll(/#(i-[a-z0-9-]+)/g)) {
      assert(symbols.has(m[1]), `${label} uses #${m[1]} but index.html has no <symbol id="${m[1]}">`);
    }
    for (const m of src.matchAll(/wsIcon\("([a-z0-9-]+)"/g)) {
      assert(symbols.has(`i-${m[1]}`), `${label} wsIcon("${m[1]}") has no symbol i-${m[1]}`);
    }
  }
});

Deno.test("studio assets & mobile CSS: load order, safe areas, scaling, no overflow", () => {
  const cssLink = html.indexOf('href="/ui/workspace.css"');
  assert(cssLink > html.indexOf('href="/ui/dashboard.css"'), "workspace.css must load after dashboard.css");
  const kitTag = html.indexOf('src="/ui/workspace-kit.js"');
  assert(kitTag > html.indexOf('src="/ui/library.js"'), "workspace-kit.js must load after library.js");
  assert(kitTag < html.indexOf('src="/ui/boot.js"'), "workspace-kit.js must load before boot.js");

  for (const needle of [
    "@media (max-width: 899px)",
    "height: 100dvh",
    "env(safe-area-inset-top)",
    "env(safe-area-inset-bottom)",
    '#wsp-stage[data-scaled="1"] #wsp-frame',
    "scale(var(--vp-scale, 1))",
    "#wsp-ed .wi-hl-wrap textarea.wi-ed, #wsp-ed .wi-hl-wrap pre.wi-hl",
    "@media (prefers-reduced-motion: reduce)",
    'data-wtab="chat"',
  ]) {
    const hay = needle.startsWith("data-wtab") ? html : kitCss;
    assert(hay.includes(needle), `missing Studio requirement: ${needle}`);
  }
  let depth = 0;
  for (const ch of kitCss.replace(/\/\*[\s\S]*?\*\//g, "")) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    assert(depth >= 0, "unbalanced closing brace in workspace.css");
  }
  eq(depth, 0, "unbalanced opening brace in workspace.css");

  assert(dashCss.includes("#scrim:not(.open) { visibility: hidden; backdrop-filter: none;"), "closed scrim must not blur");
  assert(libSrc.includes("wspShow(true)"), "openWorkspace must open Studio directly on mobile too");
  assert(!libSrc.includes("wsDrawerOpen();\n    return;"), "openWorkspace must not fall back to the drawer on phones");
});
