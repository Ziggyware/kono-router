import { executeOwnedToolCalls } from "../routes/chat-dispatch.ts";
import { argsKind, detectToolSweep, guardCheck, guardFor, guardRecord } from "../tool-plane/guard.ts";
import { updateRuntimeSettings, runtimeSettingsSnapshot } from "../engine/runtime-settings.ts";
function assert(ok: unknown, message = "assertion failed"): asserts ok { if (!ok) throw new Error(message); }

const SWEEP = [
  { name: "calculate", arguments: { expression: "2 + 2" } },
  { name: "text", arguments: { op: "upper", text: "test" } },
  { name: "memory_recall", arguments: { query: "test" } },
  { name: "rag_search", arguments: { query: "test" } },
  { name: "web_search", arguments: { query: "hello world" } },
  { name: "time", arguments: {} },
  { name: "crypto", arguments: { op: "hash", text: "hello" } },
];

Deno.test("argsKind separates throwaway arguments from real ones", () => {
  assert(argsKind({}) === "empty");
  assert(argsKind(undefined) === "empty");
  assert(argsKind({ query: "test" }) === "placeholder");
  assert(argsKind({ expression: "2 + 2" }) === "placeholder");
  assert(argsKind('{"text":"hello"}') === "placeholder");
  assert(argsKind({ op: "hash", text: "hello" }) === "placeholder");
  assert(argsKind({ path: "src/main.ts" }) === "real");
  assert(argsKind({ query: "how do I debounce a websocket reconnect" }) === "real");
  assert(argsKind({ url: "https://developer.mozilla.org/en-US/docs/Web/API/WebGL2RenderingContext" }) === "real");
  assert(argsKind({ url: "https://example.com" }) === "placeholder");
  assert(argsKind({ offset: 3, limit: 20 }) === "real");
});

Deno.test("detectToolSweep flags a smoke-test round but not ordinary parallel work", () => {
  const v = detectToolSweep(SWEEP, 6);
  assert(v.sweep && v.tools.length === 7, "smoke-test battery must be flagged");
  assert(!detectToolSweep(SWEEP, 0).sweep, "0 disables the check");
  assert(!detectToolSweep(SWEEP.slice(0, 5), 6).sweep, "fewer than min distinct tools is not a sweep");
  const real = [
    { name: "fs_read", arguments: { path: "src/a.ts" } },
    { name: "fs_read", arguments: { path: "src/b.ts" } },
    { name: "fs_grep", arguments: { pattern: "renderFrame", path: "src" } },
    { name: "web_search", arguments: { query: "WebGL2 instanced rendering uniform buffer layout" } },
    { name: "rag_search", arguments: { query: "camera projection matrix conventions" } },
    { name: "memory_recall", arguments: { query: "user prefers dark theme" } },
    { name: "fs_list", arguments: {} },
  ];
  assert(!detectToolSweep(real, 6).sweep, "real parallel reads must pass");
  // Many empty-argument observers alone are not enough: needs explicit placeholders too.
  const empties = ["ws_check", "app_debug", "app_test", "ws_checkpoint_list", "fs_list", "task"].map((name) => ({ name, arguments: {} }));
  assert(!detectToolSweep(empties, 6).sweep);
});

Deno.test("guard replays an identical lookup until something mutates", () => {
  const guard = guardFor(new AbortController().signal);
  const exec = { ok: true as const, tool: "web_search", result: { hits: 1 }, ms: 5 } as never;
  const args = { query: "gl.drawArraysInstanced" };
  assert(guardCheck(guard, "web_search", args, false).decision === "run");
  guardRecord(guard, "web_search", args, exec, { stateful: false });
  const again = guardCheck(guard, "web_search", { query: "gl.drawArraysInstanced" }, false);
  assert(again.decision === "replay" && again.decision === "replay" && again.unchanged, "identical lookup replays");
  assert(guardCheck(guard, "web_search", { query: "other" }, false).decision === "run", "different args run");
  guardRecord(guard, "fs_write", { path: "a" }, { ok: true, tool: "fs_write", result: {}, ms: 1 } as never, { stateful: true });
  assert(guardCheck(guard, "web_search", args, false).decision === "run", "a mutation re-arms the lookup");
});

