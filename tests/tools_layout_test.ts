/** Source contracts; real browser scrolling/focus validation remains required. */
const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
const css = await Deno.readTextFile(new URL("../ui/modern.css", import.meta.url));
const base = await Deno.readTextFile(new URL("../ui/dashboard.css", import.meta.url));
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
Deno.test("AI tool editor is hidden when closed and only flex when open", () => {
  const tag = html.match(/<dialog\b[^>]*id="ai-code-editor"[^>]*>/)?.[0] ?? "";
  assert(tag && !/style=|\sopen(?:\s|>|=)/.test(tag), "no unconditional display or open attribute");
  assert(tag.includes('aria-labelledby="ace-title"') && html.includes('id="ace-title"'), "dialog has accessible title");
  assert(/#ai-code-editor:not\(\[open\]\)\s*\{\s*display:none/.test(css), "closed dialog hidden");
  assert(/#ai-code-editor\[open\]\s*\{[^}]*display:flex/.test(css), "open dialog has flex layout");
  assert(/\.ace-body\s*\{[^}]*min-height:0;[^}]*overflow:auto/.test(css), "dialog body can shrink and scroll");
  assert(/\.ace-header\s*\{[^}]*flex:none/.test(css), "close action stays outside scrolling body");
});
Deno.test("page and tool navigation stay outside scrolling content", () => {
  assert(/body\s*\{\s*height:100vh;\s*height:100dvh/.test(css), "dynamic viewport fallback");
  assert(/\.view\s*\{[^}]*overflow: auto/.test(base), "page content has its own scroll container");
  assert(/main\s*\{[^}]*min-height: 0/.test(base), "page container can shrink below content");
  assert(/#v-tools > \.ttabs\s*\{[^}]*position:sticky; top:0;[^}]*overflow-x:auto/.test(css), "tool tabs remain accessible and scroll horizontally");
  assert(html.indexOf("<header") < html.indexOf("<main"), "global header outside main scroller");
});
