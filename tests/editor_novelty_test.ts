// Editor Novelty button: increases novelty of the open file's content
// (or selection) via one chat request, saving a dirty buffer first and
// preserving any composer draft.
function assert(ok: unknown, msg = "assertion failed"): asserts ok {
  if (!ok) throw new Error(msg);
}
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

async function loadNovelty(opts: {
  editing?: string | null;
  dirty?: boolean;
  saveClearsDirty?: boolean;
  editorValue?: string;
  sel?: [number, number];
  draft?: string;
} = {}) {
  const src = await Deno.readTextFile(new URL("../ui/editor-novelty.js", import.meta.url));
  const els: Record<string, any> = {
    "#wsp-novelty": { disabled: false, addEventListener: (_t: string, fn: any) => { els.click = fn; } },
    "#wi-ed": {
      value: opts.editorValue ?? "line one\nline two\nline three\n",
      selectionStart: opts.sel?.[0] ?? 0,
      selectionEnd: opts.sel?.[1] ?? 0,
    },
    "#cinput": { value: opts.draft ?? "" },
  };
  const calls: any[] = [];
  const wsp: any = { editing: opts.editing === undefined ? "ui/app.js" : opts.editing, dirty: Boolean(opts.dirty) };
  const fn = new Function("$", "wsp", "toast", "sendChat", "wspSaveFile", "autosize", `
    ${src}
    return { increaseFileNovelty, noveltyPrompt };
  `);
  const api = fn(
    (s: string) => els[s] ?? null,
    wsp,
    (msg: string, bad?: boolean) => calls.push({ toast: msg, bad }),
    async () => { calls.push({ sent: els["#cinput"].value }); els["#cinput"].value = ""; },
    async () => { calls.push({ saved: true }); if (opts.saveClearsDirty !== false) wsp.dirty = false; },
    () => {},
  );
  return { api, els, calls, wsp };
}

test("novelty: button sends novelty rewrite for open file, draft preserved", async () => {
  const { api, els, calls } = await loadNovelty({ draft: "my draft" });
  await api.increaseFileNovelty();
  const sent = calls.find((c) => c.sent)?.sent ?? "";
  assert(sent.includes("Increase the novelty of the content of `ui/app.js`"), "names open file");
  assert(sent.includes("Preserve behavior, public API"), "behavior preserved");
  assert(sent.includes("not blank black/white"), "visual verification required");
  assert(els["#cinput"].value === "my draft", "composer draft restored");
  assert(els["#wsp-novelty"].disabled === false, "button re-enabled");
});

test("novelty: selection scopes the rewrite to its line range", async () => {
  const value = "line one\nline two\nline three\n";
  const { api, calls } = await loadNovelty({ editorValue: value, sel: [9, 17] });
  await api.increaseFileNovelty();
  const sent = calls.find((c) => c.sent)?.sent ?? "";
  assert(sent.includes("selected content (lines 2-2) of `ui/app.js`"), `selection scoped: ${sent.split("\n")[0]}`);
});

test("novelty: dirty buffer saves first; failed save aborts; no file toasts", async () => {
  const dirty = await loadNovelty({ dirty: true });
  await dirty.api.increaseFileNovelty();
  assert(dirty.calls[0]?.saved, "dirty file saved before send");
  assert(dirty.calls.some((c) => c.sent), "sent after save");

  const stuck = await loadNovelty({ dirty: true, saveClearsDirty: false });
  await stuck.api.increaseFileNovelty();
  assert(!stuck.calls.some((c) => c.sent), "no send when save did not clear dirty");
  assert(stuck.calls.some((c) => c.toast?.includes("save the file first")), "explains abort");

  const none = await loadNovelty({ editing: null });
  await none.api.increaseFileNovelty();
  assert(!none.calls.some((c) => c.sent), "no send without open file");
  assert(none.calls.some((c) => c.toast?.includes("open a file first")), "explains no file");
});

test("novelty: button present in workspace subbar and script loaded", async () => {
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  assert(html.includes('id="wsp-novelty"'), "Novelty button in subbar");
  assert(html.includes("<span>Novelty</span>"), "button labelled Novelty");
  assert(html.includes('/ui/editor-novelty.js'), "novelty script loaded");
  assert(html.includes('/ui/chat-queue-tasks.js'), "queue-tasks script loaded");
});
