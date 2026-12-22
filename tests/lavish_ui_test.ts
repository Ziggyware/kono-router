/** Ultra-lavish theme contracts (2026-12-13, amended 2026-12-22).
 *  lavish.css and chat-linear.css remain in-tree as alternate single-surface
 *  themes (chat_view_reveal_test consumes them) but are NOT linked at
 *  runtime: the shipped index.html loads look-and-feel.css before polish.css,
 *  and polish.css is the single final stylesheet (pinned by
 *  view_polish_test). The Dec-13 "lavish/chat-linear load last" contract was
 *  superseded by the polish layer and is asserted accordingly. */
const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
const css = await Deno.readTextFile(new URL("../ui/lavish.css", import.meta.url));
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
Deno.test("lavish/chat-linear stay unlinked; polish.css is the final stylesheet", () => {
  // The overlay design was superseded by the polish layer (view_polish_test
  // pins polish.css last). The theme files ship in-tree for the
  // chat_view_reveal_test file assertions but must not be linked.
  assert(!html.includes('/ui/lavish.css">'), "lavish.css is not linked");
  assert(!html.includes('/ui/chat-linear.css">'), "chat-linear.css is not linked");
  const sheets = [...html.matchAll(/<link rel="stylesheet" href="\/ui\/[^"]+">/g)];
  assert(sheets.length > 1, "other stylesheets exist");
  const polish = html.indexOf('<link rel="stylesheet" href="/ui/polish.css">');
  assert(polish > 0, "polish.css is loaded");
  assert(sheets[sheets.length - 1].index === polish, "polish.css is last");
  const lnf = html.indexOf('<link rel="stylesheet" href="/ui/look-and-feel.css">');
  assert(lnf > 0 && lnf < polish, "look-and-feel.css loads before polish.css");
});
Deno.test("lavish keeps tap targets, compact events, no sideways scroll", () => {
  assert(/#nav button \{[^}]*min-height: 44px/.test(css), "nav targets 44px");
  assert(/\.q-opt \{[^}]*min-height: 48px/.test(css), "question options thumb-sized");
  assert(/\.patch-actions button \{[^}]*min-height: 44px/.test(css), "patch actions 44px");
  assert(/\.tl-row-btn, #v-chat \.chat \.tl-call-btn \{\s*border-radius: 9px; min-height: 36px/.test(css), "event rows stay compact");
  assert(/overflow-x: clip/.test(css), "phone never scrolls sideways");
});
Deno.test("lavish motion respects prefers-reduced-motion", () => {
  assert(/@media \(prefers-reduced-motion: reduce\)/.test(css), "reduced-motion block exists");
  assert(/animation-duration: \.001s !important/.test(css), "animations stilled");
});
Deno.test("lavish never paints the editor line mirror", () => {
  assert(!/\.wi-line-mirror\s*\{[^}]*color:/.test(css), "mirror stays transparent (Dec 13 pannable-color bug)");
  assert(!/\.wi-line-mirror/.test(css.replace(/\/\*[\s\S]*?\*\//g, "")), "mirror untouched outside comments");
});
Deno.test("lavish is CSS-only richness inside a lean gzip budget", async () => {
  assert(!/url\(/.test(css), "no assets, fonts, or images");
  const gz = await new Response(
    new Blob([css]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
  assert(gz.byteLength < 6500, `lavish.css gzips to ${gz.byteLength} B (budget 6500)`);
});
Deno.test("lavish covers every surface with the signature system", () => {
  for (const hook of [
    "--lux-grad", ".tl-card", ".q-card", ".patch-card", ".composer .wrapc",
    "#csend", "#nav button[aria-selected=\"true\"]", "#v-tools .tp-state.on",
    ".wi-ctx-menu", ".sheet", ".settings-nav", ".ws-empty", ".model-option",
    ".mode-switch-btn", ":focus-visible", "::selection",
  ]) {
    assert(css.includes(hook), `lavish surface missing: ${hook}`);
  }
  assert(/data-theme="light"/.test(css), "light theme first-class");
});
