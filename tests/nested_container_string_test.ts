import { parseToolArguments, getTool, executeTool } from "../tools.ts";
function assert(ok: unknown, message = "assertion failed"): asserts ok { if (!ok) throw new Error(message); }
const schema = getTool("fs_patch")!.parameters;
Deno.test("nested edits decode raw JSON string controls without altering code or backslashes", async () => {
  const caps = { namespace: `nested-edits-${crypto.randomUUID()}` };
  const old = 'const x = "a,b";\n\t// old\r\n';
  const replacement = 'const x = "c,d";\n\t// path C:\\temp\\new\r\n';
  assert((await executeTool("fs_write", {path:"app.js",content:old}, {caps})).ok);
  // A provider emits literal LF/CR/tab inside nested JSON quoted values.
  const edits = JSON.stringify([{old,new:replacement}]).replace(/(?<!\\)\\([nrt])/g, (_, c) => (c === "n" ? "\n" : c === "r" ? "\r" : "\t"));
  const parsed = parseToolArguments(JSON.stringify({path:"app.js",edits}),schema);
  assert(parsed.ok, JSON.stringify(parsed));
  const items = (parsed.value as any).edits;
  assert(items.length === 1 && items[0].old === old && items[0].new === replacement,JSON.stringify(items));
  const result = await executeTool("fs_patch", {path:"app.js",edits}, {caps});
  assert(result.ok,JSON.stringify(result));
  const read = await executeTool("fs_read", {path:"app.js"}, {caps});
  assert(read.ok && (read.result as any).content === replacement,JSON.stringify(read));
});
Deno.test("malformed nested containers are rejected intact rather than split at code commas", () => {
  for (const edits of ['[{"old":"a,b","new":"unterminated', '[{"old":"a,b","new":"c"} BROKEN]', '```json\n[{"old":"a,b"}\n```']) {
    const parsed = parseToolArguments({path:"app.js",edits},schema);
    assert(!parsed.ok,JSON.stringify(parsed));
    assert(!Array.isArray((parsed.value as any)?.edits),"must not fabricate string entries");
    assert(parsed.issues.some(issue => issue.path === "/edits"),JSON.stringify(parsed));
  }
});
