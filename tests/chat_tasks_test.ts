// Acceptance tests for the chat tasks snapshot (Packet C).
// Pure derivation/rendering slice: deriveTaskSnapshot + taskEntryHtml in
// ui/chat-render-tasks.js, tool rows in ui/chat-render-tools.js. Loaded
// via new Function like tests/chat_transcript_timeline_test.ts so no DOM
// is needed.
import { readUiBundle } from "./ui_src.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const stripTags = (html: string) => html.replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

type TaskEntry = { id: string; title: string; status: string; seq: number; evidence?: string };
type Api = {
  toolRowsFor: (m: unknown, i: number) => Array<Record<string, any>>;
  deriveTaskSnapshot: (m: unknown, i: number) => TaskEntry[];
  taskEntryHtml: (tasks: TaskEntry[], m: unknown, ctx?: Record<string, unknown>) => string;
  taskRowHtml: (task: TaskEntry) => string;
  taskCountsText: (tasks: TaskEntry[]) => string;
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
    `${combined}; return { toolRowsFor, deriveTaskSnapshot, taskEntryHtml, taskRowHtml, taskCountsText };`);
  return fn(conv, esc, textOf, tlIsOpen) as Api;
}

/** Assistant message + the conversation around it (index 0). */
function turn(opts: {
  executed?: Array<Record<string, any>>;
  toolCalls?: Array<Record<string, any>>;
  toolResults?: Array<Record<string, any>>;
  storedTasks?: Array<Record<string, any>>;
  timelineTasks?: Array<Record<string, any>>;
}) {
  const m: Record<string, any> = {
    role: "assistant",
    content: "done",
    tool_calls: opts.toolCalls ?? [],
    _m: { executed: opts.executed ?? [] },
  };
  if (opts.storedTasks !== undefined) m._m.tasks = opts.storedTasks;
  if (opts.timelineTasks !== undefined) m._m.timeline = { tasks: opts.timelineTasks };
  const messages: Array<Record<string, any>> = [m, ...(opts.toolResults ?? []).map((r) => ({ role: "tool", ...r }))];
  return { m, messages };
}
const taskCall = (id: string, args: unknown, result: unknown, ok = true) => ({
  id,
  name: "task",
  tool: "task",
  ok,
  ms: 3,
  arguments: typeof args === "string" ? args : JSON.stringify(args),
  result: typeof result === "string" ? result : JSON.stringify(result),
});
const taskAdded = (id: string, title: string, status = "pending") => ({ op: "add", added: { id, title, status, priority: 0, notes: "", created: 1, updated: 1 }, next: title });
const taskUpdated = (id: string, title: string, status: string) => ({ op: "update", updated: { id, title, status, priority: 0, notes: "", created: 1, updated: 2 } });
const taskList = (tasks: Array<Record<string, unknown>>) => ({ op: "list", total: tasks.length, counts: {}, next: null, ready_count: 0, tasks });

Deno.test("tasks derivation: add + update fold into one snapshot in status order", async () => {
  const { m, messages } = turn({
    executed: [
      taskCall("c1", { op: "add", title: "Write the parser" }, taskAdded("a1b2c3d4e5f6", "Write the parser", "pending")),
      taskCall("c2", { op: "add", title: "Run the suite" }, taskAdded("b2c3d4e5f6a7", "Run the suite", "active")),
      taskCall("c3", { op: "update", id: "a1b2", status: "active" }, taskUpdated("a1b2c3d4e5f6", "Write the parser", "active")),
    ],
  });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 2, "two tasks");
  // Both active: within a status, order is by last-change seq — the
  // second task became active at seq 1, the first only at seq 2.
  eq(tasks.map((t) => t.id).join(","), "b2c3d4e5f6a7,a1b2c3d4e5f6", "active first, chronological by last change within status");
  eq(tasks[1].status, "active", "update moved the first task to active");
  eq(tasks[1].title, "Write the parser", "board title kept");
  eq(tasks[0].title, "Run the suite", "second title kept");
  const html = api.taskEntryHtml(tasks, m, {});
  assert(html.includes("Tasks"), "entry label");
  assert(!html.includes("tl-badge"), "no count badge — the counts text is the summary");
  assert(html.includes("2 active"), "counts in the header");
  assert(html.includes("Write the parser") && html.includes("Run the suite"), "both titles rendered");
  assert(html.includes("● running"), "active mark");
  assert(!html.includes("tl-dur"), "no duration placeholder, never invented");
  assert(html.includes('data-state="open"'), "open by default: tasks visible");
});

