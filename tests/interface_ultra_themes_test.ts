/**
 * Ultra expert interface themes (2026-12-14): every interface theme is a
 * full design language (typography, density, geometry, elevation,
 * texture), applied across chat/workspace/settings, with the code
 * editor subtree excluded so editor themes stay decoupled.
 * Run: deno test -A tests/interface_ultra_themes_test.ts
 */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

const THEMES = [
  "navy", "midnight", "ocean", "violet", "forest", "ember",
  "rose", "slate", "graphite", "contrast", "solar", "paper",
];
const TOKENS = [
  "--th-font", "--th-display", "--th-size", "--th-chat-size", "--th-lh",
  "--th-radius", "--th-radius-lg", "--th-bw", "--th-shadow",
  "--th-bg-image", "--th-panel-image", "--th-header-image",
  "--th-msg-pad", "--th-msg-gap", "--th-chat-width",
  "--th-control-h", "--th-row-h", "--th-accent2",
];

Deno.test("every interface theme defines the full design-language tokens", async () => {
  const css = await read("ui/cli.css");
  const ultra = css.slice(css.indexOf("Ultra expert interface themes"));
  assert(ultra.length > 0, "ultra theme section present");
  for (const theme of THEMES) {
    const start = ultra.indexOf(`:root[data-ui-theme="${theme}"] {`);
    assert(start >= 0, `${theme} token block present`);
    const block = ultra.slice(start, ultra.indexOf("}", start));
    for (const token of TOKENS) {
      // navy inherits shared defaults for font/display; it must still
      // override geometry, density and atmosphere.
      if (theme === "navy" && (token === "--th-font" || token === "--th-display")) continue;
      assert(block.includes(token + ":"), `${theme} defines ${token}`);
    }
  }
  // Themes must actually differ, not just recolor: distinct radii,
  // typefaces and densities across the assortment.
  const radii = new Set([...ultra.matchAll(/--th-radius:([^;]+);/g)].map((m) => m[1]));
  assert(radii.size >= 8, `distinct radii: ${[...radii].join(",")}`);
  const fonts = new Set([...ultra.matchAll(/--th-font:([^;]+);/g)].map((m) => m[1]));
  assert(fonts.size >= 6, `distinct typefaces: ${fonts.size}`);
  const widths = new Set([...ultra.matchAll(/--th-chat-width:([^;]+);/g)].map((m) => m[1]));
  assert(widths.size >= 6, `distinct chat measures: ${[...widths].join(",")}`);
});

Deno.test("ultra themes apply to chat, workspace chrome and settings", async () => {
  const css = await read("ui/cli.css");
  for (const needle of [
    "html[data-ui-theme] body {",
    "background-image:var(--th-bg-image) !important",
    "html[data-ui-theme] #thread .msg {",
    "border-radius:var(--th-radius-lg) !important",
    "margin-left:var(--th-user-indent) !important",
    "html[data-ui-theme] .composer {",
    "backdrop-filter:blur(var(--th-blur))",
    "html[data-ui-theme] #wsp {",
    "html[data-ui-theme] #wsp-tree .tr {",
    "height:var(--th-row-h) !important",
    "html[data-ui-theme] .side {",
    "html[data-ui-theme] .setgroup {",
    "html[data-ui-theme] header {",
    "@media (prefers-reduced-motion:reduce)",
  ]) assert(css.includes(needle), `application layer: ${needle}`);
});

Deno.test("editor stays decoupled from interface themes", async () => {
  const css = await read("ui/cli.css");
  // VS editor chrome lives in ui/vs-studio.css, asserted in vs_studio_test.
  const ultra = css.slice(css.indexOf("Ultra theme application layer"));
  // No ultra rule may target the editor pane or its descendants.
  for (const line of ultra.split("\n")) {
    if (line.includes("#wsp-ed") && !line.includes(":not(.wsp-ed")) {
      throw new Error(`ultra theme rule targets editor: ${line.trim()}`);
    }
  }
  assert(ultra.includes(":is(button,select,input,textarea):not(.wsp-ed *)"), "controls exclude editor");
  assert(ultra.includes(":not(.wsp-ed *)::selection"), "selection excludes editor");
  assert(ultra.includes(":not(.wsp-ed *)::-webkit-scrollbar"), "scrollbars exclude editor");
  // Editor palettes still scoped to the editor only.
  assert(css.includes(':root[data-editor-theme="dracula"] :is(#wsp-ed, #thread)'), "editor palette intact");
});

Deno.test("theme choices labelled as design languages, navy default", async () => {
  const prefs = await read("ui/preferences.js");
  for (const label of [
    "Navy · Precision Console (default)", "Midnight · Nebula Glass",
    "Ocean · Abyssal Current", "Violet · Ultraviolet Lab", "Forest · Canopy",
    "Ember · Forge", "Rose · Velvet Noir", "Slate · Swiss Editorial",
    "Graphite · Brutalist Mono", "Contrast · Signal Max",
    "Solar · Desert Editorial (light)", "Paper · Newsprint (light)",
  ]) assert(prefs.includes(label), `label: ${label}`);
  assert(prefs.includes('default: "navy"'), "navy remains default");
});
