// Messages belong under their task, streamed in as they arrive: what
// the agent said while the task was active nests under the task row
// (per-round interim text plus the live closing message), carried
// across turns like the call nest, refreshed in place as it grows.
// deno-lint-ignore-file no-explicit-any
import { readUiBundle } from "./ui_src.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(actual: unknown, expected: unknown, msg = ""): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg} — expected ${e}, got ${a}`);
}

type TaskEntry = { id: string; title: string; status: string; seq: number; msgs?: Array<{ id: string; text: string }>; calls?: Array<{ id: string; label: string }> };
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
function turn(opts: { executed?: Array<Record<string, any>>; storedTasks?: Array<Record<string, any>>; content?: string; role?: string }) {
  const m: Record<string, any> = { role: opts.role ?? "assistant", content: opts.content ?? "done", tool_calls: [], _m: { executed: opts.executed ?? [] } };
  if (opts.storedTasks !== undefined) m._m.tasks = opts.storedTasks;
  return { m, messages: [m] };
}
const row = (id: string, name: string, args: unknown, result: unknown, over: Record<string, any> = {}) => ({
  id, name, tool: name, ok: true, ms: 5,
  arguments: typeof args === "string" ? args : JSON.stringify(args),
  result: typeof result === "string" ? result : JSON.stringify(result),
  ...over,
});
const addActive = (id: string, title: string) => row("c-add", "task",
  { op: "add", title, status: "active" },
  { op: "add", added: { id, title, status: "active", priority: 0, notes: "", created: 1, updated: 1 } });

Deno.test("msgs: what the agent said while the task ran nests under it", async () => {
  const { m, messages } = turn({
    content: "The sim runs; controls are wired.",
    executed: [
      addActive("nk1", "Implement the sim"),
      row("c2", "fs_write", { path: "src/main.js", content: "x" }, { ok: true, bytes: 1 }, { assistant_content: "Writing the render loop first." }),
    ],
  });
  const api = await loadApi({ messages });
  const snap = api.deriveTaskSnapshot(m, 0);
  const msgs = snap[0].msgs ?? [];
  eq(msgs.map((x) => x.text), ["Writing the render loop first.", "The sim runs; controls are wired."], "interim text first, closing message last");
});

Deno.test("msgs: the live tail refreshes in place as it streams", async () => {
  const mk = (content: string) => turn({
    content,
    storedTasks: [{ id: "nk1", title: "Implement the sim", status: "active", seq: 0 }],
    executed: [row("c2", "fs_write", { path: "src/main.js", content: "x" }, { ok: true, bytes: 1 })],
  });
  const first = mk("Building the ");
  let api = await loadApi({ messages: first.messages });
  let snap = api.deriveTaskSnapshot(first.m, 0);
  eq(snap[0].msgs?.at(-1)?.text, "Building the", "partial text in");

  const later = mk("Building the controls now.");
  later.m._m.tasks = snap; // the persisted snapshot the next paint reads
  api = await loadApi({ messages: later.messages });
  snap = api.deriveTaskSnapshot(later.m, 0);
  eq(snap[0].msgs?.at(-1)?.text, "Building the controls now.", "grew, not duplicated");
  eq(snap[0].msgs?.length, 1, "one tail line");
});

Deno.test("msgs: earlier turns' messages carry; the user's request text never nests", async () => {
  const { m, messages } = turn({
    content: "Next up: the depth pass.",
    storedTasks: [
      { id: "nk9", title: "Carried task", status: "active", seq: 0, msgs: [{ id: "t0:tail", text: "Earlier narration." }] },
    ],
    executed: [row("c2", "fs_read", { path: "x.ts" }, { content: "hi" })],
  });
  const api = await loadApi({ messages });
  const snap = api.deriveTaskSnapshot(m, 1);
  eq(snap[0].msgs?.map((x) => x.text), ["Earlier narration.", "Next up: the depth pass."], "old kept, new appended");

  const user = turn({ role: "user", content: "please build the sim", storedTasks: [
    { id: "nk3", title: "Build the sim", status: "active", seq: 0 },
  ] });
  const api2 = await loadApi({ messages: user.messages });
  const snap2 = api2.deriveTaskSnapshot(user.m, 1);
  eq(snap2[0].msgs, undefined, "the request is the title, not a nested message");
});

Deno.test("msgs: the row renders the message lines under the calls", async () => {
  const { m, messages } = turn({
    content: "Done.",
    executed: [
      addActive("nk1", "Implement the sim"),
      row("c2", "fs_write", { path: "src/main.js", content: "x" }, { ok: true, bytes: 1 }, { assistant_content: "Writing the render loop." }),
    ],
  });
  const api = await loadApi({ messages });
  const snap = api.deriveTaskSnapshot(m, 0);
  const html = api.taskRowHtml(snap[0]);
  assert(html.includes("tl-task-msgs"), "has the messages block");
  assert(html.includes("Writing the render loop."), "shows the interim line");
  assert(html.includes("Done."), "shows the closing line");
  assert(html.indexOf("tl-task-calls") < html.indexOf("tl-task-msgs"), "messages render under the calls");
});
