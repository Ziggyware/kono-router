import { readFile } from "node:fs/promises";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = "not equal") {
  if (actual !== expected) throw new Error(`${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
}

const kitSrc = await readFile("ui/workspace-kit-editor.js", "utf8");
const slice = kitSrc.slice(kitSrc.indexOf("// Replace the current selection"), kitSrc.indexOf("function kitFormatEditor()"));
const load = (preferences: unknown) => new Function(
  "preferences",
  "document",
  `${slice}; return { kitIndentUnit, kitIndent, kitAutoIndentEdit, jsonHasDuplicateKeys, wspFormatCode };`,
)(preferences, { execCommand: undefined }) as {
  kitIndentUnit: () => string;
  kitIndent: (ed: FakeEd, outdent?: boolean) => boolean;
  jsonHasDuplicateKeys: (src: string) => boolean;
  wspFormatCode: (code: string, lang?: string) => { code: string; error?: string };
};

interface FakeEd {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  focus: () => void;
  setSelectionRange: (a: number, b?: number) => void;
  setRangeText: (text: string, a: number, b: number, sel?: string) => void;
  dispatchEvent: () => boolean;
}
function fakeEd(value: string, s: number, e = s): FakeEd {
  const ed: FakeEd = {
    value,
    selectionStart: s,
    selectionEnd: e,
    focus() {},
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b ?? a; },
    setRangeText(text, a, b, sel) {
      this.value = this.value.slice(0, a) + text + this.value.slice(b);
      const caret = sel === "end" ? a + text.length : sel === "start" ? a : b;
      this.selectionStart = this.selectionEnd = caret;
    },
    dispatchEvent() { return true; },
  };
  return ed;
}

Deno.test("editor bugs: indent unit follows the tab-size preference", () => {
  eq(load(undefined).kitIndentUnit(), "  ", "default");
  eq(load({ editorTabSize: 4, editorAutoIndent: true, editorAutoPairs: true }).kitIndentUnit(), "    ", "4 spaces");
  assert(load({ editorTabSize: 99 }).kitIndentUnit().length === 8, "clamped to 8");
  const k = load({ editorTabSize: 4 });
  const ed = fakeEd("a\nb", 0, 3);
  assert(k.kitIndent(ed, false), "multi-line indent handled");
  eq(ed.value, "    a\n    b", "indent uses preference");
});

Deno.test("editor bugs: kitIndent excludes a line the selection only touches at column 0", () => {
  const k = load(undefined);
  const ed = fakeEd("a\nb\nc", 0, 2); // "a\n" — ends at start of line 2
  assert(k.kitIndent(ed, false));
  eq(ed.value, "  a\nb\nc", "line 2 untouched");
});

Deno.test("editor bugs: single-line outdent keeps a collapsed, shifted caret", () => {
  const k = load(undefined);
  const ed = fakeEd("    x = 1", 8);
  assert(k.kitIndent(ed, true));
  eq(ed.value, "  x = 1");
  eq(ed.selectionStart, 6, "caret shifted by removed indent");
  eq(ed.selectionEnd, 6, "caret stays collapsed (whole line was selected before)");
});

Deno.test("editor bugs: duplicate JSON keys are detected, formatting refuses to drop data", () => {
  const k = load(undefined);
  assert(k.jsonHasDuplicateKeys('{"a":1,"a":2}'), "top-level dup");
  assert(k.jsonHasDuplicateKeys('{"a":{"x":1},"b":2,"b":3}'), "dup after nested object value");
  assert(k.jsonHasDuplicateKeys('{"a":[1,{"x":1,"x":2}]}'), "nested dup");
  assert(!k.jsonHasDuplicateKeys('{"a":"} not a brace","b":1}'), "brace in string is not structure");
  assert(!k.jsonHasDuplicateKeys('{"a":1,"b":{"a":2}}'), "same key in different objects is fine");
  const dup = k.wspFormatCode('{"a":1,"a":2}', "json");
  assert(dup.error, "formatter reports duplicate keys");
  eq(dup.code, '{"a":1,"a":2}', "source left unchanged");
  eq(k.wspFormatCode('{"b":1,"a":2}', "json").code, '{\n  "b": 1,\n  "a": 2\n}\n', "normal JSON still formats");
  assert(k.wspFormatCode("{bad", "json").error, "invalid JSON still errors");
});

Deno.test("editor bugs: overlay geometry is pinned identically on all three layers", async () => {
  const css = await readFile("ui/editor.css", "utf8");
  const rule = css.match(/#wsp-ed textarea\.wi-ed, #wsp-ed pre\.wi-hl, #wsp-ed pre\.wi-line-mirror \{([^}]*)\}/);
  assert(rule, "geometry rule present");
  for (const decl of ["letter-spacing:var(--editor-letter-spacing, normal)", "font-variant-ligatures:none", "font-kerning:none", "text-rendering:auto", "font-family:var(--editor-font-family, var(--mono))", "font-weight:400", "font-style:normal", "padding:4px 4px", "box-sizing:border-box", "tab-size:var(--editor-tab-size, 2)"]) {
    assert(rule[1].includes(decl), `geometry rule pins ${decl}`);
  }
  // Caret alignment regressions: the highlight client box must reserve
  // the same scrollbar gutter as the textarea (else wrap columns and
  // max horizontal scroll diverge), and token spans must never change
  // advance width (hljs bold/italic shifted glyphs off the caret grid).
  assert(css.includes("#wsp-ed textarea.wi-ed, #wsp-ed pre.wi-hl { scrollbar-gutter:stable;"), "stable scrollbar gutter on both layers");
  assert(/#wsp-ed \.wi-hl span \{[^}]*font-weight:400 !important; font-style:normal !important;/.test(css), "token spans keep regular advance width");
  const ide = await readFile("ui/editor-ide.js", "utf8");
  assert(ide.includes('wrap.style.setProperty("--editor-font-size"'), "zoom drives the shared font-size variable");
  assert(!ide.includes("el.style.fontSize"), "zoom never sets per-layer inline font size");
  assert(ide.includes("editorGlyphXY(wrap, ed, offset)"), "extra carets positioned from glyph rects, not char math");
  const workspace = await readFile("ui/workspace.css", "utf8");
  assert(workspace.includes("#wsp-ed .wi-hl-wrap textarea.wi-ed"), "mobile font rules outrank the later semantic rule");
  assert(workspace.includes(".wi-hl-wrap.wrap .wi-hl { overflow-y: scroll; scrollbar-width: thin; }"), "wrap-mode highlight reserves the same scrollbar width");
  const adornJs = await readFile("ui/editor-adorn.js", "utf8");
  assert(adornJs.includes('highlightCode(ed.value, _lang) + " "'), "single-space sentinel, not an extra blank line");
  assert(!adornJs.includes("+ '\\n'"), "no trailing-newline sentinel remains");
});

Deno.test("editor bugs: brutalist overlay never paints the line mirror or italicizes tokens", async () => {
  const css = await readFile("ui/editor-brutalist.css", "utf8");
  // The mirror holds a full transparent copy of the text; coloring the
  // element (instead of its ::before numbers) paints that copy over the
  // code, and it sticks while the colored layer pans horizontally.
  for (const block of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = block[1].trim();
    if (selector.includes(".wi-line-mirror") && !selector.includes("::before")) {
      assert(!/(^|[;\s])color\s*:/.test(block[2]), `mirror rule must not set color: ${selector}`);
    }
    if (selector.includes(".hl-comm")) {
      assert(!block[2].includes("font-style"), "comments recede by color only, geometry stays identical");
    }
  }
  assert(css.includes("#wsp-ed .wi-line-row::before"), "gutter numbers colored via ::before");
});

Deno.test("editor bugs: no loaded stylesheet paints the line mirror (duplicate text overlay)", async () => {
  // Regression: cli.css grouped .wi-line-mirror with .wi-hl in the editor
  // theme rules, giving the mirror the editor fg/bg. The mirror holds a
  // full copy of the source, so it rendered as duplicate plain text over
  // the highlighted layer. Scan every stylesheet index.html loads.
  const index = await readFile("index.html", "utf8");
  const sheets = [...index.matchAll(/<link rel="stylesheet" href="\/ui\/([^"]+)">/g)].map((m) => m[1]);
  assert(sheets.length > 5, "loaded stylesheets discovered");
  for (const sheet of sheets) {
    const css = (await readFile(`ui/${sheet}`, "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const block of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = block[1].trim();
      if (!selector.includes(".wi-line-mirror") || selector.includes("::before")) continue;
      for (const decl of block[2].split(";")) {
        const m = decl.match(/^\s*(color|background(?:-color)?)\s*:\s*(.+?)\s*$/);
        if (m) assert(/^transparent\b/.test(m[2]), `${sheet}: mirror must stay transparent, got "${decl.trim()}" in ${selector}`);
      }
    }
  }
  const editorCss = await readFile("ui/editor.css", "utf8");
  assert(editorCss.includes("pre.wi-line-mirror { color:transparent !important; background:transparent !important; }"), "hard transparent guard present");
});

Deno.test("editor bugs: mirror updates incrementally and compensates scrollbar width", async () => {
  const src = await readFile("ui/workspace-editor.js", "utf8");
  const adornSrc = await readFile("ui/editor-adorn.js", "utf8");
  assert(adornSrc.includes("lines.length === rowEls.length"), "same-line-count patch path");
  assert(adornSrc.includes("hlBasePad"), "scrollbar compensation present");
  assert(src.includes("else wiFind();"), "Ctrl+F falls back when find UI is absent");
  assert(src.includes('dispatchEvent(new Event("scroll"))'), "wrap toggle resyncs overlay scroll");
  assert(src.includes("kitIndentUnit"), "Tab uses the preference indent unit");
});

Deno.test("editor bugs: completion measures caret with full typography and repositions on resize", async () => {
  const src = await readFile("ui/editor-completion.js", "utf8");
  assert(src.includes("'fontVariantLigatures'"), "ligatures copied to caret mirror");
  assert(src.includes("'textRendering'"), "text-rendering copied to caret mirror");
  assert(src.includes('document.execCommand("insertText"'), "accept preserves native undo");
  assert(src.includes("addEventListener?.('resize', onResize)"), "popup follows caret on resize");
  assert(src.includes("removeEventListener?.('resize', onResize)"), "resize listener cleaned up");
});

Deno.test("editor bugs: find reveals matches in wrap mode and replace-one actually replaces", async () => {
  const src = await readFile("ui/workspace-kit-editor-find.js", "utf8");
  assert(src.includes("row.getBoundingClientRect().top - ed.getBoundingClientRect().top"), "wrap-mode scroll uses mirror row geometry");
  assert(src.includes("padTop"), "scroll math accounts for padding-top");
  assert(!src.includes("run(1); return;"), "replace-one no longer jumps without replacing");
});

Deno.test("editor bugs: highlight layer self-heals, resize re-syncs transform", async () => {
  const adorn = await readFile("ui/editor-adorn.js", "utf8");
  assert(adorn.includes("code.textContent.startsWith(ed.value)"),
    "unchanged-source skip must verify visible copy carries the text");
  assert(adorn.includes("const onResize = () => { highlight(); syncHl(); redecorate(); };"),
    "resize/show must re-sync highlight transform, not only redecorate");
});

Deno.test("editor bugs: only source display affected by editor theme", async () => {
  const [contrast, cli, editor, vs] = await Promise.all([
    readFile("ui/contrast.css", "utf8"), readFile("ui/cli.css", "utf8"),
    readFile("ui/editor.css", "utf8"), readFile("ui/vs-studio.css", "utf8"),
  ]);
  assert(contrast.includes('#wsp-ed .wi-hl-wrap {'), "token remap scoped to source");
  assert(!contrast.includes(']) #wsp-ed {\n  --bg:var(--editor-bg'), "pane tokens not editor-remapped");
  assert(!cli.includes(":root[data-editor-theme] #wsp-ed .wi-acts"), "toolbar follows interface");
  assert(editor.includes("#wsp-ed { background-color:var(--ui-bg"), "pane chrome interface");
  assert(editor.includes("#wsp-ed .wi-hl-wrap, #wsp-ed .wi-hl"), "source pinned to editor palette");
  assert(vs.includes("--ed-chrome:var(--ui-surface"), "chrome tokens from interface");
  assert(!vs.includes("--ed-chrome:color-mix(in srgb,var(--editor-bg"), "chrome not editor-derived");
});

Deno.test("editor bugs: view-state never overrides editor, wrap highlight wraps", async () => {
  const vs = await readFile("ui/view-state.js", "utf8");
  assert(vs.includes('el.id !== "wi-ed"'), "editor excluded from dirty restore");
  assert(vs.split("saved.dirty && saved.value != null").length === 2,
    "exactly one dirty-restore block (duplicate negated the guard)");
  const css = await readFile("ui/editor.css", "utf8");
  assert(css.includes(".wi-hl-wrap.wrap .wi-hl code { width:auto"), "wrap highlight wraps");
  const we = await readFile("ui/workspace-editor.js", "utf8");
  assert(we.includes("guardAttach"), "optional editor layers guarded");
  assert(we.includes("pane._fetching"), "cache-miss blank editor refetches");
});

Deno.test("editor bugs: delete char no shift, no white-on-white selection", async () => {
  const [cli, adorn] = await Promise.all([readFile("ui/cli.css", "utf8"), readFile("ui/editor-adorn.js", "utf8")]);
  assert(cli.includes("textarea.wi-ed.hl::selection") && cli.includes("color:transparent !important"),
    "selection never paints white glyphs over light selection");
  assert(cli.includes("#wsp-ed .wi-hl span") && cli.includes("background-color:transparent !important"),
    "highlight spans carry no opaque background");
  assert(cli.includes("scrollbar-gutter:stable"), "stable scrollbar gutter, no sideways shift");
  assert(adorn.includes("if (width > gutter)"), "gutter monotonic: deleting chars/lines never shifts text");
  assert(adorn.includes('ed.addEventListener("input", highlight)'), "delete/backspace rehighlights same frame");
});

Deno.test("pending change markers: green add, red delete, split modify", async () => {
  const src = await readFile(new URL("../ui/editor-adorn.js", import.meta.url));
  const fn = src.slice(src.indexOf("function editorPendingChanges"), src.indexOf("globalThis.editorPendingChanges"));
  const editorPendingChanges = new Function(`${fn}; return editorPendingChanges;`)();
  const saved = "a\nb\nc\nd\ne";
  eq(editorPendingChanges(saved, saved).size, 0);
  eq(editorPendingChanges(saved, "a\nb\nNEW\nc\nd\ne").get(2), "add");
  eq(editorPendingChanges(saved, "a\nc\nd\ne").get(1), "del");
  eq(editorPendingChanges(saved, "a\nB2\nc\nd\ne").get(1), "mod");
  eq(editorPendingChanges(saved, "a\nb\nc\nd").get(3), "del");
  const css = await readFile(new URL("../ui/dashboard.css", import.meta.url));
  assert(css.includes('[data-change="add"]') && css.includes("#2ea043"), "green add marker");
  assert(css.includes('[data-change="del"]') && css.includes("#f85149"), "red delete marker");
});

Deno.test("erased empty editor restores instead of overwriting", async () => {
  const ed = await readFile(new URL("../ui/workspace-editor.js", import.meta.url), "utf8");
  const an = await readFile(new URL("../ui/workspace-analyze.js", import.meta.url), "utf8");
  assert(ed.includes("restore-erased"), "restore button for erased editor");
  assert(ed.includes("serverSize > 0"), "auto-refetch when empty over non-empty file");
  assert(an.includes("_emptySaveArmed"), "empty save over non-empty file requires second save");
});

Deno.test("editor update does not shift or blank text", async () => {
  const adorn = await readFile(new URL("../ui/editor-adorn.js", import.meta.url), "utf8");
  const editor = await readFile(new URL("../ui/workspace-editor.js", import.meta.url), "utf8");
  assert(adorn.includes("_gutterMax"), "gutter width monotonic across editor rebuilds");
  assert(editor.includes("Re-apply after paint"), "scroll/highlight re-synced after paint on update");
  assert(adorn.includes("code.textContent.startsWith(ed.value)"), "highlight self-heal verifies visible copy");
});
