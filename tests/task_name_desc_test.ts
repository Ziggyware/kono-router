// Task list names (user 2026-12-19): task names show on exactly one line
// with ellipsis overflow; clicking the name/ellipsis shows the full text of
// the description in a rectangle under the task row, and a description the
// reader opened survives repainted rows.
// deno-lint-ignore-file no-explicit-any
import { loadJsdom } from "./jsdom_harness.ts";
import { readUiBundle } from "./ui_src.ts";

const jsdom = loadJsdom();
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

async function loadTasks(document: unknown) {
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
  const fn = new Function("conv", "esc", "textOf", "tlIsOpen", "document",
    `${combined}; return { deriveTaskSnapshot, taskRowHtml, taskDescOpen };`);
  return fn({ messages: [] }, esc, textOf, tlIsOpen, document) as {
    deriveTaskSnapshot: (m: unknown, i: number) => any[];
    taskRowHtml: (t: any) => string;
    taskDescOpen: Set<string>;
  };
}

testUi("task names are one line; the description opens in a rectangle under the row", async () => {
  const dom = new jsdom.JSDOM(`<!doctype html><body><div id="list"></div></body>`, { url: "http://localhost/" });
  const api = await loadTasks(dom.window.document);
  const task = {
    id: "nk1",
    title: "Implement the battery simulation feature with charge cycles and thermal model",
    notes: "Model li-ion charge cycles.\nExpected: 4.2 V cut-off at 25 C.",
    status: "pending",
    seq: 1,
  };
  const list = dom.window.document.getElementById("list")!;
  list.innerHTML = api.taskRowHtml(task);
  const name = list.querySelector(".tl-task-name") as any;
  assert(name, "the name is the row's one-line label");
  eq(name.getAttribute("data-task-name"), "nk1", "label carries the task id");
  eq(name.getAttribute("aria-expanded"), "false", "starts collapsed");
  const desc = list.querySelector(".tl-task-desc") as any;
  assert(desc && desc.hasAttribute("hidden"), "the description rectangle exists but starts hidden");
  assert(desc.textContent.includes(task.title), "rectangle shows the full name");
  assert(desc.textContent.includes("Expected: 4.2 V cut-off"), "rectangle shows the full description");
  // Click the label: the rectangle appears under the row.
  name.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  eq(name.getAttribute("aria-expanded"), "true", "expanded after click");
  assert(!desc.hasAttribute("hidden"), "rectangle visible after click");
  // Re-render (a live update repainted the row): the open state survives.
  const again = api.taskRowHtml(task);
  assert(again.includes('class="tl-task-desc"') && !/tl-task-desc" hidden/.test(again), "repaint keeps the opened description");
  // Click again: collapsed.
  (list.querySelector(".tl-task-name") as any).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  assert((list.querySelector(".tl-task-desc") as any).hasAttribute("hidden"), "second click hides the rectangle");
  dom.window.close();
});

testUi("a description-less task shows its full name in the rectangle", async () => {
  const dom = new jsdom.JSDOM(`<!doctype html><body><div id="list"></div></body>`, { url: "http://localhost/" });
  const api = await loadTasks(dom.window.document);
  const task = { id: "nk2", title: "Short name", status: "active", seq: 2 };
  const list = dom.window.document.getElementById("list")!;
  list.innerHTML = api.taskRowHtml(task);
  const desc = list.querySelector(".tl-task-desc") as any;
  eq(desc.textContent, "Short name", "full name text is the content");
  dom.window.close();
});

Deno.test("the name line is styled one-line + ellipsis in every theme", async () => {
  const dash = await Deno.readTextFile(new URL("../ui/dashboard.css", import.meta.url));
  const rule = /\.tl-task \.tl-lbl \{[^}]*\}/.exec(dash)?.[0] ?? "";
  assert(rule.includes("white-space: nowrap") && rule.includes("text-overflow: ellipsis") && rule.includes("overflow: hidden"), "dashboard: names never wrap");
  assert(!rule.includes("white-space: normal"), "the wrapping override is gone");
  const brutal = await Deno.readTextFile(new URL("../ui/chat-brutalist.css", import.meta.url));
  assert(brutal.includes("#v-chat .chat .tl-task .tl-lbl { white-space: nowrap"), "brutalist: names never wrap");
  const compact = await Deno.readTextFile(new URL("../ui/chat-compact.css", import.meta.url));
  assert(compact.includes(".tl-task .tl-lbl{min-width:0;white-space:nowrap"), "compact: names never wrap");
  assert(compact.includes(".tl-task-desc{grid-column:1/-1}"), "the rectangle spans the compact grid");
});
