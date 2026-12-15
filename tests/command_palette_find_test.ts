/** VS-style find popup: all commands, find in files, find in chat; fab gone;
 * viewport device buttons + split layout work at every width. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

Deno.test("palette wired: css before polish, js before boot", async () => {
  const html = await read("index.html");
  assert(html.indexOf("command-palette.css") < html.indexOf("polish.css"), "palette css before polish");
  assert(html.indexOf("command-palette.js") < html.indexOf("boot.js"), "palette js before boot");
  assert(html.includes("Find in Files") && html.includes("Find in Chat"), "shortcuts sheet lists find modes");
});

Deno.test("palette modes, prefixes, keys", async () => {
  const js = await read("ui/command-palette.js");
  for (const mode of ['"all"', '"commands"', '"files"', '"find-files"', '"find-chat"']) {
    assert(js.includes(mode), `mode ${mode}`);
  }
  assert(js.includes('prefix === ">"') && js.includes('prefix === "@"') && js.includes('prefix === ":"'), "VS prefixes");
  assert(js.includes('key === "p"') && js.includes('key === "f"'), "Ctrl+P / Ctrl+Shift+F / Ctrl+Alt+F");
  assert(js.includes("Alt+") || js.includes("altKey"), "Alt+1..5 mode switch");
});

Deno.test("all commands registered incl themes and options pages", async () => {
  const js = await read("ui/command-palette.js");
  for (const name of [
    "Find in Files", "Find in Chat", "Chat: New Chat", "Workspace: Show ${label}",
    "Editor: Save File", "Editor: Rename Symbol", "Console: Clear",
    "Options: Open Settings", "Help: Keyboard Shortcuts",
  ]) assert(js.includes(name), `command ${name}`);
  assert(js.includes("PREFERENCES.uiTheme") && js.includes("PREFERENCES.editorTheme"), "every theme is a command");
  assert(js.includes("data-settings-target"), "every Options page is a command");
  assert(js.includes("for (const c of commands)"), "pre-registered cmd() commands included");
});

Deno.test("find in files reuses bounded search quietly; find in chat jumps", async () => {
  const js = await read("ui/command-palette.js");
  const analyze = await read("ui/workspace-analyze.js");
  assert(js.includes("wiWorkspaceFind") && js.includes("quiet: true") && js.includes("onRows"), "palette uses workspace search");
  assert(analyze.includes("opts?.quiet") && analyze.includes("opts?.onRows?.(rows, summary)"), "quiet/onRows support");
  assert(js.includes("conv.messages") && js.includes("pal-flash") && js.includes("scrollIntoView"), "chat find jumps + flashes");
  assert(js.includes("wspEdit(r.loc.path"), "file result opens at line");
});

Deno.test("wsp-ready-fab removed everywhere", async () => {
  for (const p of ["index.html", "ui/workspace.css", "ui/cli.css", "ui/workspace-kit.js", "ui/workspace-kit-status.js", "ui/workspace-kit-wiring.js"]) {
    const t = await read(p);
    assert(!t.includes("wsp-ready-fab") && !t.includes("fabShow") && !t.includes("fabHide"), `fab gone from ${p}`);
  }
});

Deno.test("viewport device buttons visible and scale to fit", async () => {
  const css = await read("ui/workspace.css");
  const layout = await read("ui/workspace-layout.js");
  assert(!css.includes(".wsp-devices { display: none"), "device buttons not hidden on desktop");
  assert(css.includes(".wsp-devices button[aria-pressed=\"true\"]"), "pressed state styled");
  assert(css.includes("#wsp-vp { display: none !important; }"), "duplicate select hidden");
  assert(layout.includes("avail > 0 && vp > avail"), "scales whenever viewport wider than stage");
  assert(!layout.includes("wspIsMobile() && vp > avail"), "not mobile-only scaling");
  assert(css.includes("translateX(-50%) scale(var(--vp-scale"), "scaled frame centered");
});

Deno.test("split layout works at all widths", async () => {
  const ed = await read("ui/workspace-editor.js");
  const css = await read("ui/workspace.css");
  assert(ed.includes('function wspPaneMode() { return $("#wsp-layout")?.value || "tab"; }'), "no mobile tab forcing");
  assert(ed.includes("const mobileCode = !split &&"), "split shows both panes on mobile");
  assert(css.includes(".wsp-main.mode-vertical .wsp-panes { display: flex !important; flex-direction: row; }"), "mobile vertical split");
  assert(css.includes(".wsp-main.mode-horizontal .wsp-panes { display: flex !important; flex-direction: column; }"), "mobile horizontal split");
  assert(css.includes(':not([data-mtab="code"]) #wsp-subbar'), "subbar reachable from code tab");
  assert(!ed.includes('$("#wsp-layout").value = "tab"'), "Code/Preview no longer kills split");
});