Deno.test("tasks derivation: list refreshes known tasks without dropping unlisted ones", async () => {
  const { m, messages } = turn({
    executed: [
      taskCall("c1", { op: "add", title: "First" }, taskAdded("a1b2c3d4e5f6", "First", "pending")),
      taskCall("c2", { op: "add", title: "Second" }, taskAdded("b2c3d4e5f6a7", "Second", "pending")),
      // list hides done unless include_done, so it names only the first;
      // the second must survive the refresh.
      taskCall("c3", { op: "list" }, taskList([{ id: "a1b2c3d4e5f6", title: "First, renamed", status: "active", priority: 0, updated: "2026-12-12T00:00:00.000Z" }])),
    ],
  });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 2, "unlisted task survives a list refresh");
  eq(tasks[0].id, "a1b2c3d4e5f6", "active first");
  eq(tasks[0].title, "First, renamed", "list refreshes the known task");
  eq(tasks[1].id, "b2c3d4e5f6a7", "unlisted task kept");
});

Deno.test("tasks derivation: agent_team settled done/blocked with titles from request args", async () => {
  const args = {
    agents: [
      { role: "builder", task: "Write the parser module", task_id: "a1b2c3d4e5f6" },
      { role: "tester", task: "Cover the parser with tests", task_id: "b2c3d4e5f6a7" },
    ],
  };
  const result = {
    agents: 2,
    ok: false,
    reports: [
      { role: "builder", ok: true, ms: 10, taskId: "a1b2c3d4e5f6", report: { done: true, files: ["parser.ts"], checks: ["deno test parser: 4 passed"], open: [] } },
      { role: "tester", ok: false, ms: 5, taskId: "b2c3d4e5f6a7", error: "subagent timed out" },
    ],
    settled: [{ id: "a1b2c3d4e5f6", status: "done" }, { id: "b2c3d4e5f6a7", status: "blocked" }],
  };
  const { m, messages } = turn({
    executed: [{ id: "t1", name: "agent_team", tool: "agent_team", ok: true, ms: 20, arguments: JSON.stringify(args), result: JSON.stringify(result) }],
  });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 2, "two settled steps");
  const done = tasks.find((t) => t.id === "a1b2c3d4e5f6")!;
  const blocked = tasks.find((t) => t.id === "b2c3d4e5f6a7")!;
  eq(done.status, "done", "settled done");
  eq(done.title, "Write the parser module", "title from the team request args");
  eq(done.evidence, "deno test parser: 4 passed", "done evidence from the report checks");
  eq(blocked.status, "blocked", "settled blocked");
  eq(blocked.title, "Cover the parser with tests", "blocked title from the request args");
  eq(blocked.evidence, "subagent timed out", "blocked evidence from the report error");
  const html = api.taskEntryHtml(tasks, m, {});
  assert(html.includes("✓ done"), "done mark");
  assert(html.includes("✗ blocked"), "blocked mark");
  assert(html.includes("subagent timed out"), "blocked reason shown");
});

Deno.test("tasks derivation: agent_workflow outcomes map done/failed/blocked", async () => {
  const args = { steps: [
    { id: "scout", role: "researcher", task: "Survey the codebase for call sites" },
    { id: "build", role: "builder", task: "Implement the change" },
    { id: "fix", role: "debugger", task: "Fix the failing test" },
  ] };
  const result = { run_id: "00000000-0000-4000-8000-000000000000", recorded: true, ok: false, steps: [
    { id: "scout", status: "done", report: { ok: true, ms: 5, report: { done: true, files: [], checks: ["surveyed 12 files"], open: [] } } },
    { id: "build", status: "failed", reason: "agent execution failed" },
    { id: "fix", status: "blocked", reason: "prerequisites failed or blocked: build" },
  ] };
  const { m, messages } = turn({
    executed: [{ id: "w1", name: "agent_workflow", tool: "agent_workflow", ok: true, ms: 30, arguments: JSON.stringify(args), result: JSON.stringify(result) }],
  });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 3, "three workflow steps");
  const byId = new Map(tasks.map((t) => [t.id, t]));
  eq(byId.get("scout")!.status, "done", "done maps to done");
  eq(byId.get("scout")!.title, "Survey the codebase for call sites", "step title from request args");
  eq(byId.get("build")!.status, "blocked", "failed maps to blocked");
  eq(byId.get("build")!.evidence, "agent execution failed", "failed reason is the evidence");
  eq(byId.get("fix")!.status, "blocked", "blocked maps to blocked");
  eq(byId.get("fix")!.evidence, "prerequisites failed or blocked: build", "blocked reason kept");
});

