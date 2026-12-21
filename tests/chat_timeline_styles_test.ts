// Chat-transcript timeline styles (Packet S).
// Source-string acceptance tests on ui/dashboard.css: every class Packet R
// emits must have a rule, the rules must use only repo CSS variables
// (no hex literals), the rail / chevron / focus / truncation / narrow-screen
// behaviour must be present, and the four themes must keep readable
// contrast for the muted badge, the rail, and the red/green diff text.
// The diff gutter is a grid column outside <pre><code>, so .hl-diff-line
// must stay display:inline (exact text preservation).
import { assert, assertEquals } from "jsr:@std/assert@1";

const CSS_PATH = new URL("../ui/dashboard.css", import.meta.url);

// Every class Packet R emits for the timeline.
const TL_CLASSES = [
  "tl-card", "tl-stack", "tl-entry", "tl-row-btn", "tl-chev", "tl-ico",
  "tl-lbl", "tl-dur", "tl-body", "tl-thought-line",
  "tl-call", "tl-call-btn", "tl-call-dur", "tl-ok", "tl-bad", "tl-panel",
  "tl-panel-bar", "tl-panel-title", "tl-panel-copy", "tl-diff",
  "tl-diff-bar", "tl-diff-grid", "tl-gutter", "tl-hunk",
  // Streaming addendum: rows Packet R marks in-progress.
  "tl-running", "tl-partial",
  // Packet A (tasks + questions): task list rows and question cards.
  "tl-task-list", "tl-task", "tl-task-status", "tl-task-done", "tl-task-blocked",
  "tl-task-evidence", "tl-task-interrupted",
  "tl-q-card", "tl-q-text", "tl-q-opts", "tl-q-opt", "tl-q-answer", "tl-q-status", "tl-q-stale",
];

async function css(): Promise<string> {
  return await Deno.readTextFile(CSS_PATH);
}

// The timeline section is delimited so "no hex literals" can be scoped to
// the rules this packet owns instead of the whole 1700-line sheet.
function tlSection(source: string): string {
  const start = source.indexOf("/* Chat-transcript timeline");
  const end = source.indexOf("/* End chat-transcript timeline");
  assert(start >= 0 && end > start, "timeline section markers missing");
  return source.slice(start, end);
}

Deno.test("timeline: every class Packet R emits has a CSS rule", async () => {
  const source = await css();
  const section = tlSection(source);
  for (const cls of TL_CLASSES) {
    const re = new RegExp(`\\.${cls}(?![\\w-])`);
    assert(re.test(section), `.${cls} has no rule in the timeline section`);
  }
});

