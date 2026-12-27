// Brace fold controls in the workspace editor (user 2026-12-19): the
// expand/collapse region for { } blocks must sit in its own column (not on
// the line numbers), be sized to the line box, and display as a clear
// control — with the region math itself staying exact.
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message} expected ${e}, got ${a}`);
}
const read = (p: string) => Deno.readTextFile(new URL(`../${p}`, import.meta.url));

async function loadFold() {
  const src = await read("ui/editor-fold.js");
  const g: Record<string, unknown> = {};
  new Function("globalThis", src)(g);
  return g.EditorFold as {
    regions: (t: string) => Array<{ start: number; end: number }>;
    view: (t: string, folds: Map<number, number>) => { view: string; hidden: Array<{ start: number; end: number }> };
    expand: (v: string, hidden: Array<{ start: number; end: number }>) => { text: string; intact: boolean };
  };
}

Deno.test("fold regions: brace blocks map to line spans and reconstruct exactly", async () => {
  const F = await loadFold();
  const src = ["function f() {", "  if (x) {", "    go();", "  }", "}", "const t = 1;"].join("\n");
  const regions = F.regions(src);
  eq(regions.map((r) => [r.start, r.end]), [[1, 5], [2, 4]], "outer and inner brace regions");
  const folds = new Map<number, number>([[1, 5]]);
  const { view, hidden } = F.view(src, folds);
  eq(hidden.length, 1, "one hidden block");
  assert(view.includes("⋯ 4 folded lines ⋯"), "placeholder line for the fold");
  const back = F.expand(view, hidden);
  assert(back.intact, "placeholder round-trips");
  eq(back.text, src, "full text reconstructed");
});

Deno.test("fold controls: own column left of the line numbers, sized to the line", async () => {
  const css = await read("ui/dashboard.css");
  assert(css.includes("--wi-fold-width: 18px"), "a dedicated fold column exists");
  assert(css.includes("width: calc(var(--wi-gutter-width) + var(--wi-fold-width))"), "the gutter background spans numbers + fold");
  assert(css.includes(".wi-hl-wrap .wi-ed { margin-left: calc(var(--wi-gutter-width) + var(--wi-fold-width))"), "text starts after the fold column");
  assert(css.includes(".wi-fold-gutter{position:absolute;left:0;top:0;bottom:0;width:var(--wi-fold-width,18px)"), "fold gutter is the leftmost column");
  assert(css.includes(".wi-fold-btn[aria-expanded=\"false\"]"), "folded state is visibly distinct");
  const js = await read("ui/editor-fold.js");
  assert(js.includes('b.setAttribute("aria-expanded", folded ? "false" : "true")'), "buttons carry their state");
  assert(js.includes('setProperty("height", `${lh}px`, "important")'), "button height follows the editor line box");
  assert(js.includes('setProperty("min-height", "0px", "important")'), "CLI button minimums cannot re-inflate the line box");
  assert(js.includes("row.offsetTop"), "buttons anchor to the mirrored line rows (wrap-aware placement)");
  assert(js.includes("queueMicrotask(paintGutter)"), "buttons re-anchor after the mirror rebuilds");
  assert(js.includes("parseFloat(cs.paddingTop)"), "top offset uses the real text padding, not a fudge constant");
});
