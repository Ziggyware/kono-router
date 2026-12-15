/**
 * Visual Studio 2019+ layer: VS Dark/Light/Blue environment + editor
 * palettes (decoupled), document tabs, breadcrumb/symbol nav, minimap,
 * go-to-line, Error List/Output, Options tree, and controls that wrap
 * instead of vanishing/clipping on resize.
 * Run: deno test -A tests/vs_studio_test.ts
 */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

Deno.test("VS environment themes exist with authentic palettes", async () => {
  const [css, prefs] = await Promise.all([read("ui/vs-studio.css"), read("ui/preferences.js")]);
  for (const t of ["vsDark", "vsLight", "vsBlue"]) {
    assert(prefs.includes(`${t}: "Visual Studio`), `${t} offered in settings`);
    assert(css.includes(`:root[data-ui-theme="${t}"]`), `${t} palette block`);
  }
  // VS Dark environment: #2D2D30 tool windows, #007ACC accent/status bar.
  assert(css.includes("--ui-surface:#2d2d30"), "VS Dark tool-window surface");
  assert(css.includes("--vs-status-bg:#007acc"), "VS blue status bar");
  assert(css.includes("--vs-selection:#094771"), "VS Dark selection");
  assert(css.includes("--vs-selection:#cce8ff"), "VS Light selection");
  assert(css.includes("--ui-bg:#293955"), "VS Blue chrome");
});

Deno.test("VS editor palettes are authentic and decoupled", async () => {
  const [editor, prefs] = await Promise.all([read("ui/editor.css"), read("ui/preferences.js")]);
  assert(prefs.includes('vsBlue: "Visual Studio Blue"'), "editor VS Blue offered");
  assert(editor.includes("--editor-bg:#1e1e1e"), "VS Dark editor surface");
  assert(editor.includes("--editor-key:#569cd6"), "VS blue keywords");
  assert(editor.includes("--editor-type:#4ec9b0"), "VS teal types");
  assert(editor.includes("--editor-comment:#57a64a"), "VS green comments");
  assert(editor.includes("--editor-str:#a31515"), "VS Light maroon strings");
  // Editor chrome derives from editor vars only, never interface vars.
  const css = await read("ui/vs-studio.css");
  const vs = css.slice(css.indexOf("Visual Studio 2019+ inspiration"));
  assert(vs.includes("--ed-chrome:color-mix(in srgb,var(--editor-bg"), "editor chrome from editor palette");
  assert(!/\.wsp-navbar \{[^}]*--ui-/.test(vs), "nav bar does not use interface colors");
});

Deno.test("VS editor functionality is wired", async () => {
  const [js, html] = await Promise.all([read("ui/vs-studio.js"), read("index.html")]);
  assert(html.includes('/ui/vs-studio.js'), "script loaded");
  for (const needle of [
    "data-vs-tab", // multi-file document tabs
    "wsp.openTabs", // persisted tabs
    "vs-crumbs", // breadcrumb
    "vs-symbols", // symbol nav bar
    "parseSymbols",
    "vs-minimap", // minimap
    "drawMinimap",
    "vsGoto", // go to line
    '"g"', // Ctrl+G
    "F8", // next error
    "Error List",
    "wsp-errlist",
    "settings-search", // Options search
  ]) assert(js.includes(needle) || html.includes(needle), `wired: ${needle}`);
  // Options dialog structure: Environment / Fonts and Colors / Text Editor.
  for (const label of ["Environment", "Fonts and Colors", "Text Editor", "Show settings for:"]) {
    assert(html.includes(label), `Options category: ${label}`);
  }
});

Deno.test("controls wrap/reflow instead of vanishing on resize", async () => {
  const css = await read("ui/vs-studio.css");
  const resize = css.slice(css.indexOf("Controls never vanish"));
  assert(resize.length > 0, "resize section present");
  for (const needle of [
    "flex-wrap:wrap !important",
    ".wsp-subbar",
    "overflow:visible !important",
    "#wsp-kit-btn { display:inline-flex !important; }",
    "#wsp-layout, #wsp-vp { display:flex !important; }",
    "#nav { display:flex !important; }",
    ".composer .btxt { display:inline !important; }",
    "#wsp-tabs button { flex:none; }",
  ]) assert(resize.includes(needle), `resize rule: ${needle}`);
});

import { loadJsdom } from "./jsdom_harness.ts";

