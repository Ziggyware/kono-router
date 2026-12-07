/**
 * View geometry, drawer/modal semantics, and header brand navigation contracts.
 *
 * Regression coverage for views/drawers that shrank into centered boxes (UA
 * <dialog> centering + global `dialog { width: min(540px, ...) }` leaking into
 * class-toggled `.sheet` drawers) and for the header N v6 brand link behaving
 * as a dead click / history-spamming hash anchor.
 */
import { readUiBundle } from "./ui_src.ts";
const read = (rel: string) => rel.startsWith("ui/") && rel.endsWith(".js")
  ? readUiBundle(rel)
  : Deno.readTextFile(new URL("../" + rel, import.meta.url));
const [html, dashCss, ui2Js, chatJs, toolsJs, commJs, studioJs, pagesTs] = await Promise.all([
  read("index.html"),
  read("ui/dashboard.css"),
  read("ui/ui2.js"),
  read("ui/chat.js"),
  read("ui/tools.js"),
  read("ui/community.js"),
  read("ui/studio.js"),
  read("routes/pages.ts"),
]);
const assert = (v: unknown, msg: string) => { if (!v) throw new Error(msg); };

/** Slice the balanced HTML element starting at `start` (same open/close tag name). */
function elementSlice(src: string, start: number): string {
  const m = /^<([a-z0-9]+)\b/i.exec(src.slice(start));
  if (!m) throw new Error("not an element start");
  const tag = m[1].toLowerCase();
  const re = new RegExp(`<${tag}\\b[^>]*>|</${tag}\\s*>`, "gi");
  re.lastIndex = start;
  let depth = 0;
  for (const tok of src.slice(start).matchAll(re)) {
    if (tok[0].startsWith("</")) depth--;
    else if (!tok[0].endsWith("/>")) depth++;
    if (depth === 0) return src.slice(start, start + (tok.index ?? 0) + tok[0].length);
  }
  throw new Error(`unclosed <${tag}> at ${start}`);
}

Deno.test("sheets are non-dialog modal sections with explicit docked geometry", () => {
  assert(!/<dialog\b[^>]*\bclass="[^"]*\bsheet\b/i.test(html), "no <dialog class='sheet'> may remain (UA margin:auto + dialog width shrinks sheets into centered boxes)");
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const sheets = [...html.matchAll(/<section\b[^>]*\bclass="sheet[^"]*"[^>]*>/g)].map((m) => m[0]);
  assert(sheets.length >= 5, `expected all five sheets as <section>, saw ${sheets.length}`);
  for (const tag of sheets) {
    assert(/\brole="dialog"/.test(tag), `${tag} needs role="dialog"`);
    assert(/\baria-modal="true"/.test(tag), `${tag} needs aria-modal="true"`);
    assert(/\baria-hidden="true"/.test(tag), `${tag} starts aria-hidden="true"`);
    const lbl = /\baria-labelledby="([^"]+)"/.exec(tag)?.[1];
    assert(lbl && ids.has(lbl), `${tag} aria-labelledby must resolve to an existing heading id`);
  }
  const sheetBlock = /\.sheet\s*\{([^}]*)\}/.exec(dashCss)?.[1] ?? "";
  for (const decl of ["inset: auto 0 0 0", "width: 100%", "margin: 0"]) {
    assert(sheetBlock.includes(decl), `.sheet base rule must pin ${decl} so UA centering can never shrink a sheet`);
  }
  const fullBlock = /\.sheet\.sheet-full\s*\{([^}]*)\}/.exec(dashCss)?.[1] ?? "";
  assert(fullBlock.includes("inset: 0"), ".sheet-full must cover the full viewport");
  const fullZ = Number(/z-index:\s*(\d+)/.exec(fullBlock)?.[1] ?? 0);
  const scrimZ = Number(/#scrim\s*\{[^}]*z-index:\s*(\d+)/.exec(dashCss)?.[1] ?? 0);
  assert(fullZ > scrimZ && scrimZ > 0, `.sheet-full z-index (${fullZ}) must sit above #scrim (${scrimZ})`);
});

