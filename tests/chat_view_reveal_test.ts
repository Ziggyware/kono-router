// Chat view reveal policy (user 2026-12-20): all output is displayed as it
// is available, no data is hidden as it is received, and scrolling always
// reaches every character. Automatic windowing happens only over sections
// the reader has not manually expanded: a folded section shows a tall
// scroll window + a fade + a small bottom edge that expands it fully — an
// edge expansion is never hidden by the next section.
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const read = (p: string) => Deno.readTextFile(new URL(`../${p}`, import.meta.url));

Deno.test("no collapsible section is hidden outright — scroll window + fade + edge", async () => {
  const css = await read("ui/dashboard.css");
  assert(css.includes("max-height: min(44vh, 30em) !important"), "a folded section is a generous scroll window, not a 4-line cut");
  assert(css.includes("overflow-y: auto !important"), "the window scrolls — all text reachable");
  assert(css.includes("mask-image: linear-gradient(180deg, #000 calc(100% - 1.2em), transparent)"), "fade along the bottom of the window");
  assert(css.includes(".sec-edge"), "small bottom edge handle styled");
  assert(css.includes('.sec-edge:hover::before'), "edge visibly affordant");
  // The old text-view states that hid or re-cut content are gone from the
  // themes: no display:none on a collapsed .md anywhere.
  for (const f of ["ui/cli.css", "ui/chat-brutalist.css", "ui/chat-linear.css"]) {
    const t = await read(f);
    assert(!/data-text-view[^}]*\.md[^}]*display:\s*none/.test(t), `${f} never hides .md by text-view state`);
    assert(!t.includes('data-text-view="five"'), `${f} no 5-line recut mode`);
    assert(!t.includes('data-text-view="collapsed"'), `${f} no collapsed-to-nothing mode`);
    assert(!/data-text-view[^}]*\.md[^}]*height:\s*\d/.test(t), `${f} no fixed-height text window`);
  }
});

Deno.test("streamed output is shown as it arrives; the live clamp follows the tail", async () => {
  const render = await read("ui/chat-render.js");
  assert(render.includes('mdEl.dataset.clamp = mode === "expanded" ? "off" : "on"'), "text view clamps instead of hiding");
  assert(render.includes('live ? "live" : "clamped"'), "live text has its own live-clamped mode");
  assert(render.includes("mdEl.scrollTop = live ? mdEl.scrollHeight : 0"), "live clamp shows the newest text; finished clamp shows the head");
  assert(!render.includes("raw.slice(0, 4000)"), "tool results are never display-truncated on arrival");
  // The DOM scrubber that hid short "building…" output as it streamed is gone.
  const meta = await read("ui/cli-meta.js");
  assert(!meta.includes("/building/i"), "no scrubber hides streamed output");
});

Deno.test("automatic clamping never touches a manually expanded section", async () => {
  const render = await read("ui/chat-render.js");
  assert(render.includes("if (!k.rsTouched) rsSet(rs, k, false)"), "reasoning auto-clamps only when untouched");
  assert(render.includes("k.textView = k.textView === \"expanded\" ? \"collapsed\" : \"expanded\""), "text expansion is reader-owned");
  assert(render.includes("(m._m ??= {}).msgExpanded"), "user-message expansion persists on the message");
  assert(render.includes("(mm._m ??= {}).resultExpanded"), "tool-result expansion persists on the message");
  assert(render.includes("(mm._m ??= {}).rsTouched = true"), "the reasoning edge marks the expansion owned");
  const live = await read("ui/chat-render-timeline-live.js");
  assert(live.includes("if (node.btn._tlUser) return"), "timeline auto-fold skips reader-owned rows");
  assert(live.includes("node.body.dataset.clamp = want ? \"off\" : \"on\""), "timeline folding clamps, never hides");
  assert(live.includes("tlSetOpen(m, `panel:${kind}:${rowKey.slice(5)}`"), "panel folds persist what the reader opened");
});

Deno.test("the bottom edge expands its section and routes through the same ownership", async () => {
  const render = await read("ui/chat-render.js");
  assert(render.includes('e.target.closest?.(".sec-edge")'), "edge clicks handled");
  assert(render.includes(".sr-summary, .sec-edge\""), "edge handles keyboard activation");
  const live = await read("ui/chat-render-timeline-live.js");
  assert(live.includes('target.closest(".sec-edge")'), "timeline edge clicks expand through the row/panel toggles");
  const timeline = await read("ui/chat-render-timeline.js");
  assert(timeline.includes('class="sec-edge"'), "timeline sections carry the edge");
  // One control per fold (user Dec 21): panels fold through their label
  // toggle and calls through their header — no per-section edge doubles.
  const edgeCount = (timeline.match(/class="sec-edge"/g) ?? []).length;
  assert(edgeCount >= 1 && edgeCount <= 3, `entry/group folds keep the edge; panel doubles gone (${edgeCount})`);
});
