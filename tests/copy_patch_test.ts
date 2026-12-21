// Turn-level copy (user 2026-12-21): the closing assistant message of each
// user turn carries "Copy patch · N files · M updates" (every patch since
// the user's message) and "Copy response" (the whole response with thinking
// left out). These contracts pin the aggregation, the once-per-turn
// placement, and the labels.
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message} expected ${e}, got ${a}`);
}
const read = (p: string) => Deno.readTextFile(new URL(`../${p}`, import.meta.url));

const textOf = (c: unknown) => typeof c === "string" ? c : "";

function loadAggregates() {
  return Deno.readTextFile(new URL("../ui/chat-render.js", import.meta.url)).then((src) => {
    const start = src.indexOf("function turnPatchList(");
    const end = src.indexOf("// NOTE: paint()'s error-block helpers", start);
    assert(start > 0 && end > start, "aggregate helpers sit between paint() and renderThread()");
    const fn = new Function(
      "textOf",
      `${src.slice(start, end)}; return { turnPatchList, turnPatchText, turnResponseText };`,
    );
    return fn(textOf) as {
      turnPatchList: (m: unknown[], upTo: number) => Array<{ path: string; diff: string }>;
      turnPatchText: (p: Array<{ path: string; diff: string }>) => string;
      turnResponseText: (m: unknown[], upTo: number) => string;
    };
  });
}

Deno.test("turn copy: patches aggregate since the last user message, once, with file/update counts in the label", async () => {
  const src = await read("ui/chat-render.js");
  // The closing message of a turn (next is user, or end of thread) is the
  // only one that carries the aggregate — the send text and every earlier
  // block already show their own patch exactly once.
  assert(src.includes('if (i === conv.messages.length - 1 || conv.messages[i + 1]?.role === "user")'), "aggregate rides the closing message only");
  assert(src.includes("Copy patch · ${files} file${files === 1 ? \"\" : \"s\"} · ${turnPatches.length} update${turnPatches.length === 1 ? \"\" : \"s\"}"), "label shows how many files and updates the patch carries");
  assert(src.includes('data-act="copy-patch-all"'), "aggregate patch button present");
  assert(src.includes('data-act="copy-response"'), "copy response button present");
  assert(src.includes("without thinking"), "response copy excludes thinking");
  assert(src.includes("else if (b.dataset.act === \"copy-patch-all\")"), "click handler wired");
  assert(src.includes("else if (b.dataset.act === \"copy-response\")"), "response handler wired");
});

Deno.test("turn copy: aggregation collects every patch and only assistant text", async () => {
  const api = await loadAggregates();
  const messages = [
    { role: "user", content: "build it" },
    { role: "assistant", content: "working" },
    { role: "tool", name: "fs_write", content: JSON.stringify({ path: "a.js", diff: "@@ -1 +1 @@\n-x\n+y\n" }) },
    { role: "assistant", content: "thinking noise…" },
    { role: "tool", name: "fs_patch", content: JSON.stringify({ path: "b.js", diff: "--- a/b.js\n+++ b/b.js\n@@ -2 +2 @@\n-1\n+2\n" }) },
    { role: "tool", name: "fs_read", content: JSON.stringify({ ok: true, bytes: 3 }) },
    { role: "assistant", content: "done — both files updated" },
    { role: "user", content: "next" },
    { role: "assistant", content: "later turn" },
    { role: "tool", name: "fs_write", content: JSON.stringify({ path: "c.js", diff: "diff --git a/c.js b/c.js\n" }) },
    { role: "assistant", content: "later done" },
  ];
  // Turn 1 (closing = index 6): two patches, two files.
  const p1 = api.turnPatchList(messages, 6);
  eq(p1.length, 2, "both patches of the turn collected");
  eq([...new Set(p1.map((p) => p.path))].sort(), ["a.js", "b.js"], "files are the patched paths");
  const text = api.turnPatchText(p1);
  assert(text.includes("@@ -1 +1 @@"), "raw hunk present");
  assert(text.includes("--- a/a.js"), "hunk without headers gains a file header");
  assert(text.includes("--- a/b.js\n+++ b/b.js"), "server diff keeps its own header");
  // Response text: assistant prose only — tool traffic and nothing else.
  eq(api.turnResponseText(messages, 6), "working\n\nthinking noise…\n\ndone — both files updated", "assistant text since the user message, in order");
  // Turn 2 starts after the second user message: its own aggregate.
  const p2 = api.turnPatchList(messages, 10);
  eq(p2.length, 1, "the next turn sees only its own patches");
  eq(p2[0].path, "c.js", "nothing leaks across the user boundary");
  eq(api.turnResponseText(messages, 10), "later turn\n\nlater done", "response copy is per-turn too");
});

Deno.test("turn copy: empty turns render nothing extra", async () => {
  const api = await loadAggregates();
  eq(api.turnPatchList([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }], 1), [], "no patches, no aggregate");
  eq(api.turnResponseText([{ role: "user", content: "hi" }, { role: "assistant", content: "" }], 1), "", "empty content adds no button");
});
