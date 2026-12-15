// deno-lint-ignore-file no-explicit-any
/**
 * Delete-file end-to-end + editor-theme/row-alignment regressions
 * (2026-12-14): backend fs_delete via the same executeTool path the UI's
 * wsExec uses, plus source wiring for the UI half (confirm dialog must not
 * eat the action, no silent returns, size right-aligned with unit-letter
 * spans, ⋯ at the row's right edge, editor palette on all editor surfaces).
 * Run: deno test --unstable-kv -A tests/workspace_delete_theme_rows_test.ts
 */
import { executeTool } from "../tools.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

Deno.test("fs_delete removes the file (UI wsExec path)", async () => {
  const ns = "del-test-" + crypto.randomUUID();
  const run = async (name: string, args: unknown) => {
    const r: any = await executeTool(name, args, { caps: { namespace: ns } });
    assert(r.ok, `${name} failed: ${r.code} ${r.error}`);
    return r.result;
  };
  await run("fs_write", { path: "gone.txt", content: "x" });
  await run("fs_write", { path: "keep.txt", content: "y" });
  const del = await run("fs_delete", { path: "gone.txt" });
  assert(del.deleted === 1, `deleted=${del.deleted}`);
  const list = await run("fs_list", {});
  const paths = list.files.map((f: any) => f.path);
  assert(!paths.includes("gone.txt"), "gone.txt still listed");
  assert(paths.includes("keep.txt"), "keep.txt wrongly removed");
});

Deno.test("delete UI wiring: no silent failure paths", async () => {
  const analyze = await read("ui/workspace-analyze.js");
  const del = analyze.slice(analyze.indexOf("function wspDelete"));
  assert(del.includes("wsExecMany(files.map") && del.includes('"fs_delete"'), "wspDelete must batch fs_delete via wsExecMany");
  assert(!del.slice(0, 900).includes('req("/v1/tools/execute"'), "raw batched req must be gone");
  assert(del.includes("nothing to delete"), "empty file set must toast, not return silently");
  assert(del.includes("deleted ${path}"), "success must toast");
  const chat = await read("ui/chat.js");
  const confirm = chat.slice(chat.indexOf("function confirmDialog"));
  assert(confirm.includes('d.returnValue = ""'), "stale returnValue must be reset");
  assert(confirm.includes('if (d.open) d.close("cancel")'), "open dialog must not make showModal throw");
  assert(confirm.includes('$("#dconfirm-ok").onclick'), "explicit ok handler required");
});

Deno.test("file rows: size right-aligned, unit spans, ⋯ at right edge", async () => {
  const editor = await read("ui/workspace-editor.js");
  assert(editor.includes("wspSizeHTML(r.f.bytes)"), "tree size must render unit spans");
  assert(editor.includes('sz-u sz-u-${unit.toLowerCase()}'), "unit span class per letter");
  const css = await read("ui/cli.css");
  assert(css.includes("#wsp-tree .tr .sz { margin-left:auto !important"), "size pushed right");
  assert(css.includes("text-align:right"), "size right-aligned");
  assert(css.includes("#wsp-tree .tr .tr-more { margin-left:2px !important; flex:none; }"), "⋯ pinned right");
  for (const [cls, color] of [["sz-u-b", "#8b949e"], ["sz-u-k", "#4b5563"], ["sz-u-m", "#f85149"]]) {
    assert(css.includes(`.${cls} { color:${color} !important; }`), `${cls} color ${color}`);
  }
});

Deno.test("editor theme applies only to source display", async () => {
  const css = await read("ui/cli.css");
  assert(css.includes(":root[data-editor-theme] #wsp-ed .wi-hl-wrap,"), "source surface rule");
  assert(!css.includes(":root[data-editor-theme] #wsp-ed .wi-acts"), "toolbar not editor-painted");
  assert(!css.includes(":root[data-editor-theme] #wsp-ed .wsp-symbar"), "symbol bar not editor-painted");
  assert(css.includes(".wi-hl-wrap"), "highlight wrap surface rule");
  assert(css.includes("background-color:var(--editor-bg"), "editor bg variable applied");
  assert(css.includes(':root[data-editor-theme="dracula"] :is(#wsp-ed, #thread)'), "dracula palette present");
  // Full decoupling: interface blanket rules exclude the editor subtree,
  // editor palette variables are scoped to #wsp-ed only.
  assert(css.includes("[class]:not(.wsp-ed):not(.wsp-ed *)"), "interface theme must not paint editor");
  assert(css.includes("textarea:not(.wsp-ed *)"), "interface controls rule must exclude editor");
  assert(css.includes(':root[data-editor-theme]:not([data-editor-theme="classic"]) #wsp-ed .wi-hl-wrap'), "editor vars scoped to source display");
});

Deno.test("selects: no vertical text clipping", async () => {
  const css = await read("ui/cli.css");
  assert(css.includes("select:not([multiple]) {"), "global select rule");
  assert(css.includes("min-height:32px"), "select min height");
  assert(css.includes("padding:4px 4px 4px 4px !important"), "select padding fits line box");
  assert(css.includes("line-height:1.35 !important"), "select line height");
});

Deno.test("palettes professional, send follows accent, settings docked", async () => {
  const css = await read("ui/cli.css");
  assert(!css.includes("--ui-surface:#ffffff"), "no pure white surface");
  assert(!css.includes("--ui-bg:#000000"), "no pure black bg");
  assert(css.includes('--ui-bg:#f1ede3'), "paper bg reworked");
  assert(css.includes("--ui-raised:"), "raised step present");
  assert(css.includes("#csend { background:var(--ui-accent)"), "send follows accent");
  assert(!css.includes("#csend { background:#22c55e"), "no hardcoded green send");
  assert(css.includes(".side { width:min(440px, 92vw) !important"), "settings docked narrow");
  assert(css.includes("backdrop-filter:none !important"), "scrim must not blur app");
});
