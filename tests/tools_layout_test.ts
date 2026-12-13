/** Source contracts for the cleaned-up Tools page (2026-12-13):
 *  one list, no subtabs, no workbench. Real browser validation remains
 *  required for scrolling/focus. */
const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
const css = await Deno.readTextFile(new URL("../ui/modern.css", import.meta.url));
const base = await Deno.readTextFile(new URL("../ui/dashboard.css", import.meta.url));
const pageCss = await Deno.readTextFile(new URL("../ui/tools-page.css", import.meta.url));
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
Deno.test("tools page is one list: search, filter chips, rows, demoted disclosures", () => {
  const start = html.indexOf('<section class="view" id="v-tools"');
  const vtools = html.slice(start, html.indexOf('id="v-traces"', start));
  for (const id of ["tp-q", "tp-chips", "tp-list", "tp-sum", "tp-reload", "tp-forge", "tp-rag", "tp-evo"]) {
    assert(vtools.includes(`id="${id}"`), `tools page missing #${id}`);
  }
  // Cut surfaces must not creep back.
  for (const gone of ["data-ttab", "data-tpage=\"dashboard\"", "ai-code-editor", "tool-workbench", "tflavor", "twire", "tkpis", "tdash", "tool-cats", "btn-mode-form"]) {
    assert(!vtools.includes(gone), `cut surface still present: ${gone}`);
  }
  // Kept capabilities stay reachable inside collapsed disclosures.
  for (const id of ["fg-go", "rag-backfill", "tpage-evolution"]) {
    assert(vtools.includes(`id="${id}"`), `kept capability missing #${id}`);
  }
  assert(!/<details[^>]*\bopen\b/.test(vtools.split("tp-more")[1] ?? ""), "disclosures start collapsed");
});
Deno.test("tools page rows and controls are 44px Brutalist targets", () => {
  assert(/#v-tools \.tp-head \{[^}]*min-height: 52px/.test(pageCss), "row head is a thumb target");
  assert(/#v-tools #tp-chips button \{[^}]*min-height: 44px/.test(pageCss), "filter chips are 44px");
  assert(/#v-tools \.tp-btn \{[^}]*min-height: 44px/.test(pageCss), "detail actions are 44px");
  assert(/#v-tools \.tp-state\.off \{ color: var\(--bad\)/.test(pageCss), "off state is semantic color only");
  assert(html.includes('<link rel="stylesheet" href="/ui/tools-page.css">'), "tools-page.css is loaded");
});
Deno.test("page navigation stays outside scrolling content", () => {
  assert(/body\s*\{[^}]*height:100dvh/.test(css) || /height:100vh;\s*height:100dvh/.test(css), "dynamic viewport fallback");
  assert(/\.view\s*\{[^}]*overflow: auto/.test(base), "page content has its own scroll container");
  assert(/main\s*\{[^}]*min-height: 0/.test(base), "page container can shrink below content");
  assert(html.indexOf("<header") < html.indexOf("<main"), "global header outside main scroller");
});
