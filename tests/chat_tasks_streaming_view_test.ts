// Live tasks view: in-flight task calls fold from streaming arguments,
// the board opens while the turn is live with the active task + latest
// result in its header, and result text renders in full under the task.
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

type TaskEntry = { id: string; title: string; status: string; seq: number; evidence?: string };
type Api = {
  deriveTaskSnapshot: (m: unknown, i: number) => TaskEntry[];
  taskEntryHtml: (tasks: TaskEntry[], m: unknown, ctx?: Record<string, unknown>) => string;
  taskHeaderSummary: (tasks: TaskEntry[]) => string;
};

async function loadApi(rows: Array<Record<string, any>>): Promise<Api> {
  const src = await Deno.readTextFile(new URL("../ui/chat-render-tasks.js", import.meta.url));
  const start = src.indexOf("// ---- chat tasks (per-turn task snapshot) ----");
  const end = src.indexOf("// ---- end chat tasks ----", start);
  assert(start > 0 && end > start, "chat tasks slice markers missing");
  const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const tlIsOpen = (_m: unknown, _k: string, fallback: boolean) => fallback;
  const toolRowsFor = () => rows;
  const fn = new Function("esc", "tlIsOpen", "toolRowsFor",
    `${src.slice(start, end)}; return { deriveTaskSnapshot, taskEntryHtml, taskHeaderSummary };`);
  return fn(esc, tlIsOpen, toolRowsFor) as Api;
}
const m = () => ({ role: "assistant", content: "", _m: {} });

Deno.test("streaming view: running task update is visible before its result lands", async () => {
  const api = await loadApi([
    { name: "task", ok: true, request: JSON.stringify({ op: "add", title: "Fix parser", status: "active" }),
      response: JSON.stringify({ op: "add", added: { id: "a1b2c3", title: "Fix parser", status: "active", notes: "" } }) },
    { name: "task", ok: null, running: true, callId: "c9",
      request: JSON.stringify({ op: "update", id: "a1b2", status: "done", notes: "parser fixed\n12 tests pass",
        verification: [{ criterion: "tests", evidence: "deno test: 12 passed" }] }),
      response: null },
    { name: "task", ok: null, running: true, callId: "c10",
      request: JSON.stringify({ op: "add", title: "Ship it", status: "active" }), response: null },
  ]);
  const tasks = api.deriveTaskSnapshot(m(), 0);
  eq(tasks.length, 2, "streaming add appears, update folds onto the known task");
  const done = tasks.find((t) => t.id === "a1b2c3")!;
  eq(done.status, "done", "in-flight update status shows immediately");
  assert(done.evidence?.includes("tests: deno test: 12 passed"), "verification result streams in");
  assert(done.evidence?.includes("parser fixed\n12 tests pass"), "multi-line notes kept");
  const active = tasks.find((t) => t.title === "Ship it")!;
  eq(active.status, "active", "streaming add is active before result");
  eq(api.taskHeaderSummary(tasks), "▶ Ship it", "header names the running task");
});

Deno.test("streaming view: board opens live, header carries progress + latest result", async () => {
  const api = await loadApi([]);
  const tasks: TaskEntry[] = [
    { id: "a", title: "Build", status: "done", seq: 1, evidence: "built ok\nbundle 42k" },
    { id: "b", title: "Test", status: "active", seq: 2 },
  ];
  const live = api.taskEntryHtml(tasks, m(), { live: true, messageIndex: 0 });
  assert(live.includes('data-state="open"'), "open while the turn streams");
  assert(live.includes("Tasks 1/2"), "progress count in header");
  assert(live.includes("▶ Test"), "active task in header summary");
  assert(live.includes("tl-task-progress"), "progress bar present");
  assert(live.includes("built ok\nbundle 42k"), "full multi-line result under the task");
  const settled = api.taskEntryHtml(tasks, m(), { messageIndex: 0 });
  assert(settled.includes('data-state="open"'), "tasks + status stay visible after the turn");
  assert(settled.includes("✓ done") && settled.includes("● running"), "statuses visible in chat");
});

Deno.test("streaming view: sticky board + wrapping result CSS", async () => {
  const css = await Deno.readTextFile(new URL("../ui/chat-compact.css", import.meta.url));
  assert(css.includes(".tl-tasks-entry"), "tasks entry styled");
  assert(/\.tl-tasks-entry\{[^}]*position:sticky/.test(css), "board sticks while streaming");
  assert(/\.tl-task-evidence\{[^}]*white-space:pre-wrap/.test(css), "result wraps instead of ellipsis");
  assert(css.includes(".tl-task-live-summary"), "header summary styled");
  assert(/\.tl-task\{[^}]*grid-template-columns:76px/.test(css), "status column fixed, titles align");
  assert(css.includes(".tl-task.tl-running::before{display:none}"), "no double running dot shifting the grid");
  assert(!/\.tl-task-list\{[^}]*max-height/.test(css), "task list fully expanded, no height cap hiding items");
  assert(!/\.tl-task-evidence\{[^}]*max-height/.test(css), "task evidence fully expanded, no height cap");
  assert(css.includes(":is(#thread,#task-pin) .tl-task .tl-lbl{min-width:0;white-space:nowrap"), "task names are one line in the pinned board too");
  assert(/\.tl-task \.tl-lbl\{[^}]*white-space:nowrap;overflow:hidden;text-overflow:ellipsis/.test(css), "task names clip with ellipsis — the name click shows the full text");
  assert(css.includes("::-webkit-scrollbar{width:6px"), "thin scrollbars");
  assert(css.includes(":has(>.tl-body:not([hidden])) .tl-task-live-summary{display:none}"), "summary hidden while rows visible");
});
