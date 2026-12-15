/**
 * Editor/UI decoupling + token customization + vendored highlight.js +
 * pastel themes (2026-12-14). Editor colors must never reach the UI:
 * variables live on #wsp-ed only, editor CSS is scoped to #wsp-ed, and
 * no follow-app/app-colors coupling remains.
 * Run: deno test --unstable-kv -A tests/editor_token_colors_test.ts
 */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

Deno.test("editor variables are set on #wsp-ed, never :root", async () => {
  const view = await read("ui/preferences-view.js");
  assert(!/root\.style\.setProperty\('--editor-/.test(view), "editor var set on root");
  assert(!/documentElement\.style\.setProperty\('--editor-/.test(view), "editor var set on documentElement");
  assert(view.includes('const edPane = $("#wsp-ed")'), "edPane handle missing");
  assert(view.includes("edPane.style.setProperty(t.css"), "token vars must go on edPane");
});

Deno.test("no follow-app / app-colors coupling; classic is a fixed palette", async () => {
  const prefs = await read("ui/preferences.js");
  assert(!prefs.includes("follow app"), "follow-app choice remains");
  assert(!prefs.includes('"App colors"'), "app-colors choice remains");
  assert(prefs.includes('default: "vscodeDark"'), "default editor theme must be decoupled");
  const editorCss = await read("ui/editor.css");
  assert(!editorCss.includes('[data-editor-theme="vscode"][data-theme="light"]'), "vscode still tracks app lightness");
  const tokens = await read("ui/editor-tokens.css");
  assert(tokens.includes(':root[data-editor-theme="classic"] :is(#wsp-ed, #thread)'), "classic palette missing");
  // Every editor-tokens rule is scoped to the editor subtree.
  for (const line of tokens.split("\n")) {
    if (line.includes("{") && line.includes("color:") && !line.trim().startsWith("/*")) {
      assert(line.includes("#wsp-ed"), `unscoped editor color rule: ${line.trim()}`);
    }
  }
});

Deno.test("token customization covers global + per-language elements", async () => {
  const prefs = await read("ui/preferences.js");
  for (const lang of ["Html", "Xml", "Css", "Json", "Cs", "Js", "Ts"]) {
    assert(prefs.includes(`${lang}: [`), `missing ${lang} token group`);
  }
  assert(prefs.includes("editorTokenCustom"), "token customize toggle missing");
  const tokens = await read("ui/editor-tokens.css");
  for (const lang of ["html", "xml", "css", "json", "cs", "js", "ts"]) {
    assert(tokens.includes(`[data-lang="${lang}"]`), `missing ${lang} token CSS`);
  }
  for (const cls of ["hl-kw", "hl-str", "hl-num", "hl-comm", "hl-fn", "hl-type", "hl-tag", "hl-attr", "hl-lit", "hl-dec", "hl-doc", "hl-key", "hl-bool", "hl-null", "hl-pre"]) {
    assert(tokens.includes("." + cls), `missing .${cls} color`);
  }
});

Deno.test("vendored highlight.js: core + grammars local, no CDN", async () => {
  const md = await read("ui/core-markdown.js");
  assert(!md.includes("cdn.jsdelivr.net/npm/@highlightjs"), "hljs still from CDN");
  assert(md.includes('import("/ui/hljs-core.js")'), "vendored core loader missing");
  assert(md.includes("hljs-lang-"), "per-language lazy load missing");
  for (const lang of ["csharp", "xml", "css", "json", "typescript", "javascript", "python", "rust", "go", "java", "php", "ruby", "swift", "kotlin", "yaml", "sql", "markdown"]) {
    const body = await read(`ui/hljs-lang-${lang}.js`);
    assert(body.length > 200, `grammar ${lang} too small`);
  }
  const core = await read("ui/hljs-core.js");
  assert(core.includes("Highlight.js v11"), "vendored core header missing");
  const analyze = await read("ui/workspace-analyze.js");
  for (const ext of ['cs:"cs"', 'xml:"xml"', 'rs:"rust"', 'kt:"kotlin"', 'ps1:"powershell"']) {
    assert(analyze.includes(ext), `langOf missing ${ext}`);
  }
});

Deno.test("pastel themes + font roles, editor excluded", async () => {
  const pastel = await read("ui/themes-pastel.css");
  for (const theme of ["matcha", "cottonCandy", "lavenderMist", "aliceBlue", "peachSorbet", "mintCream"]) {
    assert(pastel.includes(`[data-ui-theme="${theme}"]`), `missing pastel theme ${theme}`);
  }
  for (const hex of ["#dde7c7", "#e8f6e3", "#f9f8f4", "#f1c0b9", "#ffd1dc", "#bde0fe", "#cdb4db", "#e8deff", "#ffe0e6", "#d4f5e9", "#ffe5d4", "#d6eeff", "#edf2fb", "#d7e3fc", "#ccdbfd"]) {
    assert(pastel.toLowerCase().includes(hex), `research color ${hex} missing`);
  }
  assert(!pastel.includes("#000000") && !pastel.includes("#ffffff"), "pure black/white in pastel themes");
  for (const role of ["--font-body", "--font-chat", "--font-display", "--font-heading", "--font-code", "--font-dev", "--font-data"]) {
    assert(pastel.includes(role), `font role ${role} missing`);
  }
  for (const font of ["Inter", "DM Sans", "Instrument Serif", "Fraunces", "Manrope", "JetBrains Mono", "Fira Code", "Geist"]) {
    assert(pastel.includes(font), `font ${font} missing`);
  }
  assert(pastel.includes("tabular-nums"), "tabular data figures missing");
  assert(pastel.includes(":not(.wsp-ed *)"), "font roles must exclude editor");
  const prefs = await read("ui/preferences.js");
  assert(prefs.includes('matcha: "Matcha & Cream (pastel)"'), "pastel choice missing in settings");
  const html = await read("index.html");
  assert(html.includes("/ui/themes-pastel.css"), "pastel stylesheet not linked");
  assert(html.includes("/ui/editor-tokens.css"), "editor tokens stylesheet not linked");
});

Deno.test("pixel alignment, spacing tokens, borders max 1px", async () => {
  const align = await read("ui/align.css");
  for (const tok of ["--sp-1", "--sp-2", "--sp-3", "--sp-4", "--field-pad-y", "--field-pad-x", "--field-gap", "--ctl-h", "--border-w:1px"]) {
    assert(align.includes(tok), `spacing token ${tok} missing`);
  }
  assert(align.includes("align-items:center"), "vertical centering missing");
  assert(align.includes("border-width:var(--border-w)"), "1px border guard missing");
  assert(align.includes(":not(.wsp-ed *)"), "alignment must exclude editor internals");
  const html = await read("index.html");
  assert(html.includes("/ui/align.css"), "align stylesheet not linked");
  for (const f of ["dashboard", "workspace", "editor", "cli", "chat-colorize"]) {
    const css = await read(`ui/${f}.css`);
    assert(!/border(?:-top|-right|-bottom|-left)?\s*:\s*[2-9]px/.test(css), `${f}.css has >1px border`);
    assert(!/--th-bw\s*:\s*[2-9]px/.test(css), `${f}.css theme border >1px`);
  }
});

Deno.test("Ln/Col below edit window; all token classes themed", async () => {
  const adorn = await read("ui/editor-adorn.js");
  assert(adorn.includes('statusBar.className = "wi-statusbar"'), "status bar missing");
  assert(adorn.includes("wrap.after(statusBar)"), "status bar must sit below the edit window");
  assert(!adorn.includes("acts?.append(status)"), "Ln/Col must not be in the toolbar");
  const vs = await read("ui/vs-studio.js");
  assert(!vs.includes("vs-pos"), "duplicate navbar Ln/Col remains");
  const tokens = await read("ui/editor-tokens.css");
  for (const cls of ["hljs-variable.language_", "hljs-params", "hljs-subst", "hljs-char.escape_", "hljs-template-tag", "hljs-section", "hljs-tag", "hljs-code", "hl-diff"]) {
    assert(tokens.includes(cls), `unthemed token class ${cls}`);
  }
  const editorCss = await read("ui/editor.css");
  assert(editorCss.includes(".wi-statusbar"), "status bar styling missing");
  for (const theme of ["aurora", "tokyo", "graphite", "paper"]) {
    const block = editorCss.split(`:root[data-editor-theme="${theme}"] :is(#wsp-ed, #thread) {`)[1]?.split("}")[0] ?? "";
    assert(block.includes("--editor-type:"), `${theme} palette lacks type color`);
  }
});
