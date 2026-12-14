/** Ultra-lavish overlay contracts (2026-12-13): lavish.css loads last,
 *  keeps the spine (44px targets, compact events, no sideways scroll),
 *  respects reduced motion, never paints the editor line mirror, and
 *  stays inside a lean gzip budget (Render bandwidth is scarce). */
const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
const css = await Deno.readTextFile(new URL("../ui/lavish.css", import.meta.url));
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
Deno.test("lavish overlay loads after every other stylesheet", () => {
  const lavish = html.indexOf('<link rel="stylesheet" href="/ui/lavish.css">');
  assert(lavish > 0, "lavish.css is loaded");
  const sheets = [...html.matchAll(/<link rel="stylesheet" href="\/ui\/[^"]+">/g)];
  assert(sheets.length > 1, "other stylesheets exist");
  // Linear single-surface (Dec 14) loads after lavish by design.
  const linear = html.indexOf('<link rel="stylesheet" href="/ui/chat-linear.css">');
  assert(linear > lavish, "chat-linear.css loads after lavish");
  assert(sheets[sheets.length - 1].index === linear, "chat-linear.css is last");
});
Deno.test("lavish keeps tap targets, compact events, no sideways scroll", () => {
  assert(/#nav button \{[^}]*min-height: 44px/.test(css), "nav targets 44px");
  assert(/\.q-opt \{[^}]*min-height: 48px/.test(css), "question options thumb-sized");
  assert(/\.patch-actions button \{[^}]*min-height: 44px/.test(css), "patch actions 44px");
  assert(/button\.tl-row-btn, #v-chat \.chat button\.tl-call-btn \{\s*border-radius: 9px; min-height: 36px/.test(css), "event rows stay compact");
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