Deno.test("tasks derivation: durable workflow states map running/pending/done/failed", async () => {
  const createArgs = { steps: [
    { id: "plan", role: "researcher", task: "Draft the migration plan" },
    { id: "migrate", role: "builder", task: "Run the migration" },
  ] };
  const createResult = { run: { id: "00000000-0000-4000-8000-000000000001", created: 1, updated: 1, owner_active_or_uncertain: false, steps: [
    { id: "plan", role: "researcher", depends_on: [], state: "pending", attempts: 0 },
    { id: "migrate", role: "builder", depends_on: ["plan"], state: "pending", attempts: 0 },
  ] } };
  const continueResult = { run: { id: "00000000-0000-4000-8000-000000000001", created: 1, updated: 2, owner_active_or_uncertain: false, steps: [
    { id: "plan", role: "researcher", depends_on: [], state: "done", attempts: 1, summary: { done: true, files: [], checks: [], open: [] } },
    { id: "migrate", role: "builder", depends_on: ["plan"], state: "failed", attempts: 1, reason: "Agent reported failure; side effects may have occurred" },
  ] } };
  const { m, messages } = turn({
    executed: [
      { id: "d1", name: "durable_workflow_create", tool: "durable_workflow_create", ok: true, ms: 2, arguments: JSON.stringify(createArgs), result: JSON.stringify(createResult) },
      { id: "d2", name: "durable_workflow_continue", tool: "durable_workflow_continue", ok: true, ms: 9, arguments: JSON.stringify({ run_id: "00000000-0000-4000-8000-000000000001" }), result: JSON.stringify(continueResult) },
    ],
  });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 2, "two durable steps");
  const byId = new Map(tasks.map((t) => [t.id, t]));
  eq(byId.get("plan")!.status, "done", "done state maps to done");
  eq(byId.get("plan")!.title, "Draft the migration plan", "create args supply the title");
  eq(byId.get("migrate")!.status, "blocked", "failed state maps to blocked");
  eq(byId.get("migrate")!.evidence, "Agent reported failure; side effects may have occurred", "failed reason kept");
});

Deno.test("tasks derivation: workflow_status folds run-record steps", async () => {
  const result = {
    run: { id: "00000000-0000-4000-8000-000000000002", status: "running", started: 1, updated: 2, steps: [
      { id: "a", role: "builder", status: "done" },
      { id: "b", role: "tester", status: "running" },
      { id: "c", role: "reviewer", status: "pending" },
    ] },
    freshness: "recent",
  };
  const { m, messages } = turn({
    executed: [{ id: "s1", name: "workflow_status", tool: "workflow_status", ok: true, ms: 1, arguments: JSON.stringify({ run_id: "00000000-0000-4000-8000-000000000002" }), result: JSON.stringify(result) }],
  });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 3, "three status steps");
  const byId = new Map(tasks.map((t) => [t.id, t]));
  eq(byId.get("a")!.status, "done", "done stays done");
  eq(byId.get("b")!.status, "active", "running maps to active");
  eq(byId.get("c")!.status, "pending", "pending stays pending");
  eq(byId.get("b")!.title, "b", "no task text anywhere: the id is the title, never invented");
});

