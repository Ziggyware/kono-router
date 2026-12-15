// Production-gap regressions (Dec 2026 audit): chat validation, multi-
// conversation persistence races/bounds, SSE robustness, task board guards.
// deno-lint-ignore-file no-explicit-any
import { app } from "../main.ts";
import { executeTool } from "../tools.ts";

function assert(ok: unknown, msg = "assertion failed"): asserts ok {
  if (!ok) throw new Error(msg);
}
function eq(a: unknown, b: unknown, msg = "") {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const BASE = "https://router.test";
let seq = 0;
const session = () => `gap-test-${Date.now()}-${seq++}`;
function req(method: string, path: string, sess: string, body?: unknown): Request {
  return new Request(BASE + path, {
    method,
    headers: { "x-kono-session": sess, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
}
const errCode = (b: any) => typeof b?.error === "string" ? b.error : b?.error?.message ?? b?.error?.code;

test("gaps: malformed chat body is a 400, not a degraded 200", async () => {
  for (const body of ["null", "[]", '"hi"', "{not json", JSON.stringify({ messages: "nope" }), JSON.stringify({ messages: [] })]) {
    const res = await app.fetch(req("POST", "/v1/chat/completions", session(), body));
    eq(res.status, 400, `body ${body} status`);
    const b = await res.json();
    assert(String(errCode(b)).length > 0, `body ${body} carries an error`);
  }
});

test("gaps: conversation saved timestamp cannot poison the stale-save guard", async () => {
  const s = session();
  const future = await app.fetch(req("PUT", "/v1/conversations/current", s, { saved: Date.now() + 86_400_000, messages: [{ role: "user", content: "future" }] }));
  eq(future.status, 400, "far-future saved rejected");
  const neg = await app.fetch(req("PUT", "/v1/conversations/current", s, { saved: -5, messages: [] }));
  eq(neg.status, 400, "negative saved rejected");
  const ok = await app.fetch(req("PUT", "/v1/conversations/current", s, { saved: 2000, messages: [{ role: "user", content: "new" }] }));
  eq(ok.status, 200, "normal save after rejected poison");
  const stale = await app.fetch(req("PUT", "/v1/conversations/current", s, { saved: 1000, messages: [{ role: "user", content: "old" }] }));
  const staleBody = await stale.json();
  assert(staleBody.stale === true && staleBody.saved === 2000, `stale save reported honestly: ${JSON.stringify(staleBody)}`);
  const get = await app.fetch(req("GET", "/v1/conversations/current", s));
  assert((get.headers.get("cache-control") ?? "").includes("no-store"), "private conversation is no-store");
  eq((await get.json()).messages[0].content, "new", "newer copy kept");
});

test("gaps: conversation ids/titles bounded, nesting depth capped", async () => {
  const s = session();
  const badId = await app.fetch(req("POST", "/v1/conversations", s, { id: "../evil", title: "t", saved: 1, messages: [] }));
  eq(badId.status, 400, "path-like snapshot id rejected");
  const longTitle = await app.fetch(req("POST", "/v1/conversations", s, { id: "ok1", title: "x".repeat(5000), saved: 1, messages: [] }));
  eq(longTitle.status, 200, "long title accepted but bounded");
  const items = (await (await app.fetch(req("GET", "/v1/conversations", s))).json()).items;
  assert(items[0].title.length <= 200, `index title bounded, got ${items[0].title.length}`);
  let deep: any = { role: "user", content: "x" };
  for (let i = 0; i < 200; i++) deep = { role: "user", content: [deep] };
  const deepRes = await app.fetch(req("PUT", "/v1/conversations/current", s, { saved: 1, messages: [deep] }));
  eq(deepRes.status, 400, "deeply nested message rejected");
  const badGet = await app.fetch(req("GET", "/v1/conversations/" + "a".repeat(500), s));
  eq(badGet.status, 400, "oversized id on GET rejected");
});

test("gaps: concurrent snapshot creates all land in the index", async () => {
  const s = session();
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    app.fetch(req("POST", "/v1/conversations", s, { id: `conc-${i}`, title: `c${i}`, saved: 100 + i, messages: [{ role: "user", content: `m${i}` }] }))));
  assert(results.every((r) => r.status === 200), "all creates 200");
  const items = (await (await app.fetch(req("GET", "/v1/conversations", s))).json()).items;
  eq(items.length, 12, `index keeps every concurrent create, got ${items.map((e: any) => e.id).join(",")}`);
});

async function taskRun(args: unknown, caps: any): Promise<any> {
  const exec = await executeTool("task", args, { caps });
  if (!exec.ok) throw new Error(`task failed: ${(exec as any).code} ${(exec as any).error}`);
  return (exec as any).result;
}
const caps = (p: string) => ({ namespace: `${p}_${crypto.randomUUID().slice(0, 8)}` });

test("gaps: task board rejects impossible due dates and empty dependency refs", async () => {
  const c = caps("gapdue");
  const a = await taskRun({ op: "add", title: "base" }, c);
  for (const args of [
    { op: "add", title: "x", due: "2026-02-30" },
    { op: "add", title: "x", due: "tomorrow" },
    { op: "add", title: "x", depends_on: [""] },
    { op: "add", title: "x", depends_on: ["  "] },
  ]) {
    const exec = await executeTool("task", args, { caps: c });
    assert(!exec.ok, `rejected: ${JSON.stringify(args)}`);
  }
  const ok = await taskRun({ op: "add", title: "dated", due: "2027-01-15", depends_on: [a.added.id] }, c);
  assert(ok.added.due > 0, "valid due + dep accepted");
});

test("gaps: clearing done tasks never orphans a dependent", async () => {
  const c = caps("gapclear");
  const a = await taskRun({ op: "add", title: "prereq", status: "done" }, c);
  const b = await taskRun({ op: "add", title: "dependent", depends_on: [a.added.id] }, c);
  const cleared = await taskRun({ op: "clear", status: "done" }, c);
  assert(cleared.cleared === 0 && cleared.retained?.includes(a.added.id), `prereq retained: ${JSON.stringify(cleared)}`);
  const board = await taskRun({ op: "list", include_done: true }, c);
  assert(board.tasks.some((t: any) => t.id === a.added.id), "prereq still on board");
  await taskRun({ op: "update", id: b.added.id, status: "done" }, c);
  const cleared2 = await taskRun({ op: "clear", status: "done" }, c);
  eq(cleared2.cleared, 2, "both clear once dependent is done too");
});

test("gaps: task list output is bounded with an honest truncation flag", async () => {
  const c = caps("gaplist");
  for (let i = 0; i < 5; i++) await taskRun({ op: "add", title: `t${i}` }, c);
  const board = await taskRun({ op: "list", limit: 2 }, c);
  eq(board.tasks.length, 2, "limit honored");
  assert(board.truncated === true && board.total === 5, `truncation named: ${JSON.stringify(board)}`);
});

test("gaps: SSE parser handles CR boundaries, trailing block, and caps runaway buffers", async () => {
  const core = await Deno.readTextFile(new URL("../ui/core.js", import.meta.url));
  const start = core.indexOf("async function* sse(");
  assert(start > 0, "sse slice present");
  const fn = new Function(`${core.slice(start)}\nreturn sse;`);
  const sse = fn() as (res: Response, signal?: AbortSignal) => AsyncGenerator<any>;
  const collect = async (body: string) => {
    const out = [];
    for await (const f of sse(new Response(body))) out.push(f);
    return out;
  };
  eq((await collect("data: {\"a\":1}\r\rdata: [DONE]\r\r")).map((f: any) => f.data), ['{"a":1}', "[DONE]"], "CR-only boundaries");
  eq((await collect('data: {"a":2}\n')).map((f: any) => f.data), ['{"a":2}'], "trailing block at EOF flushed");
  eq((await collect("event: ping\nid: 7\ndata: x\n\n")).map((f: any) => [f.event, f.id, f.data]), [["ping", "7", "x"]], "event/id fields surfaced");
  let threw = false;
  try { await collect("data: " + "x".repeat(9 * 1024 * 1024)); } catch { threw = true; }
  assert(threw, "runaway frame buffer rejected instead of growing forever");
});

test("gaps: streamInto tolerates malformed frames and hostile tool-call indices", async () => {
  const src = await Deno.readTextFile(new URL("../ui/chat-stream.js", import.meta.url));
  const frames = [
    "not json at all",
    "null",
    JSON.stringify({ choices: [{ delta: { content: [{ type: "text", text: "hel" }, { type: "text", text: "lo" }] } }] }),
    JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1e9, id: "evil", function: { name: "x", arguments: "{}" } }, { index: 0, id: "c1", function: { name: "fs_read", arguments: { path: "a" } } }] } }] }),
    JSON.stringify({ choices: [{ delta: { content: 42, reasoning_content: { nope: true } }, finish_reason: "stop" }] }),
    "[DONE]",
  ];
  const sse = async function* () { for (const data of frames) yield { data, comment: "" }; };
  const fn = new Function("sse", "cleanErrorText", "hasRawHttpHeaders", "ChatDeadlineView", "errorFrameInfo", "konoRunFrame", "chatGeneration", "isActiveConv", "saveConv", "wspProbe", "WSP_TOUCH",
    `${src}\nreturn streamInto;`);
  const streamInto = fn(sse, (s: unknown) => String(s ?? ""), () => false, { routingLabel: () => "", record: () => {} }, () => ({}), () => null, 0, () => true, () => {}, () => {}, /$^/);
  const m: any = { role: "assistant", content: "" };
  const k: any = {};
  let appended = "";
  const ctx = {
    epoch: 0, live: () => true, cs: null, t0: 0,
    activity: {}, progress: () => {}, repaint: () => {},
    append: (t: string) => { appended += t; m.content += t; },
    signal: new AbortController().signal, streamSave: { at: Date.now() },
    degradedHeader: false, k, m,
  };
  const out = await streamInto(new Response(""), true, ctx);
  eq(out, null, "stream completes");
  eq(appended, "hello", "text parts joined, non-string content ignored");
  eq(m.tool_calls.length, 1, "hostile index dropped, sane call kept");
  eq(m.tool_calls[0].function.arguments, '{"path":"a"}', "object arguments stringified");
  assert(k.malformedFrames >= 2, "malformed frames counted");
});

test("gaps: task snapshot derivation bounds hostile ids/assignees/board size", async () => {
  const src = await Deno.readTextFile(new URL("../ui/chat-render-tasks.js", import.meta.url));
  const esc = (s: unknown) => String(s ?? "");
  const fn = new Function("esc", "toolRowsFor", `${src}\nreturn { deriveTaskSnapshot };`);
  const rows = [{
    name: "task", ok: true, request: JSON.stringify({ op: "list" }),
    response: JSON.stringify({ op: "list", tasks: [
      { id: "x".repeat(5000), title: "huge id", status: "active", assignee: "y".repeat(5000) },
      ...Array.from({ length: 400 }, (_, i) => ({ id: `t${i}`, title: `task ${i}`, status: "pending", assignee: "z".repeat(500) })),
    ] }),
  }];
  const api = fn(esc, () => rows);
  const tasks = api.deriveTaskSnapshot({ _m: {} }, 0);
  assert(tasks.length <= 50, "snapshot capped");
  assert(tasks.every((t: any) => t.id.length <= 200 && (t.assignee ?? "").length <= 80), "id/assignee bounded");
});
