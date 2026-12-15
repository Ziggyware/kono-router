/**
 * Light interface themes (10, quality system fonts, no downloads) and
 * rich theme-coherent chat colorization. Editor subtree excluded.
 * Run: deno test -A tests/interface_light_themes_chat_color_test.ts
 */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) =>
  Deno.readTextFile(new URL("../" + p, import.meta.url));

const THEMES: Record<string, string> = {
  porcelain: "Segoe UI Variable Text",
  constantia: "Constantia",
  candara: "Candara",
  optima: "Optima",
  franklin: "Franklin Gothic Medium",
  century: "Century Gothic",
  lucida: "Lucida Grande",
  arctic: "Helvetica Neue",
  sakura: "SF Pro Rounded",
  ledger: "Georgia",
};
const TOKENS = [
  "--ui-bg", "--ui-surface", "--ui-raised", "--ui-text", "--ui-muted",
  "--ui-border", "--ui-accent", "--ui-accent-text", "--th-font",
  "--th-display", "--th-size", "--th-chat-size", "--th-lh", "--th-radius",
  "--th-radius-lg", "--th-bw", "--th-shadow", "--th-bg-image",
  "--th-panel-image", "--th-header-image", "--th-msg-pad", "--th-msg-gap",
  "--th-chat-width", "--th-control-h", "--th-row-h", "--th-accent2",
];

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

Deno.test("light themes: palette, tokens, fonts, light + readable", async () => {
  const css = await read("ui/themes-light.css");
  assert(css.includes("color-scheme:light"), "light color-scheme");
  for (const [theme, font] of Object.entries(THEMES)) {
    const start = css.indexOf(`:root[data-ui-theme="${theme}"] {`);
    assert(start >= 0, `${theme} block present`);
    const block = css.slice(start, css.indexOf("\n}", start));
    for (const token of TOKENS) {
      assert(block.includes(token + ":"), `${theme} defines ${token}`);
    }
    assert(block.includes(font), `${theme} uses ${font}`);
    const v = Object.fromEntries(
      [...block.matchAll(/(--ui-[\w-]+):(#[0-9a-f]{6})/g)]
        .map((m) => [m[1], m[2]]),
    );
    assert(lum(v["--ui-bg"]) > 0.55, `${theme} bg is light`);
    assert(lum(v["--ui-text"]) < 0.08, `${theme} text is dark`);
    assert(contrast(v["--ui-text"], v["--ui-bg"]) >= 7, `${theme} text contrast`);
    assert(contrast(v["--ui-muted"], v["--ui-bg"]) >= 4.5, `${theme} muted contrast`);
    assert(contrast(v["--ui-accent"], v["--ui-bg"]) >= 4.5, `${theme} accent contrast`);
    assert(
      contrast(v["--ui-accent-text"], v["--ui-accent"]) >= 4.5,
      `${theme} on-accent contrast`,
    );
  }
  const fonts = new Set(
    [...css.matchAll(/--th-font:([^;]+);/g)].map((m) => m[1]),
  );
  assert(fonts.size >= 10, `distinct body stacks: ${fonts.size}`);
});

Deno.test("no external fetch; editor decoupled; wired into page + settings", async () => {
  const [css, chat, index, prefs] = await Promise.all([
    read("ui/themes-light.css"),
    read("ui/chat-colorize.css"),
    read("index.html"),
    read("ui/preferences.js"),
  ]);
  for (const [name, text] of [["light", css], ["chat", chat]] as const) {
    assert(!text.includes("@import"), `${name}: no @import`);
    assert(!/url\(\s*['"]?https?:/i.test(text), `${name}: no remote url()`);
    assert(!text.includes("@font-face"), `${name}: no webfont faces`);
    for (const line of text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n")) {
      if (
        line.includes("#wsp-ed") ||
        (line.includes(".wsp-ed") && !line.includes(":not(.wsp-ed"))
      ) throw new Error(`${name} rule targets editor: ${line.trim()}`);
    }
  }
  assert(index.includes("/ui/themes-light.css"), "light stylesheet linked");
  assert(index.includes("/ui/chat-colorize.css"), "chat stylesheet linked");
  for (
    const label of [
      "Porcelain · Segoe Variable (light)",
      "Constantia · Book Serif (light)",
      "Candara Meadow (light)",
      "Optima Coast (light)",
      "Franklin Press (light)",
      "Century Sky (light)",
      "Lucida Mist (light)",
      "Arctic Helvetica (light)",
      "Sakura Soft (light)",
      "Ledger Ink (light)",
    ]
  ) assert(prefs.includes(label), `label: ${label}`);
  assert(prefs.includes('default: "navy"'), "navy remains default");
});

Deno.test("chat colorization covers headings/code/links/lists/tables/status/diffs", async () => {
  const css = await read("ui/chat-colorize.css");
  for (
    const needle of [
      "--chat-h1", "--chat-h2", "--chat-h3", "--chat-h4",
      ".md h1", ".md h2", ".md h3",
      "--chat-link", "a:visited", "a:hover",
      "li::marker", "li li::marker", 'input[type="checkbox"]',
      "tbody tr:nth-child(even)", "tbody tr:hover",
      ".hljs-keyword", ".hljs-string", ".hljs-number", ".hljs-title",
      ".hljs-type", ".hljs-attr", ".hljs-comment", ".hljs-meta",
      ".tl-ok", ".tl-bad", ".tl-running", ".tl-op-info",
      ".diff-add", ".diff-del", ".diff-hunk", ".diff-meta", ".diff-ctx",
      "blockquote", ".md hr", "summary::marker", ".md mark", ".md kbd",
    ]
  ) assert(css.includes(needle), `chat color: ${needle}`);
  // Theme-coherent: hues derive from theme tokens, scoped to #thread.
  assert(css.includes("var(--ui-accent)"), "derives from accent");
  assert(css.includes("var(--th-accent2"), "derives from accent2");
  assert(css.includes("color-mix"), "color-mix derivation");
  for (const line of css.replace(/\/\*[\s\S]*?\*\//g, "").split("\n")) {
    if (line.includes("#thread") || !line.includes("{")) continue;
    if (line.includes(":root[data-ui-theme]")) continue;
    throw new Error(`chat rule not scoped to #thread: ${line.trim()}`);
  }
});
