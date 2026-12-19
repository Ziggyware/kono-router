// Task-board performance and multi-tasking.
//
// Performance: every task op works off ONE KV board scan — the op's `list`.
// The old code re-scanned the whole board per parent rollup, per response
// rollup, and per identity-claim attempt (up to 5 scans per add, 3 per
// update), and wrote the cascade/clear one key at a time. These tests count
// the board's store calls to keep the hot path honest.
//
// Multi-tasking: update/assign/cancel accept `ids` — one call advances up to
// 50 tasks with the completion gates enforced per task (successes land in
// updated[], failures in failed[]); list returns `ready`, the parallel queue
// of open tasks with no unmet dependencies.
// deno-lint-ignore-file no-explicit-any
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { store, type Store } from "../toolbox/store.ts";
import { setTaskBoardStoreForTests } from "../toolbox/task.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function assertEquals(actual: unknown, expected: unknown, msg = ""): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg} — expected ${e}, got ${a}`);
}
async function call(args: unknown, ns: string): Promise<any> {
  const exec = await executeTool("task", args, { caps: { namespace: ns } });
  if (!exec.ok) throw new Error(`task failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
const ns = () => "taskperf-" + crypto.randomUUID();

/** Wrap a store and count every KV call. */
function countingStore(inner: Store, counts: Record<string, number>): Store {
  const hit = (k: string) => {
    counts[k] = (counts[k] ?? 0) + 1;
  };
  return {
    get: (key: string[]) => (hit("get"), inner.get(key)),
    update: (key, change) => (hit("update"), inner.update(key, change)),
    put: (key, value, ttlMs) => (hit("put"), inner.put(key, value, ttlMs)),
    del: (key) => (hit("del"), inner.del(key)),
    getMany: (keys) => (hit("getMany"), inner.getMany(keys)),
    putMany: (entries) => (hit("putMany"), inner.putMany(entries)),
    delMany: (keys) => (hit("delMany"), inner.delMany(keys)),
    list: (prefix, opts) => (hit("list"), inner.list(prefix, opts)),
  } as Store;
}

Deno.test("perf: one board scan per task op (claims and rollups reuse the loaded board)", async () => {
  const n = ns();
  const counts: Record<string, number> = {};
  setTaskBoardStoreForTests((caps) => countingStore(store(caps), counts));
  try {
    const f = await call({ op: "add", title: "Perf feature", kind: "feature" }, n);
    assertEquals(f.children.length, 5, "feature children");
    for (let i = 0; i < 20; i++) await call({ op: "add", title: `Plain ${i}` }, n);
    // One board scan per add — the dedupe claim and feature rollups reuse
    // the op's snapshot instead of re-listing the KV namespace.
    assertEquals(counts.list, 21, `one scan per add (got ${counts.list})`);

    // And one scan per update, per list, per clear — the counts land in
    // the dedicated tests below; here the add path is the claim.
    await call({ op: "list" }, n);
    assertEquals(counts.list, 22, "list scans once");
  } finally {
    setTaskBoardStoreForTests(null);
  }
});

Deno.test("perf: update scans the board once (was 3: op, parent rollup, response rollup)", async () => {
  const n = ns();
  const counts: Record<string, number> = {};
  setTaskBoardStoreForTests((caps) => countingStore(store(caps), counts));
  try {
    const f = await call({ op: "add", title: "Rollup feature", kind: "feature", phases: ["scope", "implement", "test"] }, n);
    const base = counts.list;
    // Update a phase (parent rollup) and the feature itself (response rollup):
    // exactly one board scan each, no matter how many rollups follow.
    await call({ op: "update", id: f.children[0].id, status: "done", evidence: "scope notes in docs/scope.md" }, n);
    assertEquals(counts.list, base + 1, "phase update = 1 scan (parent rollup is in-memory)");
    await call({ op: "update", id: f.children[1].id, status: "active" }, n);
    await call({ op: "update", id: f.children[1].id, status: "done", evidence: "impl landed in src/x.ts (git sha abc123)" }, n);
    await call({ op: "update", id: f.children[2].id, status: "done", evidence: "deno test: 12 passed" }, n);
    assertEquals(counts.list, base + 4, "each phase update = 1 scan");
    const feat = await call({ op: "update", id: f.added.id, status: "done", evidence: "phases complete" }, n);
    assertEquals(counts.list, base + 5, "feature update = 1 scan despite response rollup");
    assertEquals(feat.updated.status, "done", "feature settles");
  } finally {
    setTaskBoardStoreForTests(null);
  }
});

Deno.test("perf: cancel cascades through putMany; clear deletes through delMany", async () => {
  const n = ns();
  const counts: Record<string, number> = {};
  setTaskBoardStoreForTests((caps) => countingStore(store(caps), counts));
  try {
    const f = await call({ op: "add", title: "Cascade feature", kind: "feature" }, n);
    const out = await call({ op: "cancel", id: f.added.id }, n);
    assertEquals(out.cancelled_children.length, 5, "all open phases cancelled");
    assertEquals(counts.list, 2, "add + cancel = two scans total");
    assert((counts.putMany ?? 0) >= 1, `cascade writes batch through putMany (got ${counts.putMany})`);
    assertEquals(counts.del ?? 0, 0, "cancel never deletes");
    await call({ op: "clear" }, n);
    assertEquals(counts.delMany, 1, "clear batches deletes through delMany");
    assertEquals(counts.del ?? 0, 0, "clear does not delete per-key");
  } finally {
    setTaskBoardStoreForTests(null);
  }
});

Deno.test("multi-tasking: ids settles many tasks in one call; gates fail per task, successes land", async () => {
  const n = ns();
  const dep = (await call({ op: "add", title: "Blocking dep" }, n)).added;
  const free = (await call({ op: "add", title: "Free task" }, n)).added;
  const gated = (await call({ op: "add", title: "Gated task", acceptance: ["something observed"] }, n)).added;
  const chained = (await call({ op: "add", title: "Chained task", depends_on: [dep.id] }, n)).added;

  // One call settles three: the free one passes, the evidence-gated one
  // (no evidence given) and the dependency-chained one fail per task.
  const out = await call({
    op: "update",
    ids: [free.id, gated.id, chained.id],
    status: "done",
  }, n);
  assertEquals(out.op, "update", "op echoed");
  assertEquals(out.updated.map((t: any) => t.id), [free.id], "only the free task settles");
  assertEquals(out.failed.map((f: any) => f.id).sort(), [chained.id, gated.id].sort(), "both blocked tasks reported");
  const byId = new Map<string, string>(out.failed.map((f: any) => [String(f.id), String(f.error)] as [string, string]));
  assert(String(byId.get(gated.id)).includes("acceptance evidence missing"), "gate error per task: " + byId.get(gated.id));
  assert(String(byId.get(chained.id)).includes("dependency not done"), "dependency error per task: " + byId.get(chained.id));
  assertEquals(out.updated[0].status, "done", "success shape is a full task");

  // Evidence shorthand in a batch records against every unverified criterion.
  const withEvidence = await call({ op: "update", ids: [gated.id], status: "done", evidence: "observed in run 7" }, n);
  assertEquals(withEvidence.updated.length, 1, "batch of one settles");
  assertEquals(withEvidence.failed, undefined, "no failures");
  assertEquals(withEvidence.updated[0].verification[0].evidence, "observed in run 7", "evidence recorded per task");

  // Unknown ids fail per task without sinking the batch.
  const mixed = await call({ op: "update", ids: ["zzz-not-a-task", free.id], priority: 2 }, n);
  assertEquals(mixed.updated.map((t: any) => t.id), [free.id], "known task still updated");
  assertEquals(mixed.failed[0].id, "zzz-not-a-task", "unknown id reported");
  assert(mixed.failed[0].error.includes("no task matches"), "unknown id error: " + mixed.failed[0].error);
});

Deno.test("multi-tasking: batch cancel cascades per feature and aggregates cancelled_children", async () => {
  const n = ns();
  const f = await call({ op: "add", title: "Batch cancel feature", kind: "feature", phases: ["scope", "implement"] }, n);
  const extra = (await call({ op: "add", title: "Batch cancel extra" }, n)).added;
  const out = await call({ op: "cancel", ids: [f.added.id, extra.id] }, n);
  assertEquals(out.updated.map((t: any) => t.id).sort(), [f.added.id, extra.id].sort(), "both cancelled in one call");
  assertEquals(out.cancelled_children.length, 2, "feature cascade aggregated across the batch");
  const listed = await call({ op: "list" }, n);
  assertEquals(listed.counts.cancelled, 4, "feature + 2 phases + extra all cancelled");
});

Deno.test("multi-tasking: batch assign activates pending tasks for concurrent agents", async () => {
  const n = ns();
  const a = (await call({ op: "add", title: "Assign A" }, n)).added;
  const b = (await call({ op: "add", title: "Assign B" }, n)).added;
  const out = await call({ op: "assign", ids: [a.id, b.id], assignee: "worker-1" }, n);
  assertEquals(out.updated.map((t: any) => t.status), ["active", "active"], "pending tasks activate on assign");
  assertEquals(out.updated.map((t: any) => t.assignee), ["worker-1", "worker-1"], "assignee applied to all");
  // Single-task fields are refused in batch mode.
  const exec = await executeTool("task", { op: "update", ids: [a.id, b.id], title: "nope" }, { caps: { namespace: n } });
  assert(!exec.ok && String(exec.error).includes("single-task rename"), "title refused in batch");
  const exec2 = await executeTool("task", { op: "update", ids: [a.id], id: b.id }, { caps: { namespace: n } });
  assert(!exec2.ok && String(exec2.error).includes("either id or ids"), "id+ids refused");
});

Deno.test("list: ready is the parallel queue — open tasks with no unmet dependencies", async () => {
  const n = ns();
  const root = (await call({ op: "add", title: "Root work", priority: 3 }, n)).added;
  await call({ op: "add", title: "Chained work", depends_on: [root.id], priority: 3 }, n);
  for (let i = 0; i < 12; i++) await call({ op: "add", title: `Free ${i}`, priority: 0 }, n);
  const out = await call({ op: "list" }, n);
  const readyIds = out.ready.map((t: any) => t.id);
  assert(readyIds.includes(root.id), "dependency-free root is ready");
  assert(!readyIds.includes(out.tasks.find((t: any) => t.title === "Chained work").id), "dep-chained task is not ready");
  assertEquals(readyIds.length, 10, "ready caps at the first 10 claimable tasks");
  assertEquals(out.ready_count, 13, "ready_count covers the whole queue");
  assert(out.ready[0].id === root.id, "highest priority first");
  assert(typeof out.ready[0].title === "string" && out.ready[0].title.length > 0, "ready entries carry titles");
});
