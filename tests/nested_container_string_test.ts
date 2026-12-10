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
Deno.test("near-JSON edits strings are parsed instead of rejected, prose or fenced", async () => {
  const caps = { namespace: `near-json-edits-${crypto.randomUUID()}` };
  assert((await executeTool("fs_write", {path:"app.js",content:"const value = 'before';\n"}, {caps})).ok);
  // Every one of these is a stringified `edits` a provider can hand over; none
  // of them is strict JSON, and all of them mean exactly one edit.
  const forms = [
    '[{"old":"before","new":"after"}]',            // valid JSON
    '[{"old":"after","new":"a2"}]',                // stays valid across rounds
    '[{"old":"a2","new":"a3"},]',                  // trailing comma
    "[{'old':'a3','new':'a4'}]",                   // single quotes
    '[{old:"a4",new:"a5"}]',                       // bare keys
    '[{"old":"a5",/* comment */"new":"a6"}]',      // comment
    'Here are the edits: [{"old":"a6","new":"a7"}]', // prose prefix
    '[{"old":"a7","new":"a8"}] hope this helps',   // prose suffix
    '[{\r\n"old":"a8",\r\n"new":"a9"\r\n}]',       // CRLF layout
    "```json\n[{\"old\":\"a9\",\"new\":\"done\"}]\n```", // fenced
  ];
  for (const edits of forms) {
    const parsed = parseToolArguments({path:"app.js",edits},schema);
    assert(parsed.ok,`${edits}: ${JSON.stringify(parsed.issues ?? parsed)}`);
    const items = (parsed.value as any).edits;
    assert(Array.isArray(items) && items.length === 1 && typeof items[0] === "object",`${edits}: ${JSON.stringify(items)}`);
    const result = await executeTool("fs_patch", {path:"app.js",edits}, {caps});
    assert(result.ok,`${edits}: ${JSON.stringify(result).slice(0,240)}`);
  }
  const read = await executeTool("fs_read", {path:"app.js"}, {caps});
  assert(read.ok && (read.result as any).content.includes("'done'"),`${JSON.stringify(read).slice(0,200)}`);
});
Deno.test("container decoding never invents an edit from a truncated or unbalanced payload", () => {
  for (const edits of [
    '[{"old":"a","new":"b"',                          // truncated
    '[{"old":"a","new":"b"} trace]',                  // unbalanced before close
    'edits: [{"old":"a","new":"unfinished',           // prose + truncated
    '[{"old":"a","new":"b"}] and [{"old":"c"}]',      // two containers are ambiguous
  ]) {
    const parsed = parseToolArguments({path:"app.js",edits},schema);
    assert(!parsed.ok,`${edits} must not be guessed into an edit: ${JSON.stringify(parsed)}`);
  }
});