Deno.test("tasks derivation: duplicate ids collapse; done never regresses to active", async () => {
  const { m, messages } = turn({
    executed: [
      taskCall("c1", { op: "add", title: "Ship it" }, taskAdded("a1b2c3d4e5f6", "Ship it", "pending")),
      taskCall("c2", { op: "update", id: "a1b2", status: "done" }, { op: "update", updated: { id: "a1b2c3d4e5f6", title: "Ship it", status: "done", priority: 0, notes: "", created: 1, updated: 2 }, completion_evidence_recorded: 0 }),
      // A later frame claiming the finished task is active again: stale, not a reopen.
      taskCall("c3", { op: "update", id: "a1b2", status: "active" }, taskUpdated("a1b2c3d4e5f6", "Ship it", "active")),
      taskCall("c4", { op: "add", title: "Ship it" }, taskAdded("a1b2c3d4e5f6", "Ship it", "pending")),
    ],
  });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 1, "one row per task id");
  eq(tasks[0].status, "done", "done never regresses to active or pending");
});

Deno.test("tasks derivation: no task rows → no tasks section; failed calls change nothing", async () => {
  const plain = turn({
    executed: [{ id: "c1", name: "fs_read", tool: "fs_read", ok: true, ms: 5, arguments: '{"path":"a.ts"}', result: "file text" }],
  });
  const api = await loadApi({ messages: plain.messages });
  eq(api.deriveTaskSnapshot(plain.m, 0).length, 0, "no task rows, no tasks");
  eq(api.taskEntryHtml([], plain.m, {}), "", "empty snapshot renders no section");
  const failed = turn({
    executed: [
      taskCall("c1", { op: "add", title: "Real task" }, taskAdded("a1b2c3d4e5f6", "Real task", "pending")),
      // The update was refused server-side (e.g. done without evidence).
      taskCall("c2", { op: "update", id: "a1b2", status: "done" }, { error: "cannot mark task done: acceptance evidence missing: tests pass" }, false),
    ],
  });
  const api2 = await loadApi({ messages: failed.messages });
  const tasks = api2.deriveTaskSnapshot(failed.m, 0);
  eq(tasks.length, 1, "failed call adds nothing");
  eq(tasks[0].status, "pending", "failed update changes nothing");
});

Deno.test("tasks derivation: clear drops the done tasks", async () => {
  const { m, messages } = turn({
    executed: [
      taskCall("c1", { op: "add", title: "Done one" }, taskAdded("a1b2c3d4e5f6", "Done one", "pending")),
      taskCall("c2", { op: "add", title: "Open one" }, taskAdded("b2c3d4e5f6a7", "Open one", "pending")),
      taskCall("c3", { op: "update", id: "a1b2", status: "done" }, taskUpdated("a1b2c3d4e5f6", "Done one", "done")),
      taskCall("c4", { op: "clear" }, { op: "clear", cleared: 1, remaining: 1 }),
    ],
  });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 1, "cleared task is gone");
  eq(tasks[0].id, "b2c3d4e5f6a7", "open task survives the clear");
});

Deno.test("tasks derivation: list result joined from the answered role:tool message", async () => {
  const { m, messages } = turn({
    executed: [{ id: "c1", name: "task", tool: "task", ok: true, ms: 4, arguments: '{"op":"list"}' }],
    toolCalls: [{ id: "c1", function: { name: "task", arguments: '{"op":"list"}' } }],
    toolResults: [{ tool_call_id: "c1", name: "task", content: JSON.stringify(taskList([{ id: "a1b2c3d4e5f6", title: "From the tool message", status: "blocked", priority: 1, updated: "2026-12-12T00:00:00.000Z" }])) }],
  });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 1, "one task from the joined result");
  eq(tasks[0].title, "From the tool message", "title from the tool message");
  eq(tasks[0].status, "blocked", "blocked status");
  const html = api.taskEntryHtml(tasks, m, {});
  assert(html.includes("✗ blocked"), "blocked mark");
});