Deno.test("single <main> landmark and one Tools tabpanel per tab", () => {
  const opens = [...html.matchAll(/<main\b/gi)].length;
  const closes = [...html.matchAll(/<\/main\s*>/gi)].length;
  assert(opens === 1 && closes === 1, `expected exactly one <main> landmark, saw ${opens}/${closes}`);
  const vtools = elementSlice(html, html.indexOf('<section class="view" id="v-tools"'));
  assert(!/<main\b/i.test(vtools), "tool workbench must not nest a second <main>");
  const pages = [...vtools.matchAll(/<div\b[^>]*\bdata-tpage="([^"]+)"[^>]*>/g)];
  assert(pages.length === 4, `expected 4 Tools tabpanels, saw ${pages.length}`);
  const names = pages.map((m) => m[1]).sort();
  assert(JSON.stringify(names) === '["dashboard","evolution","forge","tools"]', `unexpected Tools tabpanels: ${names}`);
  for (const m of pages) {
    assert(/\brole="tabpanel"/.test(m[0]), `tabpanel ${m[1]} needs role="tabpanel"`);
    const lbl = /\baria-labelledby="([^"]+)"/.exec(m[0])?.[1];
    assert(lbl && vtools.includes(`id="${lbl}"`) && vtools.includes(`data-ttab="${m[1]}"`), `tabpanel ${m[1]} aria-labelledby must match its tab`);
  }
  const dashPanel = elementSlice(vtools, vtools.lastIndexOf("<div", vtools.indexOf('data-tpage="dashboard"')));
  assert(dashPanel.includes('id="tdash"') && dashPanel.includes('id="all-tools-table-details"'), "dashboard panel holds stats and registry table together");
  const toolsPanel = elementSlice(vtools, vtools.lastIndexOf("<div", vtools.indexOf('data-tpage="tools"')));
  assert(toolsPanel.includes('id="tfilter"') && toolsPanel.includes('class="tools-layout"'), "tools panel holds filter and workbench together");
  const registryClick = /\$\("#ttb"\)\.onclick\s*=\s*\(ev\)\s*=>\s*\{([\s\S]*?)\n\};/.exec(toolsJs)?.[1] ?? "";
  assert(registryClick.includes('showToolsTab("tools")'), "registry row click must switch to the Tools tab before scrolling to the workbench");
  assert(toolsJs.includes("b.tabIndex = on ? 0 : -1;"), "Tools tabs maintain roving tabindex");
});

Deno.test("brand home button routes without dead clicks or history spam", () => {
  const brandTag = /<a\b[^>]*\bclass="brand"[^>]*>/.exec(html)?.[0] ?? "";
  assert(brandTag.includes('id="brand"') && brandTag.includes('href="#chat"') && brandTag.includes("title=") && brandTag.includes("aria-label="), `brand needs id, fallback href, title and aria-label: ${brandTag}`);
  const handlerStart = ui2Js.indexOf('$("#brand")?.addEventListener("click"');
  assert(handlerStart > 0, "ui2.js must wire #brand click");
  const handler = ui2Js.slice(handlerStart, ui2Js.indexOf("// ---- responsive tables", handlerStart));
  assert(handler.includes("e.metaKey || e.ctrlKey || e.shiftKey || e.altKey"), "modified clicks keep native open-in-new-tab behavior");
  assert(handler.includes("e.preventDefault()"), "primary click must not push a native #chat history entry");
  assert(handler.includes('if (current !== "chat") { go("chat"); return; }'), "brand navigates home to Chat from other views");
  assert(handler.includes('globalThis.wspKit?.tab?.("chat")'), "brand exits immersive mobile Studio tabs back to Chat");
  assert(handler.includes("threadEl.scrollTo({ top: 0"), "brand on Chat scrolls the thread to top instead of dead-clicking");
  assert(ui2Js.includes('brand.setAttribute("aria-current", "page")'), "syncNav exposes aria-current=page on brand while on Chat");
  const before400 = dashCss.slice(0, dashCss.indexOf("@media (max-width: 400px)"));
  assert(!/\.brand em\s*\{[^}]*display:\s*none/.test(before400), "v6 badge must not be hidden then immediately re-shown by contradictory rules");
  const mq560 = /@media \(max-width: 560px\)\s*\{([\s\S]*?)\n\}/.exec(dashCss)?.[1] ?? "";
  assert(!/\.brand\s*\{\s*gap:\s*0\s*;?\s*\}/.test(mq560), "N icon and v6 badge must keep spacing on narrow phones");
});

Deno.test("Escape works inside inputs and custom overlays manage focus", () => {
  const kb = ui2Js.slice(ui2Js.indexOf('addEventListener("keydown", (e) => {\n  // Escape works'));
  const escIdx = kb.indexOf('e.key === "Escape"');
  const inputIdx = kb.indexOf('e.target.closest?.("input, textarea, select, [contenteditable]")');
  assert(escIdx >= 0 && inputIdx > escIdx, "Escape must be handled before ignoring key events from inputs/textareas");
  assert(kb.includes('$("dialog[open]")'), "Escape defers to native modal <dialog> elements");
  assert(kb.includes("trapOverlayTab(e)"), "Tab traps focus inside open custom overlays");
  assert(ui2Js.includes("function focusOverlay(el)") && ui2Js.includes("function restoreOverlayFocus()"), "openSheet/closeSheets move focus in and restore trigger focus");
  assert(ui2Js.includes('e.target.closest?.(\'[role="tab"]\')'), "ARIA tablists support arrow/Home/End navigation");
});

