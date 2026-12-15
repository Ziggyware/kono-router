/** Streaming code blocks: files/code thought about display as code
 *  blocks while streaming in; thinking collapses on final response. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

async function loadHelpers() {
  const md = await read("ui/thinking-markdown.js");
  const start = md.indexOf("// ---- streaming code blocks");
  const end = md.length;
  assert(start > 0 && end > start, "streaming code block helpers present");
  const esc = (s: unknown) =>
    String(s ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
  const highlightCode = (code: string) => esc(code);
  return new Function("esc", "highlightCode",
    `${md.slice(start, end)}; return { splitCodeFences, codeRichHtml, hasCodeFence, extractStreamingFile, langForPath, thinkingHtml, mdProseHtml };`,
  )(esc, highlightCode) as any;
}

Deno.test("unclosed fence streams as a code block, prose stays prose", async () => {
  const h = await loadHelpers();
  const segs = h.splitCodeFences("writing the file now\n```ts\nconst x = 1;\nconst y");
  assert(segs.length === 2 && segs[1].type === "code" && segs[1].lang === "ts" && !segs[1].closed, "open fence is code");
  assert(segs[1].code.includes("const y"), "partial code kept");
  const html = h.codeRichHtml("plan\n```js\nlet a = '<b>';\n```\ndone");
  assert(html.includes('class="code-block stream-code"'), "fence renders code-block");
  assert(html.includes("&lt;b&gt;") && !html.includes("<b>"), "code escaped");
  assert(html.startsWith("plan\n") && html.endsWith("done"), "prose preserved");
  assert(h.hasCodeFence("```py\nx") && !h.hasCodeFence("plain `code` text"), "fence detection");
});

Deno.test("streaming file write extracted from partial JSON arguments", async () => {
  const h = await loadHelpers();
  const partial = '{"path":"src/app.ts","content":"export const a = 1;\\nconst s = \\"hi\\";\\n// tail';
  const f = h.extractStreamingFile(partial);
  assert(f && f.path === "src/app.ts" && f.lang === "ts" && f.partial, "partial file identity");
  assert(f.content === 'export const a = 1;\nconst s = "hi";\n// tail', `partial content unescaped, got ${JSON.stringify(f.content)}`);
  const done = h.extractStreamingFile('{"path":"index.html","content":"<h1>x</h1>","overwrite":true}');
  assert(done && done.lang === "html" && done.rest.overwrite === true && !done.partial, "complete file + rest params");
  assert(h.extractStreamingFile('{"query":"hello"}') === null, "no file body, no block");
  assert(h.langForPath("Dockerfile") === "dockerfile" && h.langForPath("a/b.py") === "py", "lang from path");
});

Deno.test("thinking, panels and answer code use code blocks; collapse on final", async () => {
  const render = await read("ui/chat-render.js");
  const tl = await read("ui/chat-render-timeline.js");
  const live = await read("ui/chat-render-timeline-live.js");
  const md = await read("ui/core-markdown.js");
  // Reasoning fences -> code blocks while streaming.
  assert(render.includes("hasCodeFence(text)") && render.includes("thinkingHtml(text)"), "reasoning parsed + code blocks");
  // Tool parameters: streaming file -> named code block; panels rich.
  assert(tl.includes("extractStreamingFile(row.request)") && tl.includes("codeBlockHtml(file.content"), "file write code block");
  assert(tl.includes("codeRichHtml(data.text)"), "panel fences code blocks");
  assert(live.includes("tlSetPanelBody(panel, data)"), "live panel body sync");
  // Answer code highlighted while streaming, not only at final.
  assert(md.includes('code.dataset.hl = final ? "1" : "stream"'), "streaming highlight");
  // Collapse when final response arrives (unless reader toggled):
  // reasoning open only while live; timeline work fallback live&&isLast;
  // receiving-text view collapsed when not live.
  assert(render.includes("if (!k.rsTouched) rsSet(rs, k, live)"), "reasoning collapses on final");
  assert(live.includes("tlApplyOpen(node, m, node.key, ctx.live && isLast)"), "thinking block collapses on final");
  assert(render.includes(': live ? "five" : "collapsed"'), "text view collapses on final");
});

Deno.test("thinking text parsed as markdown, code fences as code blocks", async () => {
  const h = await loadHelpers();
  const html = h.thinkingHtml("**Plan** first\n\n- check `x < y`\n- then *ship*\n\n```ts\nconst a = 1;\n```\ndone");
  assert(html.includes("<strong>Plan</strong>"), "bold parsed");
  assert(html.includes("<li>check <code>x &lt; y</code></li>"), "list + inline code parsed/escaped");
  assert(html.includes("<em>ship</em>"), "italic parsed");
  assert(html.includes('class="code-block stream-code"'), "fence is code block");
  assert(!html.includes("**Plan**"), "no raw markdown markers");
  const xss = h.thinkingHtml("<script>alert(1)</script> **ok**");
  assert(!xss.includes("<script>"), "raw html escaped in thinking");
});

Deno.test("thinking parser: HTML fragments, entities, multiplication, tables, indented fences", async () => {
  const h = await loadHelpers();
  // Unfenced HTML fragment -> escaped code block, indentation intact.
  const frag = h.thinkingHtml('now the markup:\n<div class="x">\n  <span>hi</span>\n</div>\ndone');
  assert(frag.includes('class="code-block stream-code"') && frag.includes("&lt;div"), `html fragment code block: ${frag}`);
  assert(!frag.includes('<div class="x">'), "raw HTML never rendered as DOM");
  // Single inline tag mention stays prose text.
  const inline = h.thinkingHtml("use a <div> here and Array<string> there");
  assert(inline.includes("&lt;div&gt;") && !inline.includes("code-block"), `inline tag prose: ${inline}`);
  // Entities not double-escaped; multiplication not italic.
  assert(h.mdProseHtml("&lt;div&gt; &amp; &copy;").includes("&lt;div&gt; &amp; &copy;"), "entities preserved");
  assert(!h.mdProseHtml("2 * 3 * 4").includes("<em>"), "multiplication not emphasis");
  assert(h.mdProseHtml("a *real* word").includes("<em>real</em>"), "emphasis still works");
  // Balanced-paren link, reference link, double-backtick code.
  assert(h.mdProseHtml("[docs](https://example.com/a_(b))").includes('href="https://example.com/a_(b)"'), "balanced paren link");
  assert(h.mdProseHtml("[docs][d]\n\n[d]: https://example.com").includes('href="https://example.com"'), "reference link");
  assert(h.mdProseHtml("``a `b` c``").includes("<code>a `b` c</code>"), "double backtick code");
  // Table, merged blockquote, setext heading.
  const tbl = h.mdProseHtml("| a | b |\n|---|---|\n| 1 | 2 |");
  assert(tbl.includes("<table>") && tbl.includes("<td>1</td>"), `table: ${tbl}`);
  const q = h.mdProseHtml("> one\n> two");
  assert((q.match(/<blockquote>/g) ?? []).length === 1 && q.includes("one<br>two"), `merged quote: ${q}`);
  assert(h.mdProseHtml("Title\n===").includes("<h1>Title</h1>"), "setext heading");
  // Indented fence + info string does not leak into code.
  const segs = h.splitCodeFences('- item\n  ```html title="index.html"\n  <p>x</p>\n  ```\n');
  const code = segs.find((x: any) => x.type === "code");
  assert(code && code.lang === "html" && code.code === "<p>x</p>", `indented fence/info: ${JSON.stringify(segs)}`);
  assert(h.hasCodeFence("  ```js\nx"), "indented fence detected");
});
