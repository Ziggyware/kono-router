/** VS-style find popup: all commands, find in files, find in chat; fab gone;
 * viewport device buttons + split layout work at every width. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

Deno.test("palette wired: css before polish, js before boot", async () => {
  const html = await read("index.html");
  assert(html.indexOf("command-palette.css") < html.indexOf("polish.css"), "palette css before polish");
  assert(html.indexOf("command-palette.js") < html.indexOf("boot.js"), "palette js before boot");
  assert(html.includes("Find in Files") && html.includes("Find in Chat"), "shortcuts sheet lists find modes");
});

Deno.test("palette modes, prefixes, keys", async () => {
  const js = await read("ui/command-palette.js");
  for (const mode of ['"all"', '"commands"', '"files"', '"find-files"', '"find-chat"']) {
    assert(js.includes(mode), `mode ${mode}`);
  }
  assert(js.includes('prefix === ">"') && js.includes('prefix === "@"') && js.includes('prefix === ":"'), "VS prefixes");
  assert(js.includes('key === "p"') && js.includes('key === "f"'), "Ctrl+P / Ctrl+Shift+F / Ctrl+Alt+F");
  assert(js.includes("Alt+") || js.includes("altKey"), "Alt+1..5 mode switch");
});

Deno.test("all commands registered incl themes and options pages", async () => {
  const js = await read("ui/command-palette.js");
  for (const name of [
    "Find in Files", "Find in Chat", "Chat: New Chat", "Workspace: Show ${label}",
    "Editor: Save File", "Editor: Rename Symbol", "Console: Clear",
    "Options: Open Settings", "Help: Keyboard Shortcuts",
  ]) assert(js.includes(name), `command ${name}`);
  assert(js.includes("PREFERENCES.uiTheme") && js.includes("PREFERENCES.editorTheme"), "every theme is a command");
  assert(js.includes("data-settings-target"), "every Options page is a command");
  assert(js.includes("for (const c of commands)"), "pre-registered cmd() commands included");
});

Deno.test("find in files reuses bounded search quietly; find in chat jumps", async () => {
  const js = await read("ui/command-palette.js");
  const analyze = await read("ui/workspace-analyze.js");
  assert(js.includes("wiWorkspaceFind") && js.includes("quiet: true") && js.includes("onRows"), "palette uses workspace search");
  assert(analyze.includes("opts?.quiet") && analyze.includes("opts?.onRows?.(rows, summary)"), "quiet/onRows support");
  assert(js.includes("conv.messages") && js.includes("pal-flash") && js.includes("scrollIntoView"), "chat find jumps + flashes");
  assert(js.includes("wspEdit(r.loc.path"), "file result opens at line");
});

Deno.test("wsp-ready-fab removed everywhere", async () => {
  for (const p of ["index.html", "ui/workspace.css", "ui/cli.css", "ui/workspace-kit.js", "ui/workspace-kit-status.js", "ui/workspace-kit-wiring.js"]) {
    const t = await read(p);
    assert(!t.includes("wsp-ready-fab") && !t.includes("fabShow") && !t.includes("fabHide"), `fab gone from ${p}`);
  }
});

Deno.test("viewport device buttons visible and scale to fit", async () => {
  const css = await read("ui/workspace.css");
  const layout = await read("ui/workspace-layout.js");
  assert(!css.includes(".wsp-devices { display: none"), "device buttons not hidden on desktop");
  assert(css.includes(".wsp-devices button[aria-pressed=\"true\"]"), "pressed state styled");
  assert(css.includes("#wsp-vp { display: none !important; }"), "duplicate select hidden");
  assert(layout.includes("avail > 0 && vp > avail"), "scales whenever viewport wider than stage");
  assert(!layout.includes("wspIsMobile() && vp > avail"), "not mobile-only scaling");
  assert(css.includes("translateX(-50%) scale(var(--vp-scale"), "scaled frame centered");
});

Deno.test("split layout works at all widths", async () => {
  const ed = await read("ui/workspace-editor.js");
  const css = await read("ui/workspace.css");
  assert(ed.includes('function wspPaneMode() { return $("#wsp-layout")?.value || "tab"; }'), "no mobile tab forcing");
  assert(ed.includes("const mobileCode = !split &&"), "split shows both panes on mobile");
  assert(css.includes(".wsp-main.mode-vertical .wsp-panes { display: flex !important; flex-direction: row; }"), "mobile vertical split");
  assert(css.includes(".wsp-main.mode-horizontal .wsp-panes { display: flex !important; flex-direction: column; }"), "mobile horizontal split");
  assert(css.includes(':not([data-mtab="code"]) #wsp-subbar'), "subbar reachable from code tab");
  assert(!ed.includes('$("#wsp-layout").value = "tab"'), "Code/Preview no longer kills split");
});

Deno.test("palette contains settings/tools modes and prefixes", async () => {
  const js = await read("ui/command-palette.js");
  const html = await read("index.html");
  for (const mode of ['"settings"', '"tools"']) assert(js.includes(mode), `mode ${mode}`);
  assert(js.includes('prefix === "#"') && js.includes('prefix === "!"'), "# settings / ! tools prefixes");
  assert(js.includes("konoPaletteSources"), "engine queries the index sources");
  assert(js.includes("ensureTools"), "tools load lazily on palette use");
  assert(html.indexOf("command-palette-index.js") > html.indexOf("command-palette.js"), "index after engine");
  assert(html.indexOf("command-palette-index.js") < html.indexOf("boot.js"), "index before boot");
});

import { loadJsdom } from "./jsdom_harness.ts";
const paletteJsdom = loadJsdom();
Deno.test({
  name: "[ui] palette index: all settings, values, tools, properties; secrets hidden",
  ignore: !paletteJsdom,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { JSDOM } = paletteJsdom;
    const html = `<!doctype html><html><body>
      <aside id="side"><div id="settings-connection">
        <label class="setrow"><span class="lbl">Router API key</span><input id="set-ckey" type="password" value="hunter2-secret"></label>
        <label class="setrow"><span class="lbl">Format</span><select id="pformat"><option value="text">Text</option><option value="json">JSON</option></select></label>
        <label class="setrow"><span class="lbl">Stream</span><input id="pstream" type="checkbox" checked></label>
        <button id="set-export" type="button">Export settings</button>
      </div></aside>
      <input id="cmodel" value="free:auto"><input id="tp-q"><div id="tp-list"></div>
      </body></html>`;
    const dom = new JSDOM(html, { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
    const w = dom.window;
    const run = (src: string) => w.eval(src);
    run(`
      var $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)];
      var esc=(s)=>String(s??"");
      var store={_:{},get(k,d){return k in this._?this._[k]:d},set(k,v){this._[k]=v;return true}};
      var toasts=[]; function toast(m){toasts.push(m);}
      function go(){} function openSettings(){} function saveParams(){}
      function persistPreferences(){} function applyPreferences(){}
      var PARAMS=["pformat","pstream"];
      var themePref="auto", densityPref="comfortable", reducedPref=false;
      function setTheme(v){themePref=v;} function setDensity(v){densityPref=v;} function setReduced(v){reducedPref=v;}
      var cmodelSort="balanced", cmodelWeights={quality:3,speed:2,context:1,reliability:2};
      var tpOpen=null, tpFilter="all", rendered=0;
      function renderTools(){rendered++;}
      function loadTools(){return Promise.resolve();}
      function toolCategoryOf(){return "compute";}
      function exampleArgs(){return {expression:"1+1"};}
      function req(){return Promise.resolve({});}
      var toolList=[{name:"calculate",kind:"compute",description:"Evaluate math",aliases:["calc"],disabled:false,
        parameterDefaults:{expression:"2+2",api_key:"tool-secret-value"},
        parameters:{type:"object",required:["expression"],properties:{
          expression:{type:"string",description:"Math expression"},
          mode:{type:"string",enum:["fast","exact"],default:"fast"},
          opts:{type:"object",properties:{precision:{type:"integer",minimum:0,maximum:15,default:6}}}}}}];
      var toolSkills={calculate:{calls:7,success_rate:1,p50_ms:3}};
      var toolTotals={calls:7}, toolAgent={rounds:32}, toolEnabled=true;
    `);
    // One eval: top-level const/let slices share one lexical scope in the
    // browser; separate evals would not see each other's declarations.
    run([
      await read("ui/config.js"),
      await read("ui/timing-settings.js"),
      await read("ui/preferences.js"),
      "var preferences = parsePreferences(null); window.__prefKeys=()=>Object.keys(PREFERENCES); window.__choiceLabels=()=>Object.values(PREFERENCES).flatMap(r=>Object.values(r.choices??{})); window.__uiTheme=()=>preferences.uiTheme;",
      await read("ui/task-modes.js"),
      await read("ui/models.js"),
      'catalog = [{id:"vendor/model-x", context_window:128000, iq_effective:0.9, supports_reasoning:true}];',
      await read("ui/command-palette-index.js"),
    ].join("\n"));
    const fuzzy = (q: string, t: string) => t.toLowerCase().includes(q.toLowerCase()) ? 1 : -1;
    const settings = w.konoPaletteSources.settings("", fuzzy);
    const names = settings.map((i: any) => i.name + " " + (i.sub || "")).join("\n");
    // Every preference key and every choice value is present.
    const prefKeys = w.__prefKeys() as string[];
    assert(prefKeys.length > 100, `preference schema loaded: ${prefKeys.length}`);
    for (const key of prefKeys) assert(names.includes(key), `setting indexed: ${key}`);
    const choiceLabels = w.__choiceLabels() as string[];
    for (const label of choiceLabels) assert(names.includes(label), `choice value indexed: ${label}`);
    assert(names.includes("timing_"), "timing settings indexed");
    assert(names.includes("Setting: Format = JSON"), "chat parameter values indexed");
    assert(names.includes("Setting: Stream = Off"), "chat parameter boolean values indexed");
    assert(names.includes("Mode: Expand/Build"), "task modes indexed");
    assert(names.includes("Model: vendor/model-x"), "model catalog indexed");
    assert(names.includes("Config: generation.temperature = 0.7"), "built-in config values indexed");
    assert(names.includes("Setting: Export settings"), "options buttons indexed");
    assert(!names.includes("hunter2-secret"), "secret setting value never indexed");
    // Setting a value from the palette actually applies it.
    const dark = settings.find((i: any) => i.name.startsWith("Setting: Color theme") && i.name.includes("Visual Studio Dark"));
    assert(dark, "theme choice item exists");
    dark.run();
    assert(w.__uiTheme() === "vsDark", "palette setting run applies value");
    // Tools: record, actions, properties, schema, enum/default/stats values.
    const tools = w.konoPaletteSources.tools("", fuzzy);
    const tnames = tools.map((i: any) => i.name + " " + (i.sub || "")).join("\n");
    for (const frag of [
      "Tool: calculate", "Tool: calculate — run", "Tool: calculate — disable",
      "Tool: calculate · kind = compute", "Tool: calculate · stats.calls = 7",
      "Tool: calculate · default expression = 2+2",
      "Tool: calculate · expression (string, required)",
      "Tool: calculate · mode = exact", "Tool: calculate · mode default = fast",
      "Tool: calculate · opts.precision (integer)",
      "Tools: totals.calls = 7", "Tools: agent.rounds = 32",
    ]) assert(tnames.includes(frag), `tool indexed: ${frag}`);
    assert(!tnames.includes("tool-secret-value"), "secret tool default value never indexed");
    const exact = tools.find((i: any) => i.name === "Tool: calculate · mode = exact");
    exact.run();
    assert(w.tpOpen === "calculate", "tool value item opens the tool");
    dom.window.close();
  },
});
