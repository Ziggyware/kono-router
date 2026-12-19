// Task display duplication, run-on row text, and over-broad task text.
//
// 1) Duplicated task rows: a provisional `stream:<callId>` entry (folded
//    from an in-flight task add) used to linger in the persisted snapshot
//    after the call's result assigned the real task id — the same task
//    then rendered twice ("stream:…" beside its real id). Stream entries
//    now exist only while their call is in flight.
// 2) Run-on words: task rows separated the status/title/assignee spans
//    with CSS gaps only, so text selection/copy read "● runningCreate …
//    simulation@@builder✕"; stored assignees also carried a display "@"
//    that the renderer doubled. The row now carries literal separators and
//    a single "@".
// 3) Too-broad task text: a title naming one outcome stays ≤240 chars (file
//    lists and spec walkthroughs go to notes), and the quality lint flags
//    paragraph titles, file lists in titles, and criteria that bundle
//    several outcomes in one line.
// deno-lint-ignore-file no-explicit-any
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { createBoardTask, normalizeAssignee } from "../toolbox/task-board.ts";
import { store, type Store } from "../toolbox/store.ts";
import { assessTaskQuality } from "../toolbox/task-quality.ts";
import { readUiBundle } from "./ui_src.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(actual: unknown, expected: unknown, msg = ""): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg} — expected ${e}, got ${a}`);
}
const ns = () => "taskdisp-" + crypto.randomUUID();
async function call(args: unknown, n: string): Promise<any> {
  const exec = await executeTool("task", args, { caps: { namespace: n } });
  if (!exec.ok) throw new Error(`task failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}

// ---------- UI fold harness (same slice loading as chat_tasks_test) ----------

type TaskEntry = { id: string; title: string; status: string; seq: number; evidence?: string; assignee?: string };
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
const stripTags = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const TITLE = "Create dramatic holographic WebGL2 holographic space transportation simulation";
const addResult = (id: string, title = TITLE) => ({ op: "add", added: { id, title, status: "active", priority: 0, notes: "", created: 1, updated: 1 }, next: title });

// ---------- duplication: stream rows reconcile with their result ----------

Deno.test("duplication: a finished add shows ONE row — its stream:… row is dropped", async () => {
  // The persisted snapshot still holds the provisional row from when the
  // call was in flight; the same turn's row now carries the result.
  const { m, messages } = turn({
    storedTasks: [
      { id: "stream:call-1", title: TITLE, status: "active", seq: 0, assignee: "@builder", evidence: "Build a dramatic holographic … paralllel shader compilation …" },
    ],
    executed: [
      { id: "call-1", name: "task", tool: "task", ok: true, ms: 30, arguments: JSON.stringify({ op: "add", title: TITLE }), result: JSON.stringify(addResult("nk1")) },
    ],
  });
  const api = await loadApi({ messages });
  const snap = api.deriveTaskSnapshot(m, 0);
  eq(snap.length, 1, "exactly one row for one task");
  eq(snap[0].id, "nk1", "the real id wins over the provisional stream row");
});

Deno.test("duplication: a retry still in flight shows a second row only while running", async () => {
  const { m, messages } = turn({
    executed: [
      { id: "call-1", name: "task", tool: "task", ok: true, ms: 30, arguments: JSON.stringify({ op: "add", title: TITLE }), result: JSON.stringify(addResult("nk1")) },
      { id: "call-2", name: "task", tool: "task", status: "running", arguments: JSON.stringify({ op: "add", title: TITLE, notes: "parallel shader compilation" }) },
    ],
  });
  const api = await loadApi({ messages });
  const whileRunning = api.deriveTaskSnapshot(m, 0);
  eq(whileRunning.length, 2, "in-flight retry is honestly visible while running");
  assert(whileRunning.some((t) => t.id === "stream:call-2"), "the running call has its provisional row");
  // The retry settles as a duplicate of the same task: one row again.
  m._m.executed = [
    m._m.executed[0],
    { id: "call-2", name: "task", tool: "task", ok: true, ms: 5, arguments: JSON.stringify({ op: "add", title: TITLE }), result: JSON.stringify(addResult("nk1")) },
  ];
  const settled = api.deriveTaskSnapshot(m, 0);
  eq(settled.length, 1, "settled retry folds into the same task row");
  eq(settled[0].id, "nk1", "real id only");
});

// ---------- run-on text: separators and the doubled @ ----------

Deno.test("display: row text has separators — no runningCreate / title@@assignee run-on", async () => {
  const { m, messages } = turn({ executed: [] });
  const api = await loadApi({ messages });
  const html = api.taskRowHtml({ id: "nk1", title: TITLE, status: "active", seq: 1, assignee: "@builder" } as TaskEntry);
  const text = stripTags(html).replace(/\s+/g, " ").trim();
  assert(text.includes("● running " + TITLE), "status and title are separated: " + text);
  assert(text.includes(TITLE + " @builder"), "title and assignee are separated, single @: " + text);
  assert(!text.includes("runningCreate"), "no run-on 'runningCreate'");
  assert(!text.includes("@@"), "no doubled @");
  // Plain assignees still render with one @.
  const plain = stripTags(api.taskRowHtml({ id: "nk2", title: "X", status: "pending", seq: 2, assignee: "builder" } as TaskEntry));
  assert(plain.includes("@builder") && !plain.includes("@@"), "bare assignee renders @builder");
});

Deno.test("display: normalizeAssignee stores bare names (@builder → builder)", () => {
  eq(normalizeAssignee("@builder"), "builder", "leading @ stripped");
  eq(normalizeAssignee("@@ builder"), "builder", "repeated @ and spacing folded");
  eq(normalizeAssignee("builder"), "builder", "plain name unchanged");
  eq(normalizeAssignee("@"), undefined, "a bare @ is not a name");
});

// ---------- too-broad task text ----------

Deno.test("breadth: a title past one line is refused with where the detail belongs", async () => {
  const n = ns();
  const fat = "Implement: Create the sim — write src/main.js, shaders/space.vert, shaders/space.frag, src/utils/camera.js. Must follow design: canvas DPR resizing, left-handed NDC projection, DEPTH_TEST, UBO for camera/light, instanced drawArraysInstanced, parallel shader compile poll COMPLETION_STATUS, gl.viewport, anisotropic filtering, depth buffer";
  const exec = await executeTool("task", { op: "add", title: fat }, { caps: { namespace: n } });
  assert(!exec.ok, "over-long title refused");
  assert(String(exec.error).includes("title is too long"), "says why: " + String(exec.error));
  assert(String(exec.error).includes("notes"), "points at notes for the detail");
  // Short, outcome-named titles land fine.
  const ok = await call({ op: "add", title: "Implement: holographic space transportation simulation" }, n);
  eq(ok.added.title, "Implement: holographic space transportation simulation", "clean title accepted");
});

Deno.test("breadth: quality flags file lists, paragraph titles, and bundled criteria", () => {
  const r = assessTaskQuality({
    title: "Implement: Create the thing — write src/main.js, shaders/a.vert, shaders/a.frag",
    acceptance: ["It writes the files. It runs the demo."],
  });
  assert(r.warnings.some((w) => w.includes("lists files/paths")), "file-list title flagged: " + JSON.stringify(r.warnings));
  assert(r.warnings.some((w) => w.includes("bundles several outcomes")), "compound criterion flagged: " + JSON.stringify(r.warnings));
  const long = assessTaskQuality({ title: "Tune the render pipeline " + "and its many moving parts ".repeat(5) });
  assert(long.warnings.some((w) => w.includes("one line naming the outcome")), "paragraph title flagged: " + JSON.stringify(long.warnings));
  // The user's short ask stays clean.
  const clean = assessTaskQuality({ title: TITLE, acceptance: ["A holographic ship flies the documented path in 3D"] });
  eq(clean.warnings, [], "a scoped ask raises no breadth warnings");
});

Deno.test("dedupe: concurrent creates with the same title converge on one task", async () => {
  const base = store({ namespace: ns() } as Parameters<typeof store>[0]);
  // Stretch A's task write past its claim (inside the poll window) to
  // model KV latency between claim and put.
  let slow = true;
  const delayed: Store = {
    get: (k) => base.get(k),
    update: (k, c) => base.update(k, c),
    put: (k, v, t) => {
      if (slow && k[0] === "task") {
        slow = false;
        return new Promise<void>((r) => setTimeout(() => void base.put(k, v, t).then(r), 30));
      }
      return base.put(k, v, t);
    },
    del: (k) => base.del(k),
    getMany: (ks) => base.getMany(ks),
    putMany: (es) => base.putMany(es),
    delMany: (ks) => base.delMany(ks),
    list: (p, o) => base.list(p, o),
  };
  const [a, b] = await Promise.all([
    createBoardTask(delayed, { title: "Ship the holographic sim", now: 1_000 }),
    createBoardTask(base, { title: "Ship the holographic sim", now: 2_000 }),
  ]);
  assert(a.task.id === b.task.id, `one identity for one open task (got ${a.task.id} vs ${b.task.id})`);
});
