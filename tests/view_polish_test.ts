/** View polish layer: layout/alignment/chevrons/chat-time regressions. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

Deno.test("polish.css loaded last, then only the refresh layer", async () => {
  const html = await read("index.html");
  const links = [...html.matchAll(/href="\/ui\/([\w-]+)\.css"/g)].map((m) => m[1]);
  assert(links[links.length - 1] === "refresh", `refresh last, got ${links.join(",")}`);
  assert(links[links.length - 2] === "polish", `polish directly before refresh, got ${links.join(",")}`);
});

Deno.test("every select/combobox gets a chevron", async () => {
  const css = await read("ui/polish.css");
  assert(/select:not\(\.wsp-ed \*\)[^}]*appearance:none/.test(css), "select appearance reset");
  assert(css.includes("background-position:right 4px center"), "chevron positioned right");
  assert(css.includes("input[list]"), "datalist combobox chevron");
  assert(css.includes("#cmodel-toggle"), "model combobox chevron");
});

Deno.test("composer pinned bottom, single surface; dock calm; settings tree", async () => {
  const css = await read("ui/polish.css");
  assert(css.includes("#thread:empty"), "empty thread still fills column");
  assert(/\.composer \.wrapc \{[^}]*border:1px solid/.test(css), "one composer surface");
  assert(css.includes("#cinput") && css.includes("border:0 !important"), "no nested input box");
  assert(/#wsp-dock \{[^}]*background:var\(--ui-surface\)/.test(css), "dock not accent slab");
  assert(/\.settings-nav \{[^}]*flex-direction:column/.test(css), "settings category tree");
});

Deno.test("filter files field fills to icon buttons, no dead space right", async () => {
  const css = await read("ui/polish.css");
  assert(
    /\.wsp-files-bar \.wsp-fsearch \{[^}]*flex:1 1 auto; min-width:0;[^}]*border:1px solid/.test(css),
    "filter field is a bordered box that flex-fills",
  );
  assert(
    /\.wsp-files-bar \.wsp-fsearch input \{[^}]*width:100%; min-width:0;/.test(css),
    "filter input fills its box",
  );
  assert(
    /\.wsp-files-bar \{[^}]*padding:4px; gap:4px;/.test(css),
    "standardized bar padding/gap",
  );
});

Deno.test("chat time right-aligned; editor subtree untouched", async () => {
  const css = await read("ui/polish.css");
  assert(/#thread \.msg :is\(time,\.meta/.test(css), "time selector present");
  assert(css.includes("text-align:right"), "time right-aligned");
  assert(!/\.wsp-ed(?![\w-])\s*[{,]/.test(css.replace(/:not\(\.wsp-ed \*\)/g, "")), "no editor rules");
});

Deno.test("type hierarchy: main category larger than sub text", async () => {
  const html = await read("index.html");
  assert(html.indexOf("type-hierarchy.css") < html.indexOf("polish.css"), "hierarchy before polish");
  const css = await read("ui/type-hierarchy.css");
  const px = (name: string) => Number(css.match(new RegExp(`--fs-${name}:\\s*([\\d.]+)px`))?.[1]);
  assert(px("title") > px("cat"), "title > category");
  assert(px("cat") > px("sub"), "category > sub");
  assert(px("body") > px("sub") && px("sub") > px("caption"), "body > sub > caption");
  assert(/\.settings-cat \{[^}]*font-size:\s*var\(--fs-cat\)/.test(css), "settings category uses cat size");
  assert(/\.settings-nav button \{[^}]*font-size:\s*var\(--fs-sub\)/.test(css), "settings items use sub size");
  assert(/\.kit-sec-h b \{[^}]*font-size:\s*var\(--fs-cat\)/.test(css), "builder section head uses cat size");
  assert(/\.setgroup-h b \{[^}]*font-size:\s*var\(--fs-title\)/.test(css), "group title largest");
  assert(css.includes("--tx-1") && css.includes("--tx-3"), "color ladder present");
  assert(!/\.wsp-ed(?![\w-])\s*[{,]/.test(css), "editor subtree untouched");
});

Deno.test("options panel: nav column beside content, no sticky overlay/clipping", async () => {
  const css = await read("ui/polish.css");
  assert(/\.side \.sheet-b \{[^}]*grid-template-columns:196px minmax\(0, 1fr\)/.test(css), "two-column options layout");
  assert(/\.side \.settings-nav \{[^}]*overflow-y:auto/.test(css), "nav scrolls in its own column");
  assert(/\.side \.sheet-b > :not\(\.settings-nav\) \{[^}]*grid-column:2; min-width:0/.test(css), "content column cannot clip");
  assert(/@media \(max-width:700px\)[\s\S]*\.settings-nav \{\s*position:static/.test(css), "narrow: nav in flow, not overlay");
  assert(/@media \(max-width:700px\)[\s\S]*\.settings-nav \{[^}]*flex-direction:row; flex-wrap:nowrap !important;[^}]*overflow-x:auto/.test(css), "narrow: nav is a compact strip, not a tall panel over settings");
  assert(/@media \(max-width:700px\)[\s\S]*\.sheet-b \{\s*display:flex !important; flex-direction:column/.test(css), "narrow: flex column, grid track cannot collapse under nav");
  assert(/@media \(max-width:700px\)[\s\S]*\.settings-cat \{ display:none; \}/.test(css), "narrow: category headers hidden in strip");
  assert(!/\.settings-nav \{[^}]*top:-16px/.test(css), "no negative-top sticky overlay in polish layer");
});

Deno.test("chat code blocks use editor theme; newest events always at bottom", async () => {
  const polish = await Deno.readTextFile("ui/polish.css");
  assert(polish.includes("#thread .msg pre {"), "chat code surface rule");
  assert(polish.includes("background:var(--editor-bg"), "chat code bg from editor palette");
  assert(polish.includes("var(--editor-tok-keyword, var(--editor-key"), "chat keyword from editor tokens");
  for (const f of ["ui/cli.css", "ui/editor.css", "ui/editor-tokens.css"]) {
    const css = await Deno.readTextFile(f);
    assert(css.includes(":is(#wsp-ed, #thread)"), `${f} palette vars reach chat code`);
  }
  const prefs = await Deno.readTextFile("ui/preferences-view.js");
  assert(prefs.includes("chatPane?.style.setProperty"), "custom editor colors reach chat code");
  const render = await Deno.readTextFile("ui/chat-render.js");
  assert(render.includes("else if (wasAtBottom && preferences.scroll) pinThreadToBottom(false, true)"), "repaint follows only if already at bottom before resize");
  assert(render.includes("sig === threadRenderSig"), "repaint skipped when no data changed");
  const banner = await Deno.readTextFile("ui/runs-banner.js");
  assert(banner.includes("pinThreadToBottom()"), "resume stream pins through the at-bottom gate");
  assert(!banner.includes("nearBottom()"), "resume stream uses the at-bottom gate, not near-bottom");
  const kit = await Deno.readTextFile("ui/workspace-kit.js");
  assert(!kit.includes("scrollTop = th.scrollHeight"), "tab switch uses exact pin, not raw scrollHeight");
  const cli = await Deno.readTextFile("ui/cli.css");
  assert(!cli.includes("scroll-behavior:smooth"), "no smooth scroll chasing a growing thread");
});

Deno.test("no bounding box where text/controls touch the edge", async () => {
  const css = await read("ui/polish.css");
  const tail = css.slice(css.indexOf("No bounding box where"));
  assert(tail.length > 0, "edge-touch layer present");
  // Chevron fields: underline only, no box for text to touch.
  assert(/select:not\(\.wsp-ed \*\),\s*\nhtml\[data-ui-theme\] input\[list\]:not\(\.wsp-ed \*\) \{[^}]*border:0; border-bottom:1px/.test(tail), "chevron fields borderless");
  // Model chevron outside the input box.
  assert(/#cmodel-toggle \{[^}]*position:static/.test(tail), "model chevron outside box");
  // Flush segments lose segment borders and inset accent bars.
  assert(/#wsp-tabs button, html\[data-ui-theme\] \.pal-modes button \{[^}]*border-right:0/.test(tail), "segment borders removed");
  assert(/button\[aria-selected="true"\][\s\S]*?box-shadow:none/.test(tail), "no inset edge bars");
  // Table cell grid boxes removed; row divider + 4px inset kept.
  assert(/:is\(th,td\)[\s\S]*?border:0 !important; border-bottom:1px[^}]*padding:4px/.test(tail), "table cells unboxed, inset kept");
  // Full-width rows inset from container edge; bars inset all sides.
  assert(/#wsp-tree \{ padding:4px; \}/.test(tail), "tree rows inset");
  assert(/#chat-rail \{ padding:4px; \}/.test(tail), "rail rows inset");
  assert(/header, html\[data-ui-theme\] \.chat-topbar,[\s\S]*?\{ padding:4px; \}/.test(tail), "bars inset all sides");
  assert(/\.composer \.wrapc,[\s\S]*?\{ padding:4px; \}/.test(tail), "remaining boxes keep 4px inset");
  assert(!/padding[^;]*\b([5-9]|\d{2,})px/.test(tail), "inset within 4px cap");
});

Deno.test("no vertical markers over editor line numbers", async () => {
  const editor = await read("ui/editor.css");
  const dash = await read("ui/dashboard.css");
  // Adornment layer (indent guides, match/diagnostic boxes) is clipped to
  // the code area right of the gutter and the fold gutter, so nothing draws
  // over line numbers.
  assert(/#wsp-ed \.wi-adorn \{[^}]*inset:0 0 0 calc\(var\(--wi-gutter-width\) \+ var\(--wi-fold-width/.test(editor), "adorn layer starts after gutter + fold gutter");
  assert(/#wsp-ed textarea\.wi-ed \{[^}]*margin:0 0 0 calc\(var\(--wi-gutter-width\) \+ var\(--wi-fold-width/.test(editor), "textarea starts after gutter + fold gutter");
  assert(/#wsp-ed \.wi-caret-line \{[^}]*left:0;/.test(editor), "caret line relative to clipped layer");
  // Highlight spans must inherit editor font metrics: the global
  // *{font-family:Inter} rule otherwise expands each line box ~1px,
  // drifting selection/gutter rows off by 2 rows after ~40 lines.
  assert(/#wsp-ed \.wi-hl span \{[^}]*font-family:inherit !important; font-size:inherit !important; line-height:inherit !important;/.test(editor), "hl spans inherit editor metrics");
  const polish = await read("ui/polish.css");
  assert(/\.composer \{ position:relative; z-index:120; \}/.test(polish), "composer stacking above workspace");
  assert(/\.cmodel-menu, \.cmenu \{ z-index:130; \}/.test(polish), "model + hamburger popups foreground");
  // User 2026-12-21: the line-number column carries a quiet vertical
  // separator — without it the gutter floats and the screen reads messy.
  assert(/\.wi-gutter-bg \{[^}]*border-right: 1px solid var\(--line-2\)/.test(dash), "vertical gutter line right of the line numbers");
});

Deno.test("parameters/stdout/stderr: no bounding box touching text", async () => {
  const css = await read("ui/polish.css");
  for (const kind of ["command", "stdout", "error", "stdwarn"]) {
    assert(css.includes(`.tl-panel[data-tl-panel="${kind}"] pre`), `${kind} pre unboxed`);
  }
  assert(/data-tl-panel="stdout"\] pre,[\s\S]*?border:0 !important; background:transparent !important/.test(css), "pre border/bg removed");
});

Deno.test("expand edge under the text; count/time gap; thinking insets", async () => {
  const css = await read("ui/polish.css");
  const js = await read("ui/chat-render.js");
  assert(js.includes('class="tv-tab sec-edge"'), "text view's bottom-edge handle is the shared sec-edge");
  assert(js.includes('tab.setAttribute("aria-label", mode === "expanded" ? "Collapse text" : "Expand text")'), "edge labeled per state");
  assert(/#thread \.tv-tab,[\s\S]*?flex-direction:column; align-items:center/.test(css), "expand stacked centered");
  assert(/#thread \.msg \.message-time \{ margin-left:4px/.test(css), "count/time >=4px");
  assert(js.includes('class="tv-count"'), "char count span");
  assert(/\.tl-think-block > \.tl-row-btn \.tl-chev \{ margin-left:4px/.test(css), "thinking arrow inset left");
  assert(/\.tl-think-block > \.tl-row-btn \.tl-lbl \{[^}]*flex:0 1 auto; text-align:left/.test(css), "thinking label not stretched right");
  assert(/details\.rs summary \{[^}]*justify-content:flex-start !important; text-align:left !important/.test(css), "smaller thinking left-aligned");
});

Deno.test("thinking words carry no background (blanket [class] leak)", async () => {
  const css = await read("ui/polish.css");
  assert(/#thread details\.rs \.rb span,[\s\S]*?background:transparent !important/.test(css), "rk spans transparent");
  assert(css.includes(".tl-panel.tl-thinking pre span"), "timeline thinking spans transparent");
});

Deno.test("retry red; ch unit muted; thinking time at end", async () => {
  const css = await read("ui/polish.css");
  const js = await read("ui/chat-render.js");
  assert(js.includes('class="retry-btn" data-act="retry">retry'), "foot retry classed");
  assert(js.includes('class="retry-btn" data-act="retry">Retry'), "error retry classed");
  assert(/#thread \.msg button\.retry-btn \{ color:var\(--err/.test(css), "retry red text");
  assert(js.includes('class="char-unit">ch</span>'), "ch unit own span");
  assert(/#thread \.char-count \.char-unit \{ color:var\(--ui-muted\)/.test(css), "ch muted vs number");
  const summary = js.slice(js.indexOf('$("summary", rs)'));
  assert(summary.indexOf("char-count") < summary.indexOf("rs-time"), "time after count");
  assert(summary.indexOf("rtail") < summary.indexOf("rs-time"), "time last in summary");
  assert(/details\.rs summary \.rs-time \{[^}]*margin-left:auto/.test(css), "time pushed to end");
});

Deno.test("timeline indent consistent, max 4px per level", async () => {
  const css = await read("ui/polish.css");
  // Body adds no inset and no guide rail: nested panels run flush to
  // the message edge (edges not visible); text keeps its 4px inset
  // from the panel/pre/thought-line padding inside the surface.
  assert(
    /#thread \.tl-body,\s*\nhtml\[data-ui-theme\] #thread \.tc-list \{\s*\n\s*margin-left:0 !important; padding-left:0;\s*\n\}/.test(css),
    "tl-body flush, no rail, no inset",
  );
  assert(!/#thread \.tl-body \{[^}]*margin-left:[1-9]/.test(css), "no tl-body left margin");
  // thinking / tool calls / call rows share one button indent; the
  // thinking chevron no longer carries an extra 4px.
  assert(
    /\.tl-row-btn,\s*\nhtml\[data-ui-theme\] #thread \.tl-call-btn \{\s*\n\s*padding-left:4px; padding-right:4px; gap:4px;/.test(css),
    "row/call buttons uniform 4px",
  );
  assert(
    /:is\(\.tl-row-btn,\.tl-call-btn\) \.tl-chev \{\s*\n\s*margin-left:0 !important/.test(css),
    "chevron flush, no extra indent",
  );
});

Deno.test("file tree rows compact, folder/files no vertical gap", async () => {
  const css = await Deno.readTextFile("ui/polish.css");
  assert(/#wsp-tree \.tr \{[^}]*height:16px !important/.test(css), "16px rows");
  assert(/#wsp-tree \.tr \{[^}]*margin-top:0 !important; margin-bottom:0 !important/.test(css), "no row margins");
  assert(/#wsp-tree \.tr \.tr-more \{[^}]*min-height:0/.test(css), "ellipsis does not inflate row");
});

Deno.test("no border/outline/shadow-ring over 1px in loaded styles", async () => {
  const html = await read("index.html");
  const links = [...html.matchAll(/href="\/ui\/([\w-]+)\.css"/g)].map((m) => m[1]);
  const bad: string[] = [];
  for (const name of links) {
    const css = await read(`ui/${name}.css`);
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      for (const decl of rule[2].split(";")) {
        const i = decl.indexOf(":");
        if (i < 0) continue;
        const prop = decl.slice(0, i).trim();
        const val = decl.slice(i + 1).trim();
        if (prop === "--th-msg-bar" && !/^(0|1)px$/.test(val)) {
          bad.push(`${name} ${prop}:${val}`);
        } else if (
          /^border($|-(top|right|bottom|left|width|.*-width)$)/.test(prop) ||
          prop === "outline" || prop === "outline-width"
        ) {
          if ([...val.matchAll(/(\d+(?:\.\d+)?)px/g)].some((n) => +n[1] > 1)) {
            bad.push(`${name} ${prop}:${val}`);
          }
        } else if (prop === "box-shadow" && name !== "editor") {
          // Editor caret bar excluded; elsewhere rings/inset bars cap at 1px.
          if (
            /0\s+0\s+0\s+([2-9]|\d+\.\d+)px/.test(val) ||
            /inset\s+(-?[2-9]px|0\s+-?[2-9]px)\s+(0|0px)\b/.test(val)
          ) bad.push(`${name} box-shadow:${val}`);
        }
      }
    }
  }
  assert(bad.length === 0, `thick edges remain: ${bad.join(" | ")}`);
  const polish = await read("ui/polish.css");
  assert(
    /html \*:not\(\.wsp-ed\):not\(\.wsp-ed \*\)[\s\S]*?border-width:1px !important;[\s\S]*?outline-width:1px !important;/
      .test(polish),
    "final 1px border/outline guard",
  );
  // Border <10px from edge: removed, item extends flush to the edge.
  assert(/#thread \{ padding-left:0; padding-right:0; \}/.test(polish), "thread flush");
  assert(
    /@container \(max-width:900px\)[\s\S]*?#thread \.msg \{[\s\S]*?max-width:none;[\s\S]*?border-left:0; border-right:0;/
      .test(polish),
    "near-edge message borderless full width",
  );
  assert(
    /\.composer \{ padding:0; \}[\s\S]*?\.composer \.wrapc \{[\s\S]*?border:0; border-radius:0; margin:0; width:100%;/
      .test(polish),
    "composer surface flush borderless",
  );
});

Deno.test("editor background clipped to editor viewport", async () => {
  const css = await read("ui/editor.css");
  assert(
    /#wsp-ed \{\s*position:relative; overflow:hidden;/.test(css),
    "pane clips",
  );
  assert(
    /#wsp-ed \.wi-hl-wrap \{\s*overflow:hidden;[\s\S]*?min-height:0;/.test(css),
    "wrap clips and can shrink below 120px",
  );
  assert(
    /#wsp-ed \.wi-hl, #wsp-ed \.wi-gutter-bg,[\s\S]*?max-width:100%; max-height:100%;/
      .test(css),
    "background layers bounded",
  );
  assert(
    /#wsp-ed \.wi-line-mirror \{ overflow:visible; max-width:none; max-height:none; \}/.test(css),
    "line-number mirror never clips its gutter ::before numbers",
  );
});

Deno.test("thought lines exact padding", async () => {
  const polish = await read("ui/polish.css");
  assert(
    /#thread \.tl-thought-line \{ padding: 0px 2px 2px 4px; \}/.test(polish),
    "thought line padding 0px 2px 2px 4px",
  );
});

Deno.test("trace/retry right aligned in message footer", async () => {
  const polish = await read("ui/polish.css");
  const render = await read("ui/chat-render.js");
  assert(render.includes('class="trace-btn" data-act="trace"'), "trace button classed");
  assert(
    /\.foot > button\.trace-btn \{ margin-left:auto; \}/.test(polish),
    "trace pushed right",
  );
  assert(
    /\.foot:not\(:has\(> button\.trace-btn\)\) > button\.retry-btn \{ margin-left:auto; \}/.test(polish),
    "retry alone pushed right, beside trace when both",
  );
});

Deno.test("user meta below text rectangle, copy far right, no dot between footer buttons", async () => {
  const polish = await read("ui/polish.css");
  const render = await read("ui/chat-render.js");
  const prefs = await read("ui/preferences.js");
  assert(render.includes('rect.className = "u-rect"'), "text rectangle wrapper");
  assert(render.includes('meta.className = "u-meta"'), "meta row below rectangle");
  assert(render.includes("el.replaceChildren(rect, meta)"), "meta after rectangle");
  assert(render.includes('class="char-count"'), "character count in meta");
  assert(prefs.includes('":scope > .u-meta"'), "time inserted into meta row");
  assert(
    /\.msg\.u \.u-meta \.message-copy \{\s*margin-left:auto;/.test(polish),
    "copy far right",
  );
  assert(render.includes('foot.join("")'), "no separator between footer buttons");
  assert(!render.includes('foot.join(" · ")'), "dot separator removed");
});

Deno.test("chat-screen border audit: borderless, flush, background separation", async () => {
  const css = await read("ui/polish.css");
  const tail = css.slice(css.indexOf("Chat-screen border audit"));
  assert(tail.length > 0, "audit layer present and last");
  // Every element on the chat screen (header + #v-chat, editor
  // internals excluded) plus palette/dialog/toast: no border,
  // outline, or shadow simulating border width.
  assert(
    /#v-chat#v-chat \*:not\(\.wsp-ed \*\)[\s\S]*?border:0 !important;\s*border-radius:0 !important;\s*outline:0 !important;\s*box-shadow:none !important;/
      .test(tail),
    "chat screen border/radius/outline/shadow removed (doubled id out-specifies themed msg/pre borders)",
  );
  assert(
    /\.msg > :is\([\s\S]*?max-width:none; border-radius:0 !important;/.test(tail),
    "flush surfaces uncapped by .msg * max-width:100%",
  );
  assert(
    /#thread \.tl-body,\s*\nhtml\[data-ui-theme\] #thread \.tc-list \{\s*margin-left:0 !important; padding-left:0;/
      .test(tail),
    "timeline body adds no inset, thinking panel runs flush to message edge",
  );
  assert(tail.includes("header *::before"), "pseudo-element borders removed");
  assert(/::-webkit-scrollbar-thumb \{ border:0 !important; \}/.test(tail), "scrollbar thumb borderless");
  // Focus visible via background, not outline.
  assert(/:focus-visible \{\s*background-color:var\(--ui-raised\) !important;/.test(tail), "focus background step");
  // Thinking surfaces extend flush to the message edge.
  assert(
    /\.msg > :is\(\s*details\.rs,\.tl-card,\.tcalls[\s\S]*?margin-left:-4px; margin-right:-4px; width:calc\(100% \+ 8px\);/
      .test(tail),
    "thinking/timeline surfaces flush to message edge",
  );
  assert(/\.msg\.u \.u-rect \{\s*border-radius:0 !important; width:100%;/.test(tail), "user rectangle borderless flush");
});

Deno.test("top bars: max 4px above/below text and icons", async () => {
  const css = await read("ui/polish.css");
  const tail = css.slice(css.indexOf("Top bars: at most 4px"));
  assert(tail.length > 0, "top-bar layer present");
  assert(
    /header,\s*\nhtml\[data-ui-theme\] \.chat-topbar[\s\S]*?height:auto !important; min-height:0 !important;\s*padding-top:0 !important; padding-bottom:0 !important;/
      .test(tail),
    "bars size to content, no fixed height",
  );
  assert(
    /#nav button,[\s\S]*?height:auto !important; min-height:0 !important;\s*padding-top:4px !important; padding-bottom:4px !important;/
      .test(tail),
    "nav/top buttons content + 4px vertical",
  );
  assert(!/height:(32|40|48)px/.test(tail), "no tall fixed top-bar heights");
});

Deno.test("files view tightened horizontally", async () => {
  const css = await read("ui/polish.css");
  const tail = css.slice(css.indexOf("Files view tightened"));
  assert(tail.length > 0, "files tighten layer present");
  assert(/#wsp-tree \{ padding-left:0; padding-right:0; \}/.test(tail), "tree flush sides");
  assert(/#wsp-tree \.tr \{[^}]*gap:2px; padding-left:calc\(2px \+ var\(--d, 0\) \* 4px\); padding-right:2px;/.test(tail), "rows tight, depth indent kept");
  // Superseded by the row-alignment final layer: size/count and
  // ellipsis are right-aligned again (asserted in its own test).
  const align = css.slice(css.indexOf("Files view row alignment"));
  assert(/#wsp-tree \.tr \.sz \{\s*margin-left:auto !important;/.test(align), "size right-aligned");
  assert(/#wsp-tree \.tr \.tr-more \{\s*margin-left:0 !important;/.test(align), "ellipsis after size");
  const ws = await read("ui/workspace.js");
  assert(ws.includes("tree: 200,"), "files pane default narrower");
  assert(ws.includes("wsp.tree > 220"), "stored wide pane clamped");
});

Deno.test("header right cluster: no clipped health dot, conn label visible", async () => {
  const css = await read("ui/polish.css");
  const tail = css.slice(css.indexOf("Header right cluster cannot clip"));
  assert(tail.length > 0, "header cluster layer present and last");
  // Row wraps and gaps stay within the 4px cap; nothing is pushed
  // off-screen: nav and the actions cluster shrink, #conn shrinks
  // and its label truncates with ellipsis.
  assert(/header \{ flex-wrap:wrap; gap:4px; max-width:100%; \}/.test(tail), "header wraps, 4px gap");
  assert(/#nav \{ flex:0 1 auto; min-width:0; \}/.test(tail), "nav can shrink");
  assert(/\.hactions \{ flex:0 1 auto; min-width:0; margin-left:auto; \}/.test(tail), "actions cluster can shrink");
  assert(/#conn \{\s*flex:0 1 auto; min-width:0; max-width:300px; gap:4px; margin-left:0;\s*\}/.test(tail), "conn can shrink, no double gap");
  assert(/#conn span \{\s*min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;\s*\}/.test(tail), "conn label truncates, not off-screen");
  // Health dot: fixed size, 4px inset from the right edge (was flush
  // against the viewport and read as clipped).
  assert(/#cli-health-dot \{ flex:none; margin:0 4px 0 0; \}/.test(tail), "health dot inset from edge");
  // Status dot keeps semantic color over cli.css's blanket [class]
  // background repaint (dark blue on near-black).
  assert(/#conn i\.ok \{ background:var\(--ok\) !important; \}/.test(tail), "conn ok dot semantic green");
  assert(/#conn i\.no \{ background:var\(--bad\) !important; \}/.test(tail), "conn no dot semantic red");
  assert(/#conn i \{ flex:none; background:var\(--ui-muted\) !important; \}/.test(tail), "conn idle dot muted token");
  // Vertical: padding stays 4px (top-bar layer) and line-height 1
  // removes the leading that put ~7px over the glyph ink.
  assert(
    /header \.brand,\s*html\[data-ui-theme\] #nav button,[\s\S]*?#conn \{ line-height:1; \}/.test(tail),
    "header text line-height 1",
  );
  const topBars = css.slice(css.indexOf("Top bars: at most 4px"));
  assert(/padding-top:4px !important; padding-bottom:4px !important;/.test(topBars), "top-bar vertical padding 4px");
  // cli-meta: dot joins the actions cluster; the hide interval no
  // longer matches the #conn "host · N endpoints" label.
  const meta = await read("ui/cli-meta.js");
  assert(meta.includes('querySelector(".hactions, header, .topbar, nav")'), "health dot inside actions cluster");
  assert(!/56 endpoints\|endpoints\$/.test(meta), "conn label not hidden by interval");
  assert(meta.includes("/^Your conversation workspace$/"), "subtitle hide kept, narrowed");
});

Deno.test("screenshot annotations: topbar, icons, devices, root, drag-drop, rules", async () => {
  const css = await read("ui/polish.css");
  const tail = css.slice(css.indexOf("Screenshot annotations Dec 15"));
  assert(tail.length > 0, "annotation layer present and last");
  // Top padding: bars never shrink/clip, size to content.
  assert(/\.chat-topbar,[\s\S]*?flex:none; min-height:fit-content !important; overflow:visible;/.test(tail), "chat header row unclipped");
  // Icon backgrounds match the header row (transparent on the bar).
  assert(/:is\(\.wsp-bar,\.wsp-subbar,\.chat-topbar\)\s*\n\s*:is\(button,select,\.wsp-glyph,\.wsp-devices,\.wsp-pane-switch,\.chat-topbar-icon\) \{\s*\n\s*background:transparent !important;/.test(tail), "icon backgrounds match header row");
  assert(/\.wsp-bar, html\[data-ui-theme\] \.wsp-subbar \{\s*\n\s*flex-wrap:wrap; gap:4px; background:var\(--ui-surface\);/.test(tail), "bars wrap on surface bg");
  // Fit/Phone/Tablet/Desktop row aligned, content + 4px.
  assert(/\.wsp-devices \{\s*\n\s*display:inline-flex; align-items:center; gap:4px;/.test(tail), "devices row aligned group");
  assert(/\.wsp-devices button \{[^}]*padding:4px 4px !important;/.test(tail), "device buttons 4px vertical");
  // File text spaced from its icon.
  assert(/#wsp-tree \.tr \{ gap:4px; \}/.test(tail), "tree icon gap 4px");
  // Vertical + horizontal rules with grab bars.
  assert(/:is\(#wsp-split,#wsp-split-2\) \{ width:7px; cursor:col-resize; \}/.test(tail), "vertical splitter hit area");
  assert(/:is\(#wsp-split,#wsp-split-2\)::before \{[^}]*width:1px;[^}]*background:var\(--ui-border\);/.test(tail), "vertical rule 1px");
  assert(/:is\(#wsp-split,#wsp-split-2\)::after \{[^}]*width:3px; height:28px;/.test(tail), "vertical grab bar");
  assert(/:is\(#wsp-split-y,#cin-split\)::before \{[^}]*height:1px;/.test(tail), "horizontal rule 1px");
  assert(/:is\(#wsp-split-y,#cin-split\)::after \{[^}]*width:28px; height:3px;/.test(tail), "horizontal grab bar");
  assert(/#wsp-tree \.tr\.drop-on/.test(tail), "drop target highlight");
  // Root folder by default + drag-drop wiring.
  const ed = await read("ui/workspace-editor.js");
  assert(ed.includes('rows.push({ dir: true, root: true, path: "/", name: "", d: 0, open: rootOpen'), "root folder row by default");
  assert(ed.includes('const rootOpen = !wsp.collapsed.has("/");'), "root expands/collapses like src/tests");
  assert(ed.includes("if (rootOpen) walk(tree, \"\", 1);"), "subfolders and root files nest under root");
  assert(ed.includes('r.dir ? (r.open ? "▾" : "▸")'), "root row has a twisty");
  const wiring = await read("ui/workspace-kit-wiring.js");
  assert(wiring.includes('wsp.collapsed.delete("/");'), "collapse-all reopens root so root files stay visible");
  assert(ed.includes('draggable="true"'), "rows draggable");
  assert(ed.includes('addEventListener("dragstart"') && ed.includes('addEventListener("dragover"') && ed.includes('addEventListener("drop"'), "drag-drop handlers");
  assert(ed.includes("wspDropMove") && ed.includes("wspDropUpload"), "drop move + upload");
  assert(ed.includes('cur && !cur.root') && ed.includes('b.dataset.p === "/"'), "root guarded from delete/menu");
  // Space between number and ch everywhere it renders.
  for (const f of ["ui/chat-render.js", "ui/cli-meta.js"]) {
    const src = await read(f);
    assert(src.includes("} ch") || src.includes("} <span"), `${f} count spaced from ch`);
    assert(!/\}ch/.test(src), `${f} no unspaced ch`);
  }
});

Deno.test("files view rows: icon/name alignment, size+ellipsis right", async () => {
  const css = await read("ui/polish.css");
  const tail = css.slice(css.indexOf("Files view row alignment"));
  assert(tail.length > 0, "row alignment layer present and last");
  // Name >=4px right of icon (row gap) and vertically centered with it.
  assert(/#wsp-tree \.tr \{ align-items:center; gap:4px; \}/.test(tail), "4px icon-name gap, row centered");
  assert(/#wsp-tree \.tr > :is\(\.tw,\.fi,\.nm,\.en,\.sz,\.tr-more\) \{\s*align-self:center;/.test(tail), "icon and name vertically centered");
  assert(/#wsp-tree \.tr \.fi \{[^}]*display:inline-flex; align-items:center; justify-content:center;[^}]*width:14px; height:14px;/.test(tail), "icon glyph centered in its box");
  assert(/#wsp-tree \.tr \.fi svg \{ display:block; \}/.test(tail), "folder svg no inline baseline offset");
  assert(/#wsp-tree \.tr :is\(\.tw,\.nm,\.en,\.sz\) \{ line-height:1; \}/.test(tail), "name text centered on icon");
  // Size (file) / count (folder) and ellipsis right-aligned, with
  // the 4px row gap between size and ellipsis.
  assert(/#wsp-tree \.tr \.sz \{\s*margin-left:auto !important; padding-left:4px;\s*text-align:right; flex:none;/.test(tail), "size/count right-aligned");
  assert(/#wsp-tree \.tr \.tr-more \{\s*margin-left:0 !important; flex:none;/.test(tail), "ellipsis right of size, gap-spaced");
});

Deno.test("tools & helpers: one background system, one alignment grid", async () => {
  const css = await read("ui/polish.css");
  const tail = css.slice(css.indexOf("Tools & helpers (toolkit panel)"));
  assert(tail.length > 0, "tools/helpers layer present and last");
  // Backgrounds: panel on ui-bg, cards/chips/banner/output on
  // ui-surface, hover/selected ui-raised, icons/text transparent.
  assert(/\.wsp-kit \{[^}]*background:var\(--ui-bg\) !important;[^}]*backdrop-filter:none/.test(tail), "kit panel flat ui-bg");
  assert(/:is\(\.kit-card,\.plane-chip,\.kit-banner\) \{[^}]*background:var\(--ui-surface\) !important;[^}]*border:0 !important; border-radius:0 !important;/.test(tail), "cards/chips/banner one surface, no box");
  assert(/\.kit-card \.kit-ic \{[^}]*background:transparent !important;/.test(tail), "icon matches card background");
  assert(/\.kit-cats button\[aria-selected="true"\] \{[^}]*background:var\(--ui-raised\)/.test(tail), "selected category raised");
  assert(!/background:[^;]*(linear-gradient|color-mix)/.test(tail), "no gradient/color-mix backgrounds left");
  // Alignment: shared column track, 4px gaps, equal-height cards,
  // section title left / subtitle right on a centered row.
  assert(/\.kit-grid, html\[data-ui-theme\] \.kit-plane \{[^}]*grid-template-columns:repeat\(auto-fill,minmax\(200px,1fr\)\);[^}]*gap:4px;/.test(tail), "kit and plane grids share columns");
  assert(/\.kit-sec-h \{[^}]*align-items:center; gap:4px;/.test(tail), "section header centered row");
  assert(/\.kit-sec-h span \{[^}]*text-align:right; margin-left:auto;/.test(tail), "section subtitle right");
  assert(/\.kit-card \{ align-items:center; \}/.test(tail), "card icon/text centered");
  // Tools page on the same system.
  assert(/#v-tools \.tp-row \{ background:var\(--ui-surface\); border:0;/.test(tail), "tool rows one surface");
  assert(/#v-tools \.tp-head \{[^}]*gap:4px;[^}]*padding:4px; align-items:center;/.test(tail), "tool head aligned");
  assert(/#v-tools \.tp-state \{[^}]*text-align:right;/.test(tail), "tool state right column");
});

Deno.test("drag shield invisible; editor focus keeps colors; occurrences not pair markers", async () => {
  const polish = await Deno.readTextFile(new URL("../ui/polish.css", import.meta.url));
  const adorn = await Deno.readTextFile(new URL("../ui/editor-adorn.js", import.meta.url));
  const editorCss = await Deno.readTextFile(new URL("../ui/editor.css", import.meta.url));
  assert(/\.split-shield \{ background:transparent !important; \}/.test(polish), "shield transparent");
  assert(/:not\(\.wsp-ed \*\):focus-visible/.test(polish), "focus step excludes editor");
  assert(/textarea\.wi-ed:is\(:focus,:focus-visible\) \{\s*background:transparent !important; color:transparent !important;/.test(polish), "editor focus transparent");
  assert(!adorn.includes('"is-match"'), "no bracket pair markers");
  assert(adorn.includes('guides.style.display = "none"'), "no vertical guide markers");
  assert(adorn.includes("editorFindOccurrences") && adorn.includes('"is-occurrence"'), "occurrence highlight");
  assert(!editorCss.includes("is-match"), "no pair marker style");
});

Deno.test("code|output splitter with grabber between panes", async () => {
  const html = await read("index.html");
  const ed = html.indexOf('id="wsp-ed"'), sp = html.indexOf('id="wsp-split-code"'), vw = html.indexOf('id="wsp-view"');
  assert(ed > 0 && sp > ed && vw > sp, "splitter sits between code and output views");
  assert(html.includes('aria-label="Resize code and output"'), "splitter labelled");
  const editor = await read("ui/workspace-editor.js");
  assert(editor.includes('codeSplit.hidden = !split || !wsp.editing'), "splitter only when both panes show");
  assert(editor.includes('mode === "vertical" ? "split-x" : "split-y"'), "orientation follows pane mode");
  const layout = await read("ui/workspace-layout.js");
  assert(layout.includes('$("#wsp-split-code")') && layout.includes("dragShield(axis"), "drag wired, axis dynamic");
  assert(layout.includes("pane: wsp.pane") && layout.includes("--pane-grow"), "ratio persisted and applied");
  const css = await read("ui/polish.css");
  assert(/#wsp-split-code\.split-x \{ width:7px; cursor:col-resize; \}/.test(css), "vertical hit area");
  assert(/#wsp-split-code\.split-y \{ height:7px; cursor:row-resize; \}/.test(css), "horizontal hit area");
  assert(/#wsp-split-code\.split-x::after \{[^}]*width:3px; height:28px;/.test(css), "vertical grab pill");
  assert(/#wsp-split-code\.split-y::after \{[^}]*width:28px; height:3px;/.test(css), "horizontal grab pill");
  assert(css.includes("flex-grow:var(--pane-grow,50)"), "code pane takes ratio share");
  assert(css.includes("flex-grow:calc(100 - var(--pane-grow,50))"), "output pane takes remainder");
});

Deno.test("editor command bar div capped at control size", async () => {
  const css = await read("ui/polish.css");
  const tail = css.slice(css.lastIndexOf("Editor command bar"));
  assert(/\.wsp-ed > \.wsp-clibar \{[^}]*flex:0 0 auto;[^}]*width:100%;[^}]*height:fit-content; max-height:fit-content;/.test(tail), "containing div no taller than the control row, full width");
  assert(/#wsp-cli-in \{[^}]*flex:1 1 auto; min-width:0;[^}]*max-height:1\.4em;/.test(tail), "input fills width, capped height");
});

Deno.test("file-row label backgrounds transparent, row bg shows through", async () => {
  const css = await read("ui/cli.css");
  assert(
    css.includes("#wsp-tree .tr *, #wsp-tabs button *, .setrow > span { background-color:transparent !important; }"),
    "label spans transparent over hover/selected rows",
  );
  // Toolbar situations (entry/layout selects, device buttons, live,
  // Filter files row): label/icon descendants clear, files-bar
  // controls clear, hover/focus still steps to raised.
  assert(css.includes(":is(.wsp-bar,.wsp-subbar,.wsp-files-bar,.chat-topbar) :is(span,small,b,svg,use,label) { background-color:transparent !important; }"), "toolbar labels/icons transparent");
  assert(css.includes(".wsp-files-bar :is(button,.wsp-fsearch,.wsp-fsearch input) { background-color:transparent !important; }"), "files-bar controls transparent");
  assert(css.includes(".wsp-files-bar button:hover, .wsp-files-bar .wsp-fsearch:focus-within { background-color:var(--ui-raised) !important; }"), "files-bar hover/focus raised");
  assert(css.includes('#nav button[data-v="chat"] { position:sticky; left:0; z-index:2; flex:none;'), "chat tab pinned visible in scrolling nav");
  assert(css.includes("#thread :is(.tv-tab,.btn-expand-msg,.tv-title) { height:auto !important; min-height:0 !important; line-height:1.2; padding:4px; overflow:visible; }"), "expand tab sizes to content, text not cut off");
  assert(css.includes("#thread .msg .u-meta, #thread .msg .char-count { height:auto; min-height:0; line-height:1.2; overflow:visible; flex:none; }"), "count row not clipped");
  // Thinking/tasks view: tl-running is a container state, not a warn
  // pill — no peach warning fill on the row, no white label boxes.
  const colorize = await read("ui/chat-colorize.css");
  assert(!/:is\([^)]*\.tl-running[^)]*\) \{ background-color:var\(--chat-warn-bg\)/.test(colorize), "running containers not warn-filled");
  assert(colorize.includes(":is(.tl-row-btn,.tl-call-btn,.tl-task).tl-running { background-color:color-mix(in srgb,var(--ui-accent) 14%,var(--ui-surface)) !important; color:var(--ui-text) !important; }"), "running rows accent surface, normal text");
  assert(colorize.includes(":is(.tl-row-btn,.tl-call-btn,.tl-task) :is(span,small,b,svg,use,label)"), "task/thinking label spans transparent");
  assert(!css.includes(":is(.tl-running,.tl-op-warn"), "cli warn text scoped to op pill only");
});

Deno.test("chat expand/collapse areas are divs that wrap, never buttons", async () => {
  // <button> text does not split across lines, so a long label forced
  // the area (and the chat) wider. Every expand/collapse area is a
  // div[role=button][tabindex=0] whose text wraps inside its container.
  const classes = ["tl-row-btn", "tl-call-btn", "tl-panel-btn", "tl-hunk", "tv-title", "tv-tab", "btn-expand-msg", "sr-summary"];
  for (const f of ["ui/chat-render.js", "ui/chat-render-timeline.js", "ui/chat-render-timeline-live.js", "ui/chat-render-tasks.js", "ui/chat-render-diff.js", "ui/chat-stream-rows.js"]) {
    const js = await read(f);
    for (const cls of classes) {
      assert(!new RegExp(`<button[^>]*class="${cls}`).test(js), `${f}: ${cls} must not be a <button>`);
    }
    assert(!js.includes('createElement("button")') || f === "ui/chat-render.js", `${f}: no button element for expand/collapse`);
  }
  const timeline = await read("ui/chat-render-timeline.js");
  assert(timeline.includes('<div role="button" tabindex="0" class="tl-row-btn'), "row expand area is a focusable div");
  assert(timeline.includes('<div role="button" tabindex="0" class="tl-panel-btn"'), "panel expand area is a focusable div");
  const render = await read("ui/chat-render.js");
  assert(render.includes('<div role="button" tabindex="0" class="tv-title"'), "text-view title is a focusable div");
  assert(render.includes('thread.addEventListener("keydown"'), "Enter/Space activates expand/collapse divs");
  const compact = await read("ui/chat-compact.css");
  assert(compact.includes("white-space:normal; overflow-wrap:anywhere; word-break:break-word; cursor:pointer;"), "expand/collapse text splits across lines");
  assert(compact.includes("#thread .tl-hunk { grid-column:1 / -1; }"), "diff hunk spans the grid, never widens a column");
});

Deno.test("flushConv throttle state is declared before use", async () => {
  const js = await read("ui/chat-persistence.js");
  const decl = js.indexOf("let convFlushAt = 0;");
  const use = js.indexOf("Date.now() - convFlushAt");
  assert(decl >= 0 && use > decl, "convFlushAt declared before flushConv reads it (was ReferenceError)");
});
