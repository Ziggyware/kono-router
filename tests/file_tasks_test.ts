// New file → integrate task; changed file → update-references task.
// Deduped per path, terminal tasks replaced, generated paths skipped.
// deno-lint-ignore-file no-explicit-any
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { ensureFileTask, fileTaskSkipped, loadBoardTasks } from "../toolbox/task-board.ts";
import { store } from "../toolbox/store.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
async function run(name: string, args: unknown, ns: string): Promise<any> {
  const exec = await executeTool(name, args, { caps: { namespace: ns } });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
const ns = () => "filetasks-" + crypto.randomUUID();
const board = (n: string) => loadBoardTasks({ namespace: n } as any);

Deno.test("fs_write new file adds integrate task; change refreshes, no duplicates", async () => {
  const n = ns();
  const first = await run("fs_write", { path: "src/widget.ts", content: "export const w = 1;\n" }, n);
  assert(first.created && first.file_task?.kind === "integrate" && first.file_task?.created, "integrate task returned: " + JSON.stringify(first.file_task));
  let tasks = await board(n);
  assert(tasks.length === 1 && tasks[0].title === "Integrate new file src/widget.ts" && tasks[0].status === "pending" && tasks[0].assignee === "builder", "board has integrate task");
  assert((tasks[0].acceptance?.length ?? 0) >= 2, "acceptance criteria present");

  // Change while integrate is open: same task refreshed, no second task.
  const second = await run("fs_write", { path: "src/widget.ts", content: "export const w = 2;\n" }, n);
  assert(second.file_task?.id === first.file_task.id && second.file_task?.created === false, "change reuses open integrate task");
  tasks = await board(n);
  assert(tasks.length === 1, "still one task");

  // Unchanged write: no task churn.
  const third = await run("fs_write", { path: "src/widget.ts", content: "export const w = 2;\n" }, n);
  assert(!third.file_task, "unchanged write adds no task");
});

Deno.test("changed file with no open task adds update-references task, deduped", async () => {
  const n = ns();
  const s = store({ namespace: n } as any);
  const a = await ensureFileTask(s, "references", "src/app.ts", "a".repeat(64));
  const b = await ensureFileTask(s, "references", "src/app.ts", "b".repeat(64));
  assert(a?.created && b && !b.created && a.id === b.id, "deduped per path");
  const tasks = await board(n);
  assert(tasks.length === 1 && tasks[0].title === "Update references for changed file src/app.ts", "references task on board");
  assert(tasks[0].notes.includes("bbbbbbbbbbbb"), "notes refreshed with latest sha");
});

Deno.test("terminal file task is replaced on next change; generated paths skipped", async () => {
  const n = ns();
  const s = store({ namespace: n } as any);
  const a = await ensureFileTask(s, "integrate", "src/new.ts", "a".repeat(64));
  const tasks = await board(n);
  await s.put(["task", tasks[0].id], { ...tasks[0], status: "done" });
  const b = await ensureFileTask(s, "references", "src/new.ts", "c".repeat(64));
  assert(b?.created && b.id !== a?.id, "fresh task after done");
  assert(fileTaskSkipped("node_modules/x/index.js") && fileTaskSkipped("deno.lock") && fileTaskSkipped("ui/app.min.js"), "skip predicate");
  assert(await ensureFileTask(s, "integrate", "node_modules/x/index.js", "d".repeat(64)) === null, "vendored file gets no task");
});

Deno.test("task progress bar sized; cancel-running button always in header", async () => {
  const js = await Deno.readTextFile(new URL("../ui/chat-render-tasks.js", import.meta.url));
  const css = await Deno.readTextFile(new URL("../ui/chat-compact.css", import.meta.url));
  const colorize = await Deno.readTextFile(new URL("../ui/chat-colorize.css", import.meta.url));
  assert(js.includes("data-task-cancel-running"), "cancel-running button rendered");
  assert(js.includes("${taskProgressHtml(list)}${taskCancelRunningHtml(list)}"), "entry header carries progress + cancel-running outside collapsible body");
  assert(js.includes("${taskProgressHtml(tasks)}${taskCancelRunningHtml(tasks)}"), "pinned bar head carries progress + cancel-running (visible contracted)");
  assert(css.includes(".tl-task-progress{flex:1 1 96px;min-width:64px;max-width:240px;height:6px"), "progress track flexes with sane min/max");
  assert(css.includes(".tl-task-cancel-running{") && css.includes("opacity:1;visibility:visible"), "cancel-running always visible");
  assert(colorize.includes(":not(.tl-task-progress):not(.tl-task-progress > span)"), "track not painted transparent");
});
