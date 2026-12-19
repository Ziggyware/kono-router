// Tool calls and results belong under their tasks.
//
// The task row shows what the work took: every tool call performed while
// the task was active (or explicitly bound to it via team/workflow
// task_id) nests under the task, one line per call, using the same
// "what happened" descriptor the timeline row shows. task-tool rows are
// the board's own bookkeeping and stay out; calls after the task closed
// do not attach; calls carried from earlier turns stay put.
// deno-lint-ignore-file no-explicit-any
import { readUiBundle } from "./ui_src.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(actual: unknown, expected: unknown, msg = ""): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg} — expected ${e}, got ${a}`);
}

type TaskEntry = { id: string; title: string; status: string; seq: number; calls?: Array<{ id: string; name?: string; label: string; ok?: boolean }> };
type Api = {
  deriveTaskSnapshot: (m: unknown, i: number) => TaskEntry[];
  taskRowHtml: (task: TaskEntry) => string;
};
async function loadApi(conv: { messages: unknown[] }): Promise<Api> {
  const bundle = await readUiBundle("ui/chat-render.js");
  const toolsStart = bundle.indexOf("// ---- tool calls (nested under the response) ----");
  const toolsEnd = bundle.indexOf("// ---- end tool descriptors ----", toolsStart);
  assert(toolsStart > 0 && toolsEnd > toolsStart, "tool calls slice markers missing");
  const tasksSrc = await Deno.readTextFile(new URL("../ui/chat-render-tasks.js", import.meta.url));
  const start = tasksSrc.indexOf("// ---- chat tasks (per-turn task snapshot) ----");
  const end = tasksSrc.indexOf("// ---- end chat tasks ----", start);
  assert(start > 0 && end > start, "chat tasks slice markers missing");
  const esc = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const textOf = (c: unknown) => typeof c === "string" ? c : "";
  const tlIsOpen = (_m: unknown, _key: string, fallback: boolean) => fallback;
  const combined = [bundle.slice(toolsStart, toolsEnd), tasksSrc.slice(start, end)].join("\n");
  const fn = new Function("conv", "esc", "textOf", "tlIsOpen",
    `${combined}; return { deriveTaskSnapshot, taskRowHtml };`);
  return fn(conv, esc, textOf, tlIsOpen) as Api;
}
function turn(opts: { executed?: Array<Record<string, any>>; storedTasks?: Array<Record<string, any>> }) {
  const m: Record<string, any> = { role: "assistant", content: "done", tool_calls: [], _m: { executed: opts.executed ?? [] } };
  if (opts.storedTasks !== undefined) m._m.tasks = opts.storedTasks;
  return { m, messages: [m] };
}
const row = (id: string, name: string, args: unknown, result: unknown, ok = true) => ({
  id, name, tool: name, ok, ms: 5,
  arguments: typeof args === "string" ? args : JSON.stringify(args),
  result: typeof result === "string" ? result : JSON.stringify(result),
  ...(ok ? {} : { error: String((result as any)?.error ?? "failed") }),
});
const addActive = (id: string, title: string) => row("c-add", "task",
  { op: "add", title, status: "active" },
  { op: "add", added: { id, title, status: "active", priority: 0, notes: "", created: 1, updated: 1 } });
const settleDone = (id: string, title: string, callId = "c-done") => row(callId, "task",
  { op: "update", id, status: "done", evidence: "observed" },
  { op: "update", updated: { id, title, status: "done", priority: 0, notes: "", created: 1, updated: 2 } });

Deno.test("calls: tool calls made while a task is active nest under that task", async () => {
  const { m, messages } = turn({
    executed: [
      addActive("nk1", "Implement the sim"),
      row("c2", "fs_write", { path: "src/main.js", content: "x" }, { ok: true, bytes: 1 }),
      row("c3", "fs_write", { path: "shaders/space.vert", content: "y" }, { ok: true, bytes: 1 }),
      row("c4", "app_test", { all: true }, { ok: true, passed: 3, failed: 0 }),
      settleDone("nk1", "Implement the sim"),
      row("c6", "fs_read", { path: "README.md" }, { content: "# hi" }),
    ],
  });
  const api = await loadApi({ messages });
  const snap = api.deriveTaskSnapshot(m, 0);
  eq(snap.length, 1, "one task");
  const calls = snap[0].calls ?? [];
  eq(calls.map((c) => c.id), ["c2", "c3", "c4"], "the work calls nest; task rows and post-done calls do not");
  assert(calls[0].label.includes("src/main.js"), "the line describes the call: " + calls[0].label);
});