Deno.test("settings drawer, changelog route, community mobile channels and mobile sandbox", () => {
  assert(!/\.side\s*\{\s*animation:\s*sheet-in/.test(dashCss), "desktop right-hand settings drawer must not run a vertical sheet-in animation");
  const sideHandle = dashCss.indexOf(".side .sheet-h::before");
  const lastMedia860 = dashCss.lastIndexOf("@media (max-width: 860px)", sideHandle);
  assert(sideHandle > lastMedia860 && lastMedia860 > dashCss.indexOf(".side .sheet-b"), "settings drag handle only renders inside the mobile media query");
  assert(chatJs.includes('fetch("/CHANGES.md", { cache: "no-cache" })') && chatJs.includes("if (!r.ok) throw"), "openChangelog fetches /CHANGES.md and checks HTTP status");
  assert(pagesTs.includes('honoApp.get("/CHANGES.md"') && pagesTs.includes('loadTextFile("CHANGES.md")'), "server serves /CHANGES.md without requiring admin");
  assert(html.includes('id="comm-channels-btn"') && html.includes('id="comm-side-scrim"'), "Community chat exposes a mobile Channels button and scrim");
  assert(commJs.includes("globalThis.closeCommChannels = closeCommChannels;"), "Community exposes closeCommChannels for Escape/navigation cleanup");
  assert(commJs.includes("input.placeholder = `Message #${room}"), "switching channels updates the composer placeholder");
  assert(studioJs.includes('if (matchMedia("(max-width: 860px)").matches) return;'), "sandbox window drag/resize is disabled on narrow screens");
});

Deno.test("high-use settings and controls expose meaningful accessible names and state", () => {
  for (const [id, name] of [
    ["comm-username", "Community display name"], ["comm-input", "Community message"],
    ["comm-refresh-btn", "Refresh community messages"], ["comm-expand-btn", "Expand community composer"],
    ["comm-send-btn", "Send community message"], ["set-reduced", "Reduce motion"],
    ["pmodel", "Default model"], ["ptemp", "Temperature"], ["pmax", "Maximum output tokens"],
    ["peffort", "Reasoning effort"], ["psys", "System prompt"], ["pstream", "Stream responses"],
    ["pauto", "Enable router tools"], ["set-curl", "Router URL"], ["set-ckey", "Router API key"],
    ["set-cadm", "Admin secret"], ["builder-presets", "Application idea preset"], ["builder-prompt", "Application goal"],
  ]) {
    const tag = new RegExp(`<[^>]+\\bid="${id}"[^>]*>`).exec(html)?.[0] ?? "";
    assert(tag.includes(`aria-label="${name}"`), `${id} must have a descriptive accessible name: ${tag}`);
  }
  for (const [color, label] of [["lime", "Lime"], ["blue", "Blue"], ["ocean", "Ocean"], ["violet", "Violet"], ["rose", "Rose"]]) {
    assert(html.includes(`data-accent="${color}" aria-label="${label} accent"`), `${color} accent swatch needs a spoken color name`);
  }
  assert(html.includes('role="group" aria-label="Tool argument editor mode"'), "form/raw editor toggle needs a named group");
  assert(html.includes('id="btn-mode-form" aria-pressed="true"') && html.includes('id="btn-mode-raw" aria-pressed="false"'), "editor mode must expose its initial selected state");
  assert(toolsJs.includes('$("#btn-mode-raw").setAttribute("aria-pressed", "true")') && toolsJs.includes('$("#btn-mode-form").setAttribute("aria-pressed", "false")'), "editor mode state must stay synchronized when changed");
});

Deno.test("saving status clears quickly only when durability is known and warnings stay dismissible", async () => {
  const boot = await Deno.readTextFile(new URL("../ui/boot.js", import.meta.url));
  const helper = /function storageBannerAutoDismiss\(storage\) \{([\s\S]*?)\n\}/.exec(boot)?.[0];
  assert(helper, "storage banner timeout policy helper must exist");
  const autoDismiss = new Function(`${helper}; return storageBannerAutoDismiss;`)() as (storage: unknown) => boolean;
  assert(autoDismiss({ persistent: true }), "confirmed persistent storage should clear the notice automatically");
  assert(autoDismiss({ durability: "remote" }), "confirmed remote durability should clear the notice automatically");
  for (const value of [undefined, null, {}, { persistent: false }, { persistent: true, warning: "host volume uncertain" }]) {
    assert(!autoDismiss(value), `unknown, volatile, or warned status must remain: ${JSON.stringify(value)}`);
  }
  assert(boot.includes('setTimeout(() => banner.remove(), 8000)'), "routine notice should leave after eight seconds");
  assert(boot.includes('aria-label", "Dismiss saving status"') && boot.includes('close.addEventListener("click", () => banner.remove()'), "every notice must have a keyboard-accessible explicit dismiss action");
  assert(!boot.includes("banner.innerHTML"), "server-provided storage warnings must be inserted as text, not parsed HTML");
});
