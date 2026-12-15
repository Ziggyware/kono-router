import { isCodeDocument, normalizeCodeBytes, normalizeSmartQuotes } from "../toolbox/files/store.ts";

function assertEq(a: unknown, b: unknown, msg = "") {
  if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`);
}
const read = (f: string) => Deno.readTextFile(new URL(`../${f}`, import.meta.url));
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const enc = (s: string) => new TextEncoder().encode(s);

Deno.test("smart/angled quotes normalize to straight quotes", () => {
  assertEq(normalizeSmartQuotes("“a” „b‟ «c»"), '"a" "b" "c"');
  assertEq(normalizeSmartQuotes("‘a’ ‚b‛ ‹c› it’s"), "'a' 'b' 'c' it's");
  assertEq(normalizeSmartQuotes('const s = "plain";'), 'const s = "plain";');
});

Deno.test("code documents normalized on write, prose left alone", () => {
  for (const p of ["index.html", "app.ts", "a/b.js", "style.css", "data.json", "main.py", "Dockerfile", ".env"]) {
    assertEq(isCodeDocument(p), true, p);
    assertEq(dec(normalizeCodeBytes(p, enc("“x” ‘y’"))), '"x" \'y\'', p);
  }
  for (const p of ["README.md", "notes.txt"]) {
    assertEq(isCodeDocument(p), false, p);
    assertEq(dec(normalizeCodeBytes(p, enc("“x”"))), "“x”", p);
  }
  // Binary bytes pass through untouched.
  const bin = new Uint8Array([0xff, 0xfe, 0x00, 0x01]);
  assertEq(normalizeCodeBytes("index.html", bin), bin);
});

Deno.test("putFile is the normalization choke point; editor save matches", async () => {
  const store = await read("toolbox/files/store.ts");
  assertEq(store.includes("bytes = normalizeCodeBytes(path, bytes);"), true);
  const rules = await read("ui/editor-rules.js");
  assertEq(rules.includes("smart/angled quotes normalize"), true);
});

Deno.test("error list items align left", async () => {
  const css = await read("ui/vs-studio.css");
  assertEq(css.includes("#wsp-errlist .vs-err-head, #wsp-errlist .vs-err-row"), true);
  assertEq(css.includes("justify-content:start; justify-items:start;"), true);
  assertEq(css.includes("text-align:left;"), true);
});

Deno.test("editor highlight layer pinned, never white/blank", async () => {
  const css = await read("ui/editor.css");
  assertEq(css.includes("#wsp-ed, #wsp-ed .wi-hl-wrap, #wsp-ed .wi-hl, #wsp-ed .wi-gutter-bg"), true);
  assertEq(css.includes("background-color:var(--editor-bg,#0a1120) !important;"), true);
  assertEq(css.includes("#wsp-ed .wi-hl code, #wsp-ed .wi-hl span { background-color:transparent !important; }"), true);
  const adorn = await read("ui/editor-adorn.js");
  assertEq(adorn.includes("code.textContent = ed.value"), true, "highlight failure falls back to plain text");
  assertEq(adorn.includes("code.style.transform"), true, "highlight transform-synced like mirror");
  assertEq(adorn.includes("pre.scrollTop ="), false, "highlight pre never scrolls (blank lower tiles)");
});

Deno.test("repeated input types use customized custom control wrapper", async () => {
  const js = await read("ui/custom-control.js");
  for (const kind of ["select", "color", "checkbox", "number", "password", "range"]) {
    assertEq(js.includes(`kind === "${kind}"`), true, kind);
  }
  assertEq(js.includes("konoControlWrap"), true);
  const css = await read("ui/custom-control.css");
  for (const sel of [".kctl-chev", ".kctl-hex", ".kctl-track", ".kctl-number", ".kctl-eye"]) {
    assertEq(css.includes(sel), true, sel);
  }
  const index = await read("index.html");
  assertEq(index.includes("/ui/custom-control.js"), true);
  assertEq(index.includes("/ui/custom-control.css"), true);
  const prefs = await read("ui/preferences-view.js");
  assertEq(prefs.includes("konoControlWrap(input)"), true);
  assertEq(prefs.includes("konoControlSyncAll"), true);
});