const jsdom = loadJsdom();
Deno.test({
  name: "[ui] VS tabs, breadcrumb, symbols, minimap, error list, options search",
  ignore: !jsdom,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { JSDOM } = jsdom;
    const html = `<!doctype html><html data-ui-theme="vsDark" data-editor-theme="vscodeDark"><body>
    <aside class="side"><nav class="settings-nav">
      <label class="settings-search"><input id="settings-search" type="search"></label>
      <div class="settings-cat">Environment</div>
      <button data-settings-target="settings-appearance">General</button>
      <div class="settings-cat">Text Editor</div>
      <button data-settings-target="settings-editor">General</button></nav>
      <div id="settings-appearance">Visual Studio Dark theme</div>
      <div id="settings-editor">minimap adornments</div></aside>
    <aside id="wsp">
      <div class="wsp-tabs" id="wsp-tabs"></div>
      <div class="wsp-ed" id="wsp-ed">
        <div class="wi-acts"><button>save</button><div class="wi-menu" id="wi-menu" hidden></div></div>
        <div class="wi-hl-wrap"><textarea class="wi-ed hl" id="wi-ed"></textarea></div>
      </div>
      <div class="wsp-con" id="wsp-con">
        <button id="wsp-con-h" aria-expanded="true"><span id="wsp-con-n">1 error</span></button>
        <div id="wsp-con-b"></div><form id="wsp-repl"><input id="wsp-repl-in"></form>
      </div>
      <nav id="wsp-dock"></nav>
    </aside></body></html>`;
    const dom = new JSDOM(html, { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
    const w = dom.window;
    // Canvas is not implemented in jsdom; stub the 2d context.
    w.HTMLCanvasElement.prototype.getContext = () => ({
      setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {},
      fillStyle: "", strokeStyle: "", globalAlpha: 1,
    });
    const run = (src: string) => w.eval(src);
    run(`
      var $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)];
      var esc=(s)=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
      var store={_:{},get(k,d){return k in this._?this._[k]:d},set(k,v){this._[k]=v;return true}};
      var wsp={open:true,editing:"src/main.ts",tab:"edit",mtab:"code",dirty:false,stale:null};
      var wsFiles=[{path:"src/main.ts"},{path:"src/util.ts"}];
      function wspEdit(p){wsp.editing=p;wsp.tab="edit";document.querySelector("#wsp-tabs").innerHTML="x";}
      function wspCloseFile(){wsp.editing=null;wsp.tab="preview";}
      function wspTab(t){wsp.tab=t;}
      function wspGuard(next){next();}
      function wspSelect(p){window._sel=p;}
      function wspIsMobile(){return false;}
      function wspConOpen(on){document.querySelector("#wsp-con-b").hidden=!on;}
      function wspErrorItems(){return[{source:"static",path:"src/main.ts",line:2,col:3,message:"Type error"}];}
      function wspWarningItems(){return[{source:"warn",path:"src/util.ts",line:1,col:1,message:"Unused"}];}
      document.querySelector("#wi-ed").value =
        "export function alpha() {\\n return 1;\\n}\\nclass Beta {\\n run() { return 2; }\\n}";
    `);
    run(await read("ui/vs-studio.js"));
    await new Promise((r) => setTimeout(r, 60));
    const doc = w.document;
    const tabs = [...doc.querySelectorAll("[data-vs-tab]")].map((b: any) => b.dataset.vsTab);
    assert(tabs.includes("src/main.ts"), `document tab for open file: ${tabs}`);
    assert(doc.querySelector("#wsp-tab-preview"), "preview tab kept");
    assert(doc.querySelector(".wsp-navbar"), "breadcrumb/nav bar injected");
    const crumbs = [...doc.querySelectorAll(".vs-crumb")].map((b: any) => b.textContent);
    assert(crumbs.join("/") === "src/main.ts", `breadcrumb: ${crumbs}`);
    const syms = [...doc.querySelectorAll(".vs-symbols option")].map((o: any) => o.textContent);
    assert(syms.some((s: string) => s.includes("alpha")), `symbols: ${syms}`);
    assert(syms.some((s: string) => s.includes("Beta")), `symbols: ${syms}`);
    assert(doc.querySelector(".vs-minimap"), "minimap injected");
    assert(doc.querySelector("[data-vs-cmd='goto']"), "go-to-line menu command");
    // Opening a second file adds a tab; both stay.
    run(`wspEdit("src/util.ts")`);
    await new Promise((r) => setTimeout(r, 60));
    const tabs2 = [...doc.querySelectorAll("[data-vs-tab]")].map((b: any) => b.dataset.vsTab);
    assert(tabs2.length === 2, `two document tabs: ${tabs2}`);
    // Error List tab shows rows and hides Output.
    doc.querySelector("#wsp-tool-errors").click();
    assert(!doc.querySelector("#wsp-errlist").hidden, "error list visible");
    assert(doc.querySelector("#wsp-con-b").hidden, "output hidden in error mode");
    assert(doc.querySelectorAll(".vs-err-row").length === 2, "error+warning rows");
    doc.querySelector("#wsp-tool-output").click();
    assert(!doc.querySelector("#wsp-con-b").hidden, "output restored");
    // Options search filters categories.
    const s = doc.querySelector("#settings-search");
    s.value = "minimap";
    s.dispatchEvent(new w.Event("input", { bubbles: true }));
    const visible = [...doc.querySelectorAll(".settings-nav button")].filter((b: any) => !b.hidden);
    assert(visible.length === 1 && visible[0].dataset.settingsTarget === "settings-editor",
      `options search: ${visible.map((b: any) => b.dataset.settingsTarget)}`);
    dom.window.close();
  },
});
