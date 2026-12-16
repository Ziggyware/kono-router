// Duplicate task prevention: one open task per normalized title across
// every creation path (task add, assignment tracking, file tasks),
// including concurrent creates. Terminal tasks never block fresh work.
// deno-lint-ignore-file no-explicit-any
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { ensureAssignedTask, ensureFileTask, loadBoardTasks, taskDedupeKey } from "../toolbox/task-board.ts";
import { store } from "../toolbox/store.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
async function run(name: string, args: unknown, ns: string): Promise<any> {
  const exec = await executeTool(name, args, { caps: { namespace: ns } });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
const ns = () => "taskdedupe-" + crypto.randomUUID();
const board = (n: string) => loadBoardTasks({ namespace: n } as any);

Deno.test("task add: re-adding an open title merges instead of duplicating", async () => {
  const n = ns();
  const first = await run("task", { op: "add", title: "Fix the parser", notes: "first", acceptance: ["tests pass"] }, n);
  const second = await run("task", { op: "add", title: "  fix   the parser. ", notes: "second", assignee: "builder", priority: 2 }, n);
  assert(!first.duplicate, "first create is not a duplicate");
  assert(second.duplicate === true && second.added.id === first.added.id, "second add returns existing task: " + JSON.stringify(second));
  const tasks = await board(n);
  assert(tasks.length === 1, "one task on board");
  assert(tasks[0].notes.includes("first") && tasks[0].notes.includes("second"), "notes merged");
  assert(tasks[0].assignee === "builder" && tasks[0].priority === 2, "assignee/priority merged");
  assert(tasks[0].acceptance?.includes("tests pass"), "acceptance kept");
});

Deno.test("task add: concurrent identical creates converge on one task", async () => {
  const n = ns();
  const results = await Promise.all(Array.from({ length: 8 }, () =>
    run("task", { op: "add", title: "Ship the thing", assignee: "builder" }, n)));
  const ids = new Set(results.map((r) => r.added.id));
  assert(ids.size === 1, "all creates returned same id: " + [...ids].join(","));
  assert(results.filter((r) => !r.duplicate).length === 1, "exactly one real create");
  assert((await board(n)).length === 1, "one task on board");
});

Deno.test("task add: terminal task does not block fresh work; done add settles open duplicate", async () => {
  const n = ns();
  const first = await run("task", { op: "add", title: "Recurring chore" }, n);
  await run("task", { op: "update", id: first.added.id, status: "done" }, n);
  const second = await run("task", { op: "add", title: "Recurring chore" }, n);
  assert(!second.duplicate && second.added.id !== first.added.id, "fresh task after done");
  const settled = await run("task", { op: "add", title: "recurring chore", status: "done" }, n);
  assert(settled.duplicate === true && settled.added.id === second.added.id && settled.added.status === "done",
    "done add settles the open task, no third record");
  assert((await board(n)).length === 2, "still two records total");
});

Deno.test("task update: rename/reopen into an existing open title is refused", async () => {
  const n = ns();
  await run("task", { op: "add", title: "Alpha work" }, n);
  const beta = await run("task", { op: "add", title: "Beta work" }, n);
  const renamed = await executeTool("task", { op: "update", id: beta.added.id, title: "alpha work" }, { caps: { namespace: n } });
  assert(!renamed.ok && /duplicate task already exists/.test(renamed.error), "rename clash refused: " + JSON.stringify(renamed));
  await run("task", { op: "update", id: beta.added.id, status: "done" }, n);
  const gamma = await run("task", { op: "add", title: "Beta work" }, n);
  assert(!gamma.duplicate, "fresh Beta after done");
  const reopened = await executeTool("task", { op: "update", id: beta.added.id, status: "pending" }, { caps: { namespace: n } });
  assert(!reopened.ok && /duplicate task already exists/.test(reopened.error), "reopen clash refused");
});

Deno.test("ensureAssignedTask: duplicate assignment reuses and activates the open task", async () => {
  const n = ns();
  const caps = { namespace: n } as any;
  const a = await ensureAssignedTask(caps, { title: "Verify team output", assignee: "reviewer", status: "pending" });
  const b = await ensureAssignedTask(caps, { title: "verify team output", assignee: "reviewer", status: "active" });
  assert(a.id === b.id && b.status === "active", "same task, activated");
  assert((await board(n)).length === 1, "one task on board");
});

Deno.test("pre-existing open duplicate without marker is adopted, not duplicated", async () => {
  const n = ns();
  const s = store({ namespace: n } as any);
  const legacy = {
    id: "legacy000001", title: "Legacy task", status: "pending", priority: 0,
    notes: "", created: 1, updated: 1,
  };
  await s.put(["task", legacy.id], legacy);
  const added = await run("task", { op: "add", title: "legacy task" }, n);
  assert(added.duplicate === true && added.added.id === legacy.id, "adopted legacy task");
  assert((await board(n)).length === 1, "one task on board");
});

Deno.test("file task and agent add with same title converge", async () => {
  const n = ns();
  const s = store({ namespace: n } as any);
  const agent = await run("task", { op: "add", title: "Integrate new file src/x.ts" }, n);
  const file = await ensureFileTask(s, "integrate", "src/x.ts", "a".repeat(64));
  assert(file && !file.created && file.id === agent.added.id, "file task adopts agent task");
  const again = await ensureFileTask(s, "references", "src/x.ts", "b".repeat(64));
  assert(again && again.id === agent.added.id && again.kind === "integrate", "references covered by integrate");
  assert((await board(n)).length === 1, "one task on board");
});

Deno.test("taskDedupeKey folds case, whitespace, smart quotes, trailing punctuation", () => {
  assert(taskDedupeKey("  Fix   “Parser”. ") === taskDedupeKey('fix "parser"'), "folded key");
  assert(taskDedupeKey("Fix parser") !== taskDedupeKey("Fix parsers"), "distinct titles stay distinct");
});
