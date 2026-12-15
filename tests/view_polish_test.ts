/** View polish layer: layout/alignment/chevrons/chat-time regressions. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

Deno.test("polish.css loaded last", async () => {
  const html = await read("index.html");
  const links = [...html.matchAll(/href="\/ui\/([\w-]+)\.css"/g)].map((m) => m[1]);
  assert(links[links.length - 1] === "polish", `polish last, got ${links.join(",")}`);
});

Deno.test("every select/combobox gets a chevron", async () => {
  const css = await read("ui/polish.css");
  assert(/select:not\(\.wsp-ed \*\)[^}]*appearance:none/.test(css), "select appearance reset");
  assert(css.includes("background-position:right 10px center"), "chevron positioned right");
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
