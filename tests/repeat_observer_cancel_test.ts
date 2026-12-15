// Repeat observer guard + user task cancellation.
// Run: deno test --allow-all tests/repeat_observer_cancel_test.ts
import { executeTool, isMutatingTool, registerTool, unregisterTool, type ToolExecutionOk } from "../tools.ts";
import { guardCheck, guardFor, guardRecord, MAX_PENDING_OBSERVER_RERUNS } from "../tool-plane/guard.ts";

function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

test("observer: settled repeat replays, pacing args ignored, mutation re-arms", () => {
  const ac = new AbortController();
  const guard = guardFor(ac.signal);
  const info = { observes: true, unchangedArgs: (a: Record<string, unknown>) => ({ static: a.static }) };
  const exec = { ok: true, tool: "app_debug", result: { ok: true }, ms: 1 } as never;
  assert(guardCheck(guard, "app_debug", { wait_ms: 100 }, info).decision === "run", "first runs");
  guardRecord(guard, "app_debug", { wait_ms: 100 }, exec, { stateful: false, tool: info });
  const again = guardCheck(guard, "app_debug", { wait_ms: 9000 }, info);
  assert(again.decision === "replay" && again.unchanged === true, `settled repeat replays: ${JSON.stringify(again)}`);
  // A read does not re-arm; a mutating success does.
  guardRecord(guard, "fs_read", { path: "x" }, exec, { stateful: isMutatingTool("fs_read") });
  assert(guardCheck(guard, "app_debug", {}, info).decision === "replay", "read must not re-arm");
  guardRecord(guard, "fs_write", { path: "x" }, exec, { stateful: isMutatingTool("fs_write") });
  assert(guardCheck(guard, "app_debug", {}, info).decision === "run", "mutation re-arms");
  assert(!isMutatingTool("ws_check") && !isMutatingTool("app_debug") && isMutatingTool("fs_write"), "mutating classification");
});

test("observer: pending result re-runs bounded times then replays", () => {
  const ac = new AbortController();
  const guard = guardFor(ac.signal);
  const info = { observes: true, observesSettled: () => false };
  const exec = { ok: true, tool: "app_debug", result: {}, ms: 1 } as never;
  for (let i = 0; i <= MAX_PENDING_OBSERVER_RERUNS; i++) {
    assert(guardCheck(guard, "app_debug", {}, info).decision === "run", `pending run ${i}`);
    guardRecord(guard, "app_debug", {}, exec, { stateful: false, tool: info });
  }
  assert(guardCheck(guard, "app_debug", {}, info).decision === "replay", "pending cap replays");
});

test("observer tool executes once through executeOwnedToolCalls", async () => {
  const { executeOwnedToolCalls } = await import("../routes/dispatch/guard.ts");
  let runs = 0;
  registerTool({
    name: "guard_observer_probe", kind: "compute", observes: true,
    unchangedArgs: () => ({}),
    description: "test-only observer",
    parameters: { type: "object", properties: { wait_ms: { type: "number" } }, additionalProperties: false },
    run: () => { runs++; return { ok: true, runs }; },
  });
  try {
    const ac = new AbortController();
    const call = (id: string, wait_ms: number) => ({ id, name: "guard_observer_probe", arguments: { wait_ms } });
    await executeOwnedToolCalls([call("o1", 1)], { signal: ac.signal });
    const r2 = await executeOwnedToolCalls([call("o2", 9999)], { signal: ac.signal });
    assert(runs === 1, `observer re-ran (runs=${runs})`);
    assert(String(r2.messages[0]?.content).includes("Nothing has changed"), "unchanged note appended");
  } finally { unregisterTool("guard_observer_probe"); }
});

test("task: user cancel is terminal and hidden from list/next", async () => {
  const caps = { namespace: `cancel_${crypto.randomUUID().slice(0, 8)}` };
  const run = async (args: unknown) => {
    const e = await executeTool("task", args, { caps });
    if (!e.ok) throw new Error(`${e.code} ${e.error}`);
    return (e as ToolExecutionOk).result as Record<string, any>; // deno-lint-ignore no-explicit-any
  };
  const added = await run({ op: "add", title: "cancel me", assignee: "lead" });
  const cancelled = await run({ op: "cancel", id: added.added.id });
  assert(cancelled.updated.status === "cancelled", JSON.stringify(cancelled));
  const board = await run({ op: "list" });
  assert(board.tasks.length === 0 && board.next === null && board.counts.cancelled === 1, JSON.stringify(board));
  const all = await run({ op: "list", include_done: true });
  assert(all.tasks[0].status === "cancelled", "cancelled visible with include_done");
});

test("ranking: key-access services first, best models first", async () => {
  const { preferKeyAccess } = await import("../engine/ranking.ts");
  const c = (providerId: string, modelId: string, smartScore: number) => ({ providerId, modelId, smartScore }) as never;
  const ranked = [c("free-a", "big", 0.99), c("groq", "best", 0.9), c("free-b", "mid", 0.8), c("groq", "second", 0.85), c("openai", "top", 0.95)];
  const out = preferKeyAccess(ranked, new Set(["groq", "openai"])) as Array<{ providerId: string; modelId: string }>;
  // Keyed tier leads (interleaved by provider, best first per provider),
  // keyless follows despite the higher raw score.
  assert(out[0].modelId === "best" && out[1].modelId === "top" && out[2].modelId === "second", JSON.stringify(out));
  assert(out[3].providerId === "free-a" && out[4].providerId === "free-b", JSON.stringify(out));
  assert(preferKeyAccess(ranked, new Set()) === ranked, "no key access = unchanged");
  // Free-tier models on a keyed provider rank after its paid models.
  const mixed = [c("openrouter", "openrouter/free", 0.99), c("openrouter", "anthropic/claude:free", 0.98),
    c("openrouter", "anthropic/claude", 0.9), c("free-a", "big", 0.95)];
  const mout = preferKeyAccess(mixed, new Set(["openrouter"])) as Array<{ modelId: string }>;
  assert(mout.map((x) => x.modelId).join(",") === "anthropic/claude,openrouter/free,anthropic/claude:free,big",
    JSON.stringify(mout));
});