Deno.test("calls: explicit task_id binding attaches even outside the active window", async () => {
  const { m, messages } = turn({
    executed: [
      addActive("nk1", "Ship it"),
      settleDone("nk1", "Ship it"),
      row("c3", "agent_team", { agents: [{ task_id: "nk1", role: "builder", task: "Ship it" }] }, { reports: [{ role: "builder", ok: true, done: true }] }),
    ],
  });
  const api = await loadApi({ messages });
  const snap = api.deriveTaskSnapshot(m, 0);
  const calls = snap[0].calls ?? [];
  eq(calls.map((c) => c.id), ["c3"], "the bound team call lands under its task despite the closed window");
});

Deno.test("calls: a failed call shows its error line under the task", async () => {
  const { m, messages } = turn({
    executed: [
      addActive("nk2", "Wire the depth buffer"),
      row("c2", "ws_check", {}, { error: "2 syntax errors" }, false),
      settleDone("nk2", "Wire the depth buffer"),
    ],
  });
  const api = await loadApi({ messages });
  const snap = api.deriveTaskSnapshot(m, 0);
  const calls = snap[0].calls ?? [];
  eq(calls.length, 1, "the failed call still belongs to the task");
  assert(calls[0].ok === false, "kept as a failure");
  assert(calls[0].label.includes("error"), "the line carries the error: " + calls[0].label);
});

Deno.test("calls: earlier-turn calls are carried and new ones append", async () => {
  const { m, messages } = turn({
    storedTasks: [
      { id: "nk9", title: "Carried task", status: "active", seq: 0, calls: [{ id: "c0", name: "fs_read", label: "fs_read (old.ts) 3 lines", ok: true }] },
    ],
    executed: [
      row("c2", "fs_write", { path: "src/next.js", content: "z" }, { ok: true, bytes: 1 }),
    ],
  });
  const api = await loadApi({ messages });
  const snap = api.deriveTaskSnapshot(m, 0);
  eq(snap.length, 1, "the carried task");
  eq((snap[0].calls ?? []).map((c) => c.id), ["c0", "c2"], "old calls survive, this turn's call appends");
});

Deno.test("calls: the task row renders the call lines under it", async () => {
  const { m, messages } = turn({
    executed: [
      addActive("nk1", "Implement the sim"),
      row("c2", "fs_write", { path: "src/main.js", content: "x" }, { ok: true, bytes: 1 }),
      row("c3", "ws_check", {}, { error: "2 syntax errors" }, false),
      settleDone("nk1", "Implement the sim"),
    ],
  });
  const api = await loadApi({ messages });
  const snap = api.deriveTaskSnapshot(m, 0);
  const html = api.taskRowHtml(snap[0]);
  assert(html.includes("tl-task-calls"), "has the calls block");
  assert(html.includes("src/main.js"), "shows the call line");
  assert(html.includes("tl-task-call-bad"), "the failure is marked");
  assert(html.includes("✗"), "failure mark rendered");
});

Deno.test("calls: nothing nests on a task that never started", async () => {
  const { m, messages } = turn({
    executed: [
      row("c-add", "task", { op: "add", title: "Later work" }, { op: "add", added: { id: "nk3", title: "Later work", status: "pending", priority: 0, notes: "", created: 1, updated: 1 } }),
      row("c2", "fs_read", { path: "x.ts" }, { content: "hi" }),
    ],
  });
  const api = await loadApi({ messages });
  const snap = api.deriveTaskSnapshot(m, 0);
  eq(snap.length, 1, "the pending task");
  eq(snap[0].calls, undefined, "a pending task owns no calls");
});
