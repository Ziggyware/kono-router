// Multi-part tasks: one board task per part, each with its own
// acceptance criterion — server split on task add, and the client
// request planner producing the same per-part plan.
// deno-lint-ignore-file no-explicit-any
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { loadBoardTasks, splitTaskParts } from "../toolbox/task-board.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
async function run(name: string, args: unknown, ns: string): Promise<any> {
  const exec = await executeTool(name, args, { caps: { namespace: ns } });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
const ns = () => "taskparts-" + crypto.randomUUID();
const board = (n: string) => loadBoardTasks({ namespace: n } as any);

const STARFIELD = `App launches without errors and renders the starfield.: Console log shows no errors and visual confirmation of rendering.
Interactive controls affect the starfield rendering.: User interaction logs show rotation/zoom changes updating the interference effect.
Modern standards compliance.: Static analysis report indicates no legacy JS usage and correct module syntax.
Responsive layout passes device simulation.: Responsive test screenshot on multiple viewport sizes.
Accessibility audit passes.: Lighthouse accessibility score >= 90.
HTTPS and security headers present.: Network inspection shows HTTPS and X-Content-Type-Options: nosniff.
No deprecated APIs are used.: Code audit confirms absence of var, eval, document.write, etc.
acceptance: App launches and displays a dense 3D starfield with interference effect in a canvas/WEBGL context.
acceptance: Interactive rotation/zoom using mouse or touch updates the interference effect in real time.
acceptance: Implementation follows modern standards: HTML5 doctype, ES module script, ES2023 syntax, no legacy JS features.
acceptance: Responsive layout works on phone and desktop with proper viewport meta tag and CSS.
acceptance: All interactive controls are labelled, have visible focus, and meet accessibility requirements.
acceptance: App loads over HTTPS with rel=noopener and no console errors or CSP violations.
acceptance: No deprecated APIs (var, eval, document.write, etc.) are used.
Implement a web-based 3D starfield with interference effect using Three.js or similar, meeting modern standards (HTML5 doctype, ES modules, responsive layout, accessibility, HTTPS).`;

Deno.test("splitTaskParts: starfield example becomes 7 parts with paired acceptance", () => {
  const parts = splitTaskParts({ title: "Implement 3D starfield", notes: STARFIELD });
  assert(parts?.length === 7, "7 parts: " + JSON.stringify(parts?.map((p) => p.title)));
  assert(parts[0].title === "App launches without errors and renders the starfield", "part title: " + parts[0].title);
  assert(parts[0].acceptance[0].includes("dense 3D starfield"), "acceptance paired by order");
  assert(parts[4].title === "Accessibility audit passes", "part 5 title");
  assert(parts[4].acceptance[0].includes("labelled"), "part 5 acceptance");
  assert(parts[6].acceptance[0].includes("No deprecated APIs"), "part 7 acceptance");
  assert(parts.every((p) => p.acceptance.length === 1), "one criterion per part");
  assert(parts[0].notes.includes("Part 1 of 7"), "part position in notes");
  assert(parts[0].notes.includes("Console log shows no errors"), "evidence detail kept");
});

Deno.test("splitTaskParts: single task with acceptance array does not split", () => {
  assert(splitTaskParts({ title: "build client", acceptance: ["tests pass", "docs updated"] }) === null,
    "plain acceptance gate stays one task");
  assert(splitTaskParts({ title: "Fix the parser", notes: "it breaks on empty input" }) === null,
    "plain notes stay one task");
});

Deno.test("task add: multi-part task creates one task per part", async () => {
  const n = ns();
  const res = await run("task", {
    op: "add", title: "Implement 3D starfield", notes: STARFIELD,
    status: "active", assignee: "builder", priority: 1,
  }, n);
  assert(res.split === true && res.parts?.length === 7, "split into 7: " + JSON.stringify(res.parts?.length));
  assert(res.added.id === res.parts[0].id, "added is first part");
  assert(res.parts[0].status === "active", "first part active");
  assert(res.parts.slice(1).every((t: any) => t.status === "pending"), "rest pending");
  assert(res.parts.every((t: any) => t.assignee === "builder" && t.priority === 1), "owner/priority on every part");
  const tasks = await board(n);
  assert(tasks.length === 7, "7 tasks on board, got " + tasks.length);
  assert(tasks.every((t) => t.acceptance?.length === 1), "each part gated on its own criterion");
  // Re-adding the same multi-part task merges per part, no duplicates.
  const again = await run("task", { op: "add", title: "Implement 3D starfield", notes: STARFIELD }, n);
  assert(again.duplicate === true, "re-add reported duplicate");
  assert((await board(n)).length === 7, "still 7 tasks after re-add");
  // A part settles independently with its own evidence.
  const part = res.parts[4];
  const done = await run("task", {
    op: "update", id: part.id, status: "done",
    verification: [{ criterion: part.acceptance[0], evidence: "Lighthouse accessibility 96" }],
  }, n);
  assert(done.updated.status === "done", "part done independently");
});

Deno.test("task add: split_parts=false and acceptance-array tasks stay single", async () => {
  const n = ns();
  const single = await run("task", {
    op: "add", title: "build client", acceptance: ["tests pass", "docs updated"],
  }, n);
  assert(!single.split && !single.parts, "acceptance array alone does not split");
  const optedOut = await run("task", {
    op: "add", title: "Implement 3D starfield", notes: STARFIELD, split_parts: false,
  }, n);
  assert(!optedOut.split, "opt-out stays single");
  assert((await board(n)).length === 2, "two single tasks");
});

Deno.test("request planner: starfield request becomes one task per part", async () => {
  const src = await Deno.readTextFile(new URL("../ui/chat-queue-tasks.js", import.meta.url));
  const plan = new Function(`${src}; return requestTaskPlan;`)() as (t: string) => any[];
  const parts = plan(STARFIELD);
  assert(parts.length === 7, "7 planned tasks: " + JSON.stringify(parts.map((p) => p.title)));
  assert(parts[0].acceptance[0].includes("dense 3D starfield"), "planned acceptance paired");
  assert(parts.every((p) => p.title && p.assignee && p.acceptance?.length === 1), "every part titled/assigned/gated");
  assert(plan("What is the capital of France?").length === 0, "question still gets none");
});
