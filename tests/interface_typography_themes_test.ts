/**
 * Typography interface themes: eight better-font themes using only
 * system-available stacks (no webfont fetch), full palette + design
 * tokens, editor subtree excluded.
 * Run: deno test -A tests/interface_typography_themes_test.ts
 */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) =>
  Deno.readTextFile(new URL("../" + p, import.meta.url));

const THEMES: Record<string, string> = {
  fluent: "Segoe UI Variable Text",
  atelier: "Charter",
  grotesk: "Avenir Next",
  humanist: "Corbel",
  palatino: "Palatino Linotype",
  cascadia: "Cascadia Code",
  rounded: "SF Pro Rounded",
  bahnschrift: "Bahnschrift",
};
const TOKENS = [
  "--ui-bg",
  "--ui-surface",
  "--ui-raised",
  "--ui-text",
  "--ui-muted",
  "--ui-border",
  "--ui-accent",
  "--ui-accent-text",
  "--th-font",
  "--th-display",
  "--th-size",
  "--th-chat-size",
  "--th-lh",
  "--th-radius",
  "--th-radius-lg",
  "--th-bw",
  "--th-shadow",
  "--th-bg-image",
  "--th-panel-image",
  "--th-header-image",
  "--th-msg-pad",
  "--th-msg-gap",
  "--th-chat-width",
  "--th-control-h",
  "--th-row-h",
  "--th-accent2",
];

Deno.test("typography themes define palette, tokens and quality stacks", async () => {
  const css = await read("ui/themes-typography.css");
  for (const [theme, font] of Object.entries(THEMES)) {
    const start = css.indexOf(`:root[data-ui-theme="${theme}"] {`);
    assert(start >= 0, `${theme} block present`);
    const block = css.slice(start, css.indexOf("\n}", start));
    for (const token of TOKENS) {
      assert(block.includes(token + ":"), `${theme} defines ${token}`);
    }
    assert(block.includes(font), `${theme} uses ${font}`);
  }
  // Distinct typefaces, not one stack recolored.
  const fonts = new Set(
    [...css.matchAll(/--th-font:([^;]+);/g)].map((m) => m[1]),
  );
  assert(fonts.size >= 8, `distinct body stacks: ${fonts.size}`);
  assert(css.includes("--th-features"), "OpenType features token");
  assert(css.includes("font-optical-sizing:auto"), "optical sizing applied");
  assert(
    css.includes("text-rendering:optimizeLegibility"),
    "legibility rendering",
  );
});

Deno.test("no external font fetch; editor decoupled; wired into page + settings", async () => {
  const [css, index, prefs] = await Promise.all([
    read("ui/themes-typography.css"),
    read("index.html"),
    read("ui/preferences.js"),
  ]);
  assert(!css.includes("@import"), "no @import");
  assert(!/url\(\s*['"]?https?:/i.test(css), "no remote url()");
  assert(!css.includes("@font-face"), "no webfont faces");
  for (const line of css.replace(/\/\*[\s\S]*?\*\//g, "").split("\n")) {
    if (
      line.includes("#wsp-ed") ||
      (line.includes(".wsp-ed") && !line.includes(":not(.wsp-ed"))
    ) {
      throw new Error(`typography theme rule targets editor: ${line.trim()}`);
    }
  }
  assert(
    css.includes(":is(code,pre):not(.wsp-ed *)"),
    "code rule excludes editor",
  );
  assert(index.includes("/ui/themes-typography.css"), "stylesheet linked");
  for (
    const label of [
      "Fluent · Cascade Variable",
      "Atelier · Charter Serif (light)",
      "Grotesk · Avenir",
      "Humanist · Corbel",
      "Palatino · Book (light)",
      "Cascadia · Code Mono",
      "Rounded · SF Soft",
      "Bahnschrift · DIN Industrial",
    ]
  ) assert(prefs.includes(label), `label: ${label}`);
  assert(prefs.includes('default: "navy"'), "navy remains default");
});
