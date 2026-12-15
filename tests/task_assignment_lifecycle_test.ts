// Task tracking: assignment + status as work goes, across orchestration tools.
import { executeTool, type ToolExecutionOk } from "../tools.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
// deno-lint-ignore no-explicit-any
async function run(name: string, args: unknown, caps: Record<string, unknown>): Promise<any> {
  const exec = await executeTool(name, args, { caps });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
const ns = (p: string) => ({ namespace: `${p}_${crypto.randomUUID().slice(0, 8)}` });

Deno.test("task board: assign names owner, activates, history and owner filter", async () => {
  const caps = ns("assign");
  const added = await run("task", { op: "add", title: "build parser", assignee: "lead" }, caps);
  assert(added.added.assignee === "lead" && added.added.history.length >= 1, JSON.stringify(added));
  const assigned = await run("task", { op: "assign", id: added.added.id, assignee: "builder-1" }, caps);
  assert(assigned.updated.status === "active" && assigned.updated.assignee === "builder-1", JSON.stringify(assigned));
  assert(assigned.updated.history.some((h: { status: string; assignee?: string }) => h.status === "active" && h.assignee === "builder-1"), "history records assignment");
  const board = await run("task", { op: "list", assignee: "builder-1" }, caps);
  assert(board.tasks.length === 1 && board.by_assignee["builder-1"] === 1 && board.next.assignee === "builder-1", JSON.stringify(board));
  await run("task", { op: "update", id: added.added.id, status: "done", notes: "tests pass" }, caps);
  const done = await run("task", { op: "list", include_done: true }, caps);
  assert(done.tasks[0].status === "done" && done.tasks[0].assignee === "builder-1", JSON.stringify(done));
});

Deno.test("agent_team: auto-creates, assigns, activates before spawn, settles after", async () => {
  const caps = ns("team_assign");
  let during: unknown;
  const r = await run("agent_team", {
    agents: [{ role: "builder", task: "build the header component" }, { role: "tester", task: "write header tests" }],
    verify: false,
  }, {
    ...caps,
    subagent: async (t: { role: string; taskId?: string }) => {
      during = await run("task", { op: "list" }, caps);
      assert(t.taskId, "spawn receives board task id");
      return { role: t.role, ok: true, content: "done", ms: 1, report: { done: true, checks: ["tests pass"] } };
    },
  });
  const active = (during as { tasks: Array<{ status: string; assignee?: string }> }).tasks;
  assert(active.length === 2 && active.every((t) => t.status === "active" && t.assignee), `active+assigned during: ${JSON.stringify(active)}`);
  assert(r.settled.length === 2 && r.settled.every((t: { status: string; assignee?: string }) => t.status === "done" && t.assignee), JSON.stringify(r.settled));
  const board = await run("task", { op: "list", include_done: true }, caps);
  assert(board.counts.done === 2, JSON.stringify(board));
});

Deno.test("agent_workflow: steps tracked pending→active→done/blocked with assignees", async () => {
  const caps = ns("wf_assign");
  const seen: string[] = [];
  const r = await run("agent_workflow", { steps: [
    { id: "a", role: "builder", task: "build the core module" },
    { id: "b", role: "tester", task: "test the core module", depends_on: ["a"] },
    { id: "c", role: "reviewer", task: "review the core module", depends_on: ["b"] },
  ] }, {
    ...caps,
    subagent: async (t: { role: string; taskId?: string }) => {
      const board = await run("task", { op: "list", include_done: true }, caps);
      seen.push(board.tasks.map((x: { status: string; assignee?: string }) => `${x.assignee}:${x.status}`).join(","));
      return { role: t.role, ok: t.role !== "tester", content: "x", ms: 1, report: { done: t.role !== "tester", checks: ["checked"] } };
    },
  });
  assert(r.steps.every((s: { task_id?: string; assignee?: string }) => s.task_id && s.assignee), JSON.stringify(r.steps));
  assert(r.steps.map((s: { status: string }) => s.status).join(",") === "done,failed,blocked", JSON.stringify(r.steps));
  assert(seen[0].includes("builder:active") && seen[0].includes("tester:pending"), seen.join(" | "));
  const board = await run("task", { op: "list", include_done: true }, caps);
  assert(board.counts.done === 1 && board.counts.blocked === 2, JSON.stringify(board));
});
