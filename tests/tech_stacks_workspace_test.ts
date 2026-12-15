// All tech stacks/app types in the workspace: preview module
// transforms (JSON/CSS/asset/CJS imports), ws_check parity per stack,
// templates for each type check clean, unchecked types named.
import { checkProject } from "../toolbox/check.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const eq = (a: unknown, b: unknown, m = "") => assert(a === b, `${m} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

async function loadModuleCode() {
  const src = await Deno.readTextFile(new URL("../ui/workspace-preview.js", import.meta.url));
  const a = src.indexOf("function wspModuleCode");
  const b = src.indexOf("async function wspAssemble", a);
  assert(a >= 0 && b > a, "wspModuleCode present");
  return new Function(`${src.slice(a, b)}; return wspModuleCode;`)() as (
    path: string, content: string, extra?: { cssText?: string; dataUrl?: string },
  ) => { code: string; error: string | null } | null;
}

Deno.test("preview modules: JSON/CSS/text/asset/CJS imports become real modules", async () => {
  const wspModuleCode = await loadModuleCode();
  const json = wspModuleCode("data.json", '{"name":"x","n":2}')!;
  eq(json.error, null);
  const jm = await import("data:text/javascript," + encodeURIComponent(json.code));
  eq(jm.default.name, "x", "json default");
  eq(jm.n, 2, "json named key");
  assert(wspModuleCode("bad.json", "{nope")!.error?.includes("invalid JSON"), "bad json named");
  const css = wspModuleCode("style.css", "body{color:red}")!;
  assert(css.code.includes('createElement("style")'), "css injects style");
  assert(css.code.includes("export default __css"), "css default export");
  const svg = wspModuleCode("logo.svg", "<svg/>")!;
  eq((await import("data:text/javascript," + encodeURIComponent(svg.code))).default, "<svg/>");
  const png = wspModuleCode("a.png", "", { dataUrl: "data:image/png;base64,AA==" })!;
  eq((await import("data:text/javascript," + encodeURIComponent(png.code))).default, "data:image/png;base64,AA==");
  const cjs = wspModuleCode("lib.cjs", "module.exports = { add: (a, b) => a + b };")!;
  eq((await import("data:text/javascript," + encodeURIComponent(cjs.code))).default.add(2, 3), 5, "cjs shim");
  eq(wspModuleCode("app.js", "export {}"), null, "plain JS untouched");
});

const files = (o: Record<string, string>) => new Map(Object.entries(o));
const errors = async (o: Record<string, string>) =>
  (await checkProject(files(o))).diagnostics.filter((d) => d.severity === "error");

Deno.test("check: every stack checks clean (html/ts/tsx/react/vue/json+css imports/cjs/svg/md)", async () => {
  eq((await errors({
    "index.html": '<link rel="stylesheet" href="style.css"><script type="module" src="app.js"></script>',
    "style.css": "body{margin:0}",
    "app.js": "import data, { name } from './data.json';\nimport './style.css';\nimport logo from './logo.svg';\nconsole.log(name, data, logo);",
    "data.json": '{"name":"x"}',
    "logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
  })).length, 0, "html+css+json/svg imports");
  eq((await errors({
    "main.tsx": "import { useState } from 'react';\nimport { createRoot } from 'react-dom/client';\nfunction App(){ const [n] = useState(0); return <main>{n}</main>; }\ncreateRoot(document.getElementById('root')!).render(<App />);",
  })).length, 0, "react tsx");
  eq((await errors({
    "vue-main.js": "import { createApp, ref } from 'vue';\ncreateApp({ setup(){ return { n: ref(0) }; }, template: '<main>{{ n }}</main>' }).mount('#app');",
  })).length, 0, "vue runtime");
  eq((await errors({
    "main.cjs": "const { add } = require('./lib.cjs');\nconsole.log(add(1,2));",
    "lib.cjs": "exports.add = (a,b) => a+b;",
    "app.js": "import lib from './lib.cjs';\nconsole.log(lib);",
  })).length, 0, "cjs + esm import of cjs");
  eq((await errors({
    "README.md": "# Hi\n\n[app](index.html) [missing](nope.html)",
    "index.html": "<p>hi</p>",
  })).length, 0, "md broken link is warning, not error");
  const md = await checkProject(files({ "README.md": "[x](nope.html)" }));
  assert(md.diagnostics.some((d) => d.severity === "warning" && d.message.includes("nope.html")), "md link warning");
});

Deno.test("check: broken stacks report errors; unchecked types named, never silent", async () => {
  assert((await errors({ "app.js": "import { nope } from './data.json';", "data.json": '{"name":"x"}' }))
    .some((d) => d.message.includes("no top-level key 'nope'")), "json named key checked");
  assert((await errors({ "app.js": "import { x } from './style.css';", "style.css": "body{}" }))
    .some((d) => d.message.includes("only has a default export")), "css named import rejected");
  assert((await errors({ "logo.svg": "<svg><circle></svg>" }))
    .some((d) => d.message.includes("does not match")), "svg tag balance");
  assert((await errors({ "app.js": "import fs from 'node:fs';" }))
    .some((d) => d.message.includes("Node built-in")), "node builtin rejected");
  const res = await checkProject(files({
    "main.py": "print('hi')",
    "Program.cs": "class P {}",
    "App.vue": "<template><p>{{ n }}</p></template><script>export default { data: () => ({ n: 0 }) }</script>",
    "index.html": "<p>hi</p>",
  }));
  assert(res.unchecked.some((u) => u === "main.py"), "py named unchecked");
  assert(res.unchecked.some((u) => u === "Program.cs"), "cs named unchecked");
  assert(res.unchecked.some((u) => u.includes("App.vue")), "vue SFC named unchecked");
  eq(res.entry, "index.html");
});

Deno.test("templates: react/vue/game/svg starters exist and check clean", async () => {
  const src = await Deno.readTextFile(new URL("../ui/workspace-kit-status.js", import.meta.url));
  const a = src.indexOf("const STARTER_HTML");
  const b = src.indexOf("function uniqueWsPath", a);
  const templates = new Function(`${src.slice(a, b)}; return FILE_TEMPLATES;`)() as
    Record<string, { path: string; content: string }>;
  eq(Object.keys(templates).sort().join(","), "css,game,html,js,json,md,react,svg,test,ts,vue", "template set");
  for (const [kind, tpl] of Object.entries(templates)) {
    const errs = await errors({ [tpl.path]: tpl.content });
    eq(errs.length, 0, `${kind} template (${tpl.path}) checks clean: ${JSON.stringify(errs)}`);
  }
});