Deno.test("timeline: rules use only repo CSS variables, no literal colors", async () => {
  const section = tlSection(await css());
  // Hex colors, rgb()/rgba() literals and named colors are banned here;
  // color-mix() is allowed only when every stop is a var(--*).
  const hex = section.match(/#[0-9a-fA-F]{3,8}\b/g);
  assertEquals(hex, null, `hex literals in timeline rules: ${hex}`);
  const rgb = section.match(/\brgba?\([^)]*\)/g)?.filter((m) => !/var\(--/.test(m));
  assertEquals(rgb ?? null, null, `literal rgb()/rgba() in timeline rules: ${rgb}`);
  for (const m of section.match(/color-mix\([^;]*\)/g) ?? []) {
    assert(!/#[0-9a-fA-F]/.test(m), `hex inside color-mix: ${m}`);
  }
  // Every var() referenced must be one of the repo's declared variables.
  const declared = new Set(
    [...(await css()).matchAll(/--[\w-]+(?=\s*:)/g)].map((m) => m[0]),
  );
  for (const v of tlSection(await css()).matchAll(/var\((--[\w-]+)/g)) {
    assert(declared.has(v[1]), `timeline uses undeclared variable ${v[1]}`);
  }
});

Deno.test("timeline: expanded body sits behind a 2px vertical rail", async () => {
  const section = tlSection(await css());
  assert(
    /\.tl-body\s*\{[^}]*border-left:\s*2px solid var\(--line-2\)/.test(section),
    ".tl-body must have border-left: 2px solid var(--line-2)",
  );
  assert(/\.tl-body\s*\{[^}]*padding-left:/.test(section), ".tl-body must be indented");
});

Deno.test("timeline: chevron rotates 90deg when open", async () => {
  const section = tlSection(await css());
  assert(
    /\.tl-chev\s*\{[^}]*transition:[^}]*transform/.test(section),
    ".tl-chev needs a transform transition",
  );
  // data-state and aria-expanded live on the BUTTON, never on .tl-entry,
  // so the rotation rule must key off the button's aria-expanded — for
  // BOTH button kinds (row and call).
  assert(
    /\.tl-row-btn\[aria-expanded="true"\][^{]*\.tl-chev[^{]*\{[^}]*transform:\s*rotate\(90deg\)/.test(section),
    "row-button chevron must rotate(90deg) under button[aria-expanded=\"true\"]",
  );
  assert(
    /\.tl-call-btn\[aria-expanded="true"\][^{]*\.tl-chev[^{]*\{[^}]*transform:\s*rotate\(90deg\)/.test(section),
    "call-button chevron must rotate(90deg) under button[aria-expanded=\"true\"]",
  );
  assert(
    !/\.tl-entry\[data-state/.test(section),
    "dead selector: .tl-entry never carries data-state",
  );
});

Deno.test("timeline: closed bodies hide via the hidden attribute, not a dead selector", async () => {
  const section = tlSection(await css());
  // data-state lives on the button; the body hides via its own `hidden`
  // attribute (set in chat-render.js), so no [data-state] rule may target
  // .tl-entry — and the fixture below must carry `hidden` on closed bodies.
  assert(
    !/\.tl-entry\[data-state/.test(section),
    ".tl-entry[data-state] selector is dead — data-state lives on the button",
  );
});

Deno.test("timeline: global :focus-visible outline is not overridden on timeline buttons", async () => {
  const source = await css();
  assert(
    /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--acc\)/.test(source),
    "global :focus-visible rule (2px var(--acc) outline) must exist",
  );
  const section = tlSection(source);
  const outlineNone = [...section.matchAll(/([^{}]+)\{[^}]*outline:\s*none[^}]*\}/g)];
  assertEquals(
    outlineNone.map((m) => m[1].trim()),
    [],
    `timeline rules must not impose outline:none: ${outlineNone.map((m) => m[1].trim())}`,
  );
});

Deno.test("timeline: durations use tabular numbers and sit right-aligned", async () => {
  const section = tlSection(await css());
  for (const cls of ["tl-dur", "tl-call-dur"]) {
    assert(
      new RegExp(`\\.${cls}\\s*\\{[^}]*font-variant-numeric:\\s*tabular-nums`).test(section),
      `.${cls} must use tabular-nums`,
    );
    assert(
      new RegExp(`\\.${cls}\\s*\\{[^}]*margin-left:\\s*auto`).test(section) ||
        new RegExp(`\\.${cls}\\s*\\{[^}]*text-align:\\s*right`).test(section),
      `.${cls} must be right-aligned`,
    );
  }
});

Deno.test("timeline: long tool names and paths wrap, never widen the chat", async () => {
  const section = tlSection(await css());
  const compact = await Deno.readTextFile(new URL("../ui/chat-compact.css", import.meta.url));
  assert(
    /#thread :is\([^)]*\.tl-tools[^)]*\) \{[^}]*white-space:normal;[^}]*overflow-wrap:anywhere/.test(compact),
    ".tl-tools must split across lines (white-space:normal + overflow-wrap:anywhere)",
  );
  assert(
    /#thread :is\(\.tl-row-btn,\.tl-call-btn,\.tl-panel-btn,\.tl-hunk,\.tv-title,\.tv-tab,\.btn-expand-msg,\.sr-summary\) \{[^}]*max-width:100%; min-width:0;[^}]*white-space:normal; overflow-wrap:anywhere/.test(compact),
    "expand/collapse areas are capped at container width and wrap",
  );
  // Flex children that carry text must be allowed to shrink.
  assert(
    /\.tl-lbl[^{]*\{[^}]*min-width:\s*0/.test(section) ||
      /\.tl-row-btn[^{]*\.tl-lbl[^{]*\{[^}]*min-width:\s*0/.test(section),
    ".tl-lbl needs min-width: 0 so it can shrink inside the row",
  );
  assert(
    /\.tl-tools[^{]*\{[^}]*min-width:\s*0/.test(section),
    ".tl-tools needs min-width: 0 so it can shrink inside the row",
  );
});

Deno.test("timeline: panels scroll internally and wrap long lines", async () => {
  const section = tlSection(await css());
  assert(
    /\.tl-panel\s+pre\s*\{[^}]*max-height:[^}]*overflow:\s*auto/s.test(section) ||
      /\.tl-panel\s+pre[^{]*\{[^}]*max-height:/.test(section),
    ".tl-panel pre needs max-height + internal scroll",
  );
  assert(
    /\.tl-panel\s+pre\s*\{[^}]*white-space:\s*pre-wrap[^}]*word-break:/s.test(section),
    ".tl-panel pre needs pre-wrap + word-break",
  );
  assert(
    /\.tl-diff-grid\s*\{[^}]*display:\s*grid/.test(section),
    ".tl-diff-grid must be a grid",
  );
  assert(
    /\.tl-diff-grid\s*\{[^}]*grid-template-columns:[^}]*\d/.test(section),
    ".tl-diff-grid must declare a gutter column",
  );
  // The gutter lives outside <pre><code>: the legacy inline diff spans
  // must keep their display so copied patch text stays exact.
  assert(
    /\.hl-diff-line\s*\{\s*display:\s*inline;/.test(await css()),
    ".hl-diff-line must stay display:inline (text preservation)",
  );
});

Deno.test("timeline: 360px narrow screens do not overflow horizontally", async () => {
  const section = tlSection(await css());
  assert(
    /@media\s*\(\s*max-width:\s*(?:360|400|480|600)px\s*\)/.test(section),
    "a narrow-screen media query for the timeline must exist",
  );
  assert(
    /\.tl-card\s*\{[^}]*min-width:\s*0/.test(section),
    ".tl-card needs min-width: 0",
  );
  assert(
    /\.tl-row-btn\s*\{[^}]*min-width:\s*0/.test(section),
    ".tl-row-btn needs min-width: 0",
  );
});

Deno.test("timeline: running rows read as LIVE, distinct from completed rows", async () => {
  const section = tlSection(await css());
  // Accent-tinted background plus an accent edge marker on the running row.
  // The live treatment targets the BUTTONS (that is where chat-render.js
  // puts tl-running), so both button kinds need the rule.
  assert(
    /\.tl-row-btn\.tl-running[^{]*\{[^}]*background:\s*var\(--acc-soft\)/.test(section),
    "running row button must sit on var(--acc-soft)",
  );
  assert(
    /\.tl-call-btn\.tl-running[^{]*\{[^}]*background:\s*var\(--acc-soft\)/.test(section),
    "running call button must sit on var(--acc-soft)",
  );
  assert(
    /\.tl-row-btn\.tl-running[^{]*\{[^}]*box-shadow:\s*inset 2px 0 0 var\(--acc\)/.test(section),
    "running row must carry an accent edge marker",
  );
  assert(
    /\.tl-call-btn\.tl-running[^{]*\{[^}]*box-shadow:\s*inset 2px 0 0 var\(--acc\)/.test(section),
    "running call button must carry an accent edge marker",
  );
  // Pulsing live dot in the accent color (reuses the repo's blink keyframes).
  assert(
    /\.tl-running::before[^{]*\{[^}]*background:\s*var\(--acc\)[^}]*animation:/.test(section),
    "running row needs a pulsing live dot in var(--acc)",
  );
  assert(/@keyframes blink/.test(await css()), "blink keyframes must exist for the live dot");
  // The ticking elapsed clock reads live in the accent color.
  assert(
    /\.tl-running\s+\.tl-dur[^{]*\{[^}]*color:\s*var\(--acc\)/.test(section),
    "running row duration must be var(--acc)",
  );
  assert(
    /\.tl-running\s+\.tl-call-dur[^{]*\{[^}]*color:\s*var\(--acc\)/.test(section),
    "running call duration must be var(--acc)",
  );
  // Partial arguments: dim, with a visible "still coming" marker.
  assert(
    /\.tl-partial\s*\{[^}]*color:\s*var\(--dim\)/.test(section),
    ".tl-partial must be dim",
  );
  assert(
    /\.tl-partial::after\s*\{[^}]*content:\s*"[^"]+"/.test(section),
    ".tl-partial needs an ::after in-progress marker",
  );
});

// Static fixture mirroring the markup Packet R actually emits
// (chat-render.js tlEntryHtml / tlCallHtml / tlPanelHtml): data-state and
// tl-running live on the BUTTONS, never on .tl-entry; closed bodies carry
// the `hidden` attribute; streaming arguments sit in a <pre class="tl-partial">.
const TIMELINE_FIXTURE = [
  `<div class="tl-card"><div class="tl-stack">`,
  `<div class="tl-entry">`,
  `<div role="button" tabindex="0" class="tl-row-btn tl-running" data-state="open" aria-expanded="true"><span class="tl-chev" aria-hidden="true">▸</span><span class="tl-ico">⚙</span><span class="tl-lbl">fs_read · fs_write</span><span class="tl-dur">4s</span></div>`,
  `<div class="tl-body">`,
  `<div class="tl-thought-line" data-tl-prose>drafting the next call</div>`,
  `<div class="tl-call tl-running"><div role="button" tabindex="0" class="tl-call-btn tl-running" data-state="open" aria-expanded="true"><span class="tl-chev" aria-hidden="true">▸</span><span class="tl-ok">✓</span><span class="tl-lbl">read_file</span><span class="tl-call-dur"></span></div><div class="tl-body"><div class="tl-panel"><div class="tl-panel-bar"><span class="tl-panel-title">COMMAND · streaming</span><button class="tl-panel-copy">Copy</button></div><pre class="tl-partial">{"path":</pre></div></div></div>`,
  `<div class="tl-call"><div role="button" tabindex="0" class="tl-call-btn" data-state="closed" aria-expanded="false"><span class="tl-chev" aria-hidden="true">▸</span><span class="tl-bad">✕</span><span class="tl-lbl">write_file</span><span class="tl-call-dur">1s</span></div><div class="tl-body" hidden></div></div>`,
  `<div class="tl-panel"><div class="tl-panel-bar"><span class="tl-panel-title">COMMAND</span><button class="tl-panel-copy">Copy</button></div><pre>deno test -A</pre></div>`,
  `<div class="tl-diff"><div class="tl-diff-bar"><span>ui/x.ts</span><span>+12 −3</span><button class="tl-panel-copy">Copy</button></div><div class="tl-diff-grid"><div class="tl-gutter">1\n2</div><pre><code>+new line\n-old line</code></pre></div><div role="button" tabindex="0" class="tl-hunk">… 5 more lines</div></div>`,
  `</div></div>`,
  // Packet A: task list (running / done / blocked rows) + question cards
  // (answered with quick options, stale) inside their own entry.
  `<div class="tl-entry">`,
  `<div role="button" tabindex="0" class="tl-row-btn" data-state="open" aria-expanded="true"><span class="tl-chev" aria-hidden="true">▸</span><span class="tl-ico">✓</span><span class="tl-lbl">Tasks</span><span class="tl-tools">1 active · 1 blocked · 1 done</span></div>`,
  `<div class="tl-body">`,
  `<div class="tl-task-list">`,
  `<div class="tl-task tl-running"><span class="tl-task-status">active</span><span class="tl-lbl">Wire the task board</span></div>`,
  `<div class="tl-task tl-task-done"><span class="tl-task-status">done</span><span class="tl-lbl">Draft the schema</span></div>`,
  `<div class="tl-task tl-task-blocked"><span class="tl-task-status">blocked</span><span class="tl-lbl">Wait for review</span><span class="tl-task-evidence">dependency incomplete: parser</span></div>`,
  `<div class="tl-task tl-task-interrupted"><span class="tl-task-status">interrupted</span><span class="tl-lbl">Write the parser</span></div>`,
  `</div>`,
  `<div class="tl-q-card"><p class="tl-q-text">Which backend should the tasks read from?</p><div class="tl-q-opts"><span class="tl-q-opt">task board</span><span class="tl-q-opt">durable workflow</span></div><p class="tl-q-answer">task board</p><div class="tl-q-status dim">Answered</div></div>`,
  `<div class="tl-q-card tl-q-stale"><p class="tl-q-text">Old question, superseded</p><div class="tl-q-status dim">No longer answerable here — reply in chat</div></div>`,
  `</div></div>`,
  `</div></div>`,
].join("");

Deno.test("timeline: static fixture uses only styled classes and state attributes", async () => {
  const source = await css();
  const fixture = TIMELINE_FIXTURE;
  const used = new Set([...fixture.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)));
  for (const cls of used) {
    assert(
      new RegExp(`\\.${cls}(?![\\w-])`).test(source),
      `fixture class .${cls} has no CSS rule`,
    );
  }
  for (const cls of TL_CLASSES) assert(used.has(cls), `fixture must exercise .${cls}`);
  // State lives on the buttons, never on .tl-entry — the fixture must say so.
  assert(!fixture.includes('<div class="tl-entry" data-state'), "data-state must live on the button, never on .tl-entry");
  assert(
    /<div role="button"[^>]*data-state="open"/.test(fixture) && /<div role="button"[^>]*data-state="closed"/.test(fixture),
    "fixture buttons need both data-state values",
  );
  assert(fixture.includes('aria-expanded="true"') && fixture.includes('aria-expanded="false"'), "fixture needs both aria-expanded values");
  assert(fixture.includes('aria-hidden="true"'), "chevron must be aria-hidden decoration");
  // Closed bodies hide via the `hidden` attribute on .tl-body itself.
  assert(fixture.includes('<div class="tl-body" hidden>'), "closed bodies must carry the hidden attribute");
  // tl-running lives on the buttons (row + call), matching the CSS rules.
  assert(fixture.includes('<div role="button" tabindex="0" class="tl-row-btn tl-running"'), "fixture needs a running row button");
  assert(fixture.includes('<div role="button" tabindex="0" class="tl-call-btn tl-running"'), "fixture needs a running call button");
});

Deno.test("timeline: live-treatment selectors match the buttons Packet R emits", async () => {
  const section = tlSection(await css());
  // Every fixture button carrying tl-running must be matched by a
  // `button.<kind>.tl-running` rule — selector and element must agree,
  // or the live treatment is dead (the original bug).
  const runningButtons = [...TIMELINE_FIXTURE.matchAll(/<div role="button" tabindex="0" class="([^"]*tl-running[^"]*)"/g)]
    .map((m) => m[1].split(/\s+/));
  assert(runningButtons.length >= 2, "fixture needs a running row button and a running call button");
  for (const classes of runningButtons) {
    const btn = classes.find((c) => c.endsWith("-btn"));
    assert(btn, `running button needs a *-btn class: ${classes.join(" ")}`);
    assert(
      new RegExp(`button\\.${btn}\\.tl-running[^{]*\\{`).test(section),
      `no live-treatment rule matches .${btn}.tl-running`,
    );
  }
  // Streaming arguments: the <pre> carries .tl-partial and the rule exists.
  assert(TIMELINE_FIXTURE.includes('<pre class="tl-partial">'), 'fixture needs a streaming <pre class="tl-partial">');
  assert(/\.tl-partial\s*\{[^}]*color:\s*var\(--dim\)/.test(section), ".tl-partial rule missing");
  // Call-button chevrons rotate too — the rule must name the call button.
  assert(
    /\.tl-call-btn\[aria-expanded="true"\][^{]*\.tl-chev/.test(section),
    "no chevron-rotation rule matches the call button",
  );
});

// ---- theme contrast: muted badge, rail, red/green diff text in all 4 themes ----
// Parses the :root block plus each theme override, resolves the variables the
// timeline uses, and checks WCAG contrast against the surface it sits on.
function parseVars(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

function resolveColor(value: string, bg: string): string {
  const m = value.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (!m) return value;
  const a = m[4] === undefined ? 1 : parseFloat(m[4]);
  const [br, bgG, bb] = [1, 3, 5].map((i) => parseInt(bg.slice(i, i + 2), 16));
  const mix = (fg: number, b: number) => Math.round(fg * a + b * (1 - a));
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  return `#${hex(mix(+m[1], br))}${hex(mix(+m[2], bgG))}${hex(mix(+m[3], bb))}`;
}

Deno.test("timeline: theme contrast for badge, rail and diff text in all four themes", async () => {
  const source = await css();
  const rootMatch = source.match(/:root\s*\{([^}]*)\}/);
  assert(rootMatch, ":root block missing");
  const root = parseVars(rootMatch[1]);
  const themes: Record<string, Record<string, string>> = { dark: { ...root } };
  for (const [name, re] of [
    ["light", /:root\[data-theme="light"\]\s*\{([^}]*)\}/],
    ["ocean", /\[data-theme="ocean"\]\s*\{([^}]*)\}/],
    ["violet", /\[data-theme="violet"\]\s*\{([^}]*)\}/],
  ] as const) {
    const m = source.match(re);
    assert(m, `${name} theme override missing`);
    themes[name] = { ...root, ...parseVars(m[1]) };
  }
  for (const [name, v] of Object.entries(themes)) {
    // Muted badge text (--mid, used for the badge) on the card surface.
    const badge = contrast(v["mid"], v["bg-2"]);
    assert(badge >= 4.5, `${name}: badge --mid on --bg-2 contrast ${badge.toFixed(2)} < 4.5`);
    // Rail is decorative, but must still be visible against the card.
    const rail = contrast(resolveColor(v["line-2"], v["bg-2"]), v["bg-2"]);
    assert(rail >= 1.5, `${name}: rail contrast ${rail.toFixed(2)} < 1.5`);
    // Diff add/del text on the diff panel surface.
    assert(contrast(v["ok"], v["bg-3"]) >= 3, `${name}: --ok on --bg-3 < 3:1`);
    assert(contrast(v["bad"], v["bg-3"]) >= 3, `${name}: --bad on --bg-3 < 3:1`);
    // Accent (live dot / running clock) on the card surface.
    assert(contrast(v["acc"], v["bg-2"]) >= 3, `${name}: --acc on --bg-2 < 3:1`);
    // Row label / duration text on the card.
    assert(contrast(v["fg"], v["bg-2"]) >= 4.5, `${name}: --fg on --bg-2 < 4.5:1`);
    assert(contrast(v["dim"], v["bg-2"]) >= 3, `${name}: --dim on --bg-2 < 3:1`);
  }
});

Deno.test("timeline: the diff gutter never scrolls — the grid owns the only scrollbar", async () => {
  const section = tlSection(await css());
  const grid = /\.tl-diff-grid\s*\{[^}]*\}/.exec(section);
  assert(grid, ".tl-diff-grid rule missing");
  assert(/max-height:\s*\d+px/.test(grid[0]), "the diff grid caps its own height");
  assert(/overflow-y:\s*auto/.test(grid[0]), "the diff grid is the scroll container");
  assert(/overflow-x:\s*hidden/.test(grid[0]), "the diff grid never shows a horizontal bar");
  const gutter = /\.tl-gutter\s*\{[^}]*\}/.exec(section);
  assert(gutter, ".tl-gutter rule missing");
  assert(/overflow:\s*hidden/.test(gutter[0]), ".tl-gutter must never scroll or show a scrollbar");
  assert(!/max-height/.test(gutter[0]), ".tl-gutter must not clamp its own height");
  const codePre = /\.tl-diff-grid pre:not\(\.tl-gutter\)\s*\{[^}]*\}/.exec(section);
  assert(codePre, ".tl-diff-grid pre:not(.tl-gutter) rule missing");
  assert(!/overflow(-[xy])?:\s*(auto|scroll|hidden)/.test(codePre[0]), "the code <pre> must not scroll on its own");
  assert(!/max-height/.test(codePre[0]), "the code <pre> must not clamp on its own");
});