Deno.test("tasks derivation: restored turn renders terminal status from snapshot, no invented durations", async () => {
  const stored = [
    { id: "a1b2c3d4e5f6", title: "Finished before reload", status: "done", seq: 0, evidence: "deno test: 12 passed" },
    { id: "b2c3d4e5f6a7", title: "Still open at reload", status: "pending", seq: 1 },
  ];
  const { m, messages } = turn({ storedTasks: stored });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 2, "restored snapshot is the base");
  eq(tasks[0].status, "pending", "status order: pending before done");
  eq(tasks[1].status, "done", "done last");
  eq(tasks[1].evidence, "deno test: 12 passed", "evidence survives the restore");
  const html = api.taskEntryHtml(tasks, m, {});
  assert(html.includes("Finished before reload"), "restored title rendered");
  assert(html.includes("✓ done"), "terminal status from the snapshot");
  assert(html.includes("deno test: 12 passed"), "evidence rendered");
  assert(!html.includes("ms</span>"), "no invented durations");
  assert(!html.includes("tl-dur"), "no duration placeholder on header or rows");
  // The timeline-tasks fallback shape works the same way.
  const viaTimeline = turn({ timelineTasks: stored });
  const api2 = await loadApi({ messages: viaTimeline.messages });
  eq(api2.deriveTaskSnapshot(viaTimeline.m, 0).length, 2, "m._m.timeline.tasks is the fallback base");
});

Deno.test("tasks html: untrusted titles and evidence are escaped; status vocabulary is exact", async () => {
  const api = await loadApi({ messages: [] });
  const tasks: TaskEntry[] = [
    { id: "x1", title: '<img src=x onerror=alert(1)> & "quoted"', status: "blocked", seq: 0, evidence: "<script>evil()</script>" },
    { id: "x2", title: "Normal", status: "active", seq: 1 },
  ];
  const html = api.taskEntryHtml(tasks, {}, {});
  assert(!html.includes("<img"), "no raw tag from a title");
  assert(!html.includes("<script>"), "no raw script from evidence");
  assert(html.includes("&lt;img"), "title escaped");
  assert(html.includes("&lt;script&gt;evil()&lt;/script&gt;"), "evidence escaped");
  assert(html.includes("&quot;quoted&quot;"), "quotes escaped");
  assert(!/in_progress|waiting|cancelled/.test(html), "no invented statuses");
  assert(html.includes("○ queued") || html.includes("● running"), "board marks only");
  const text = stripTags(html);
  assert(text.includes("Normal"), "plain title survives");
});

Deno.test("tasks derivation: cap 50 per turn", async () => {
  const executed = Array.from({ length: 55 }, (_, n) =>
    taskCall(`c${n}`, { op: "add", title: `Task ${n}` }, taskAdded(`id${String(n).padStart(10, "0")}`, `Task ${n}`, "pending")));
  const { m, messages } = turn({ executed });
  const api = await loadApi({ messages });
  eq(api.deriveTaskSnapshot(m, 0).length, 50, "snapshot caps at 50");
});

Deno.test("tasks derivation: aliases todo/plan/checklist fold like task", async () => {
  const { m, messages } = turn({
    executed: [
      { id: "c1", name: "todo", tool: "todo", ok: true, ms: 2, arguments: '{"op":"add","title":"Via todo"}', result: JSON.stringify(taskAdded("a1b2c3d4e5f6", "Via todo", "pending")) },
      { id: "c2", name: "checklist", tool: "checklist", ok: true, ms: 2, arguments: '{"op":"add","title":"Via checklist"}', result: JSON.stringify(taskAdded("b2c3d4e5f6a7", "Via checklist", "active")) },
    ],
  });
  const api = await loadApi({ messages });
  const tasks = api.deriveTaskSnapshot(m, 0);
  eq(tasks.length, 2, "aliases fold in");
  eq(tasks.map((t) => t.title).join("|"), "Via checklist|Via todo", "active first");
});

Deno.test("tasks html: entry key is tasks:<messageIndex> when ctx carries it, bare tasks otherwise", async () => {
  const api = await loadApi({ messages: [] });
  const tasks: TaskEntry[] = [{ id: "x1", title: "One", status: "active", seq: 0 }];
  const keyed = api.taskEntryHtml(tasks, {}, { messageIndex: 3 });
  assert(keyed.includes('data-tl-key="tasks:3"'), "keyed entry matches the plumbing key");
  assert(!keyed.includes('data-tl-key="tasks"'), "no bare duplicate key when messageIndex is given");
  const bare = api.taskEntryHtml(tasks, {}, {});
  assert(bare.includes('data-tl-key="tasks"'), "bare key fallback when ctx carries no messageIndex");
});
