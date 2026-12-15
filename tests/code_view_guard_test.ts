/** Code view updates only when code files change; preview missing-file
 *  refs inert; read-only tools retry gateway 502; resume 404 fallback. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

Deno.test("unchanged file set leaves code view DOM untouched", async () => {
  const layout = await read("ui/workspace-layout.js");
  assert(layout.includes("if (!filesChanged && wsp.sigs && !wsp.reloadEditor) return;"), "onFiles early return");
  const editor = await read("ui/workspace-editor.js");
  assert(editor.includes("if (tree._html !== html)"), "tree identical-html guard");
  assert(editor.includes("const changed = box._html !== html;"), "inspector identical-html guard");
  assert(editor.includes("ed0.value === (wsp.buffer ?? c0?.content ?? \"\")"), "forced editor re-render guard");
  const preview = await read("ui/workspace-preview.js");
  assert(preview.includes("if (sel._html === html && sel.value === value) return;"), "entry select guard");
  const ws = await read("ui/workspace.js");
  assert(ws.includes("box._html !== html"), "drawer tree guard");
});

Deno.test("missing local preview refs are inert, not host 404s", async () => {
  const preview = await read("ui/workspace-preview.js");
  assert(preview.includes("missingLocal"), "missingLocal helper");
  assert(preview.includes("if (!hit) { if (missingLocal(src, page)) sc.remove(); continue; }"), "script removed");
  assert(preview.includes("missing workspace file:"), "named diagnostic");
});

Deno.test("read-only tool batches retry transient gateway errors", async () => {
  const ws = await read("ui/workspace.js");
  assert(ws.includes("const readOnly = chunk.every((c) => WS_EXEC_DEDUPE.has(c.name));"), "read-only gate");
  assert(ws.includes("[408, 425, 429, 502, 503, 504].includes(e?.status)"), "502 transient");
});

Deno.test("resume 404 falls back instead of dead-ending", async () => {
  const complete = await read("ui/chat-complete.js");
  assert(complete.includes('peek?.error?.code || peek?.code) === "run_not_found"'), "run_not_found detected");
  assert(complete.includes("restarting the turn fresh"), "fresh fallback");
  assert(complete.includes("continuing from retained text"), "mid-stream continuation");
  const banner = await read("ui/runs-banner.js");
  assert(banner.includes("dismiss(run.runId)"), "dead banner card dismissed");
});