Deno.test("a smoke-test round is refused without running anything; a second one ends the loop", async () => {
  const caps = { namespace: "sweep-" + crypto.randomUUID() };
  const signal = new AbortController().signal;
  const calls = () => SWEEP.map((c, i) => ({ id: `c${i}-${crypto.randomUUID()}`, ...c }));
  const first = await executeOwnedToolCalls(calls(), { caps, signal });
  assert(first.executed.length === SWEEP.length && first.executed.every((e) => !e.ok && e.code === "SWEEP_REFUSED"), "every call refused");
  assert(String(first.messages[0].content).includes("SWEEP_REFUSED"));
  assert(!first.readLoop, "first sweep only warns");
  const second = await executeOwnedToolCalls(calls(), { caps, signal });
  assert(second.readLoop && /unrelated tools|probing tools/.test(second.loopNote ?? ""), "second sweep stops the loop");
  // A fresh request is not penalised.
  const fresh = await executeOwnedToolCalls(calls(), { caps, signal: new AbortController().signal });
  assert(!fresh.readLoop);
});

Deno.test("rounds that execute nothing new end the loop after the idle limit", async () => {
  const caps = { namespace: "idle-" + crypto.randomUUID() };
  const signal = new AbortController().signal;
  const call = () => executeOwnedToolCalls([{ id: crypto.randomUUID(), name: "calculate", arguments: { expression: "17 * 3" } }], { caps, signal });
  const key = "KONO_TOOL_IDLE_ROUNDS";
  const update = (value: number | null) => updateRuntimeSettings({ revision: runtimeSettingsSnapshot().revision, values: { [key]: value } });
  try {
    update(3);
    const a = await call();
    assert(a.executed[0].ok && !a.readLoop, "first call executes");
    assert(!(await call()).readLoop, "replay 1");
    assert(!(await call()).readLoop, "replay 2");
    const stop = await call();
    assert(stop.readLoop && /changed nothing/.test(stop.loopNote ?? ""), "third idle round stops the loop");
    update(0);
    assert(!(await call()).readLoop, "0 disables the idle limit");
  } finally { update(null); }
});

// ---- browser side: an unchanged conversation is never PUT twice ----
import { readUiBundle } from "./ui_src.ts";
Deno.test("conversation save skips a PUT whose messages the server already has", async () => {
  const source = await readUiBundle("ui/chat-persistence.js");
  const start = source.indexOf("const convPutQueues = new Map();");
  const end = source.indexOf("function scheduleConvRetry", start);
  assert(start > 0 && end > start, "putConv code not found");
  const make = new Function(`
    let convServerOk = null, convSaveError = "", puts = 0, failNext = false;
    const sessionId = () => "s", apiBase = () => "", headers = () => ({}), noteSaveState = () => {}, netNote = String;
    const konoResponseDiag = () => new Error("bad");
    const fetch = async () => { puts++; if (failNext) { failNext = false; throw new Error("net"); } return { ok: true }; };
    const scheduleConvRetry = () => {};
    ${source.slice(start, end)}
    return { putConv, puts: () => puts, stats: convPutStats, failNext: () => failNext = true };
  `) as () => { putConv: (c: unknown, k?: boolean, s?: string) => Promise<void>; puts: () => number; stats: { sent: number; skipped: number }; failNext: () => void };
  const t = make();
  const a = { savedAt: 1, messages: [{ role: "user", content: "hi" }] };
  await t.putConv(a);
  await t.putConv({ ...a, savedAt: 2 });            // same messages, newer timestamp
  await t.putConv({ ...a, savedAt: 3 }, true);      // pagehide flush with nothing new
  assert(t.puts() === 1 && t.stats.skipped === 2, `identical content uploads once (puts=${t.puts()})`);
  await t.putConv({ savedAt: 4, messages: [...a.messages, { role: "assistant", content: "yo" }] });
  assert(t.puts() === 2, "changed content uploads");
});
