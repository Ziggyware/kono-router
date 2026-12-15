function assert(ok: unknown, msg = "assertion failed"): asserts ok { if (!ok) throw new Error(msg); }
const read = (f: string) => Deno.readTextFile(new URL(`../${f}`, import.meta.url));

Deno.test("UI file reads page whole files, never line-capped fs_read", async () => {
  for (const f of ["ui/library.js", "ui/library-intel.js", "ui/workspace-layout.js", "ui/github-browser.js", "ui/github-linked.js", "ui/builder-brief.js", "ui/workspace-analyze.js"]) {
    const src = await read(f);
    assert(!src.includes('wsExec("fs_read"'), `${f} still line-capped reads`);
    assert(src.includes("wsReadFull"), `${f} must full-read`);
  }
  const io = await read("ui/improvement-io.js");
  assert(io.includes("byte_offset") && !io.includes("limit: 5000"), "improvement read byte-pages");
});

Deno.test("editor truncation caps removed; sticky scope configurable", async () => {
  for (const f of ["ui/editor-ctx-menu.js", "ui/workspace-kit-editor.js"]) assert(!(await read(f)).includes(".slice(0, 3500)"), f);
  assert(!(await read("ui/editor-ide.js")).includes("slice(0, 200000)"));
  const prefs = await read("ui/preferences.js");
  assert(prefs.includes("editorStickyScope:") && prefs.includes("editorStickyScopeMax:"));
  const ide = await read("ui/editor-ide.js");
  assert(ide.includes('stickyMode !== "off"') && ide.includes("editorStickyScopeMax"));
  const core = await read("ui/editor-ide-core.js");
  assert(core.includes("ideStickyScopes(src, topLine, maxScopes = 4)") && !core.includes(".trim().slice(0, 120)"));
});

Deno.test("file panels render whole content", async () => {
  const tl = await read("ui/chat-render-timeline.js");
  assert(!tl.includes("clipToolText(file.content"), "streaming file not clipped");
  assert(tl.includes("parsed.content"), "fs_read result whole");
  const persist = await read("ui/chat-persistence.js");
  assert(persist.includes("FILE_TOOL_NAMES") && persist.includes("262144"));
});
