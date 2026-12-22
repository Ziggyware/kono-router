// Granular task board: a feature task with five phase sub-tasks, rollup,
// cascade cancel, manual sub-tasks, and the stricter completion judgement.
// deno-lint-ignore-file no-explicit-any
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { loadBoardTasks } from "../toolbox/task-board.ts";
import { detectTraits, evidenceProblem, featurePhasePlan, featureRollup } from "../toolbox/task-features.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
async function call(args: unknown, ns: string): Promise<any> {
  const exec = await executeTool("task", args, { caps: { namespace: ns } });
  if (!exec.ok) throw new Error(`task failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
async function fails(args: unknown, ns: string): Promise<string> {
  const exec = await executeTool("task", args, { caps: { namespace: ns } });
  assert(!exec.ok, "expected the call to be refused");
  return String((exec as any).error);
}
const ns = () => "taskfeat-" + crypto.randomUUID();
const board = (n: string) => loadBoardTasks({ namespace: n } as any);

Deno.test("featurePhasePlan: five phases in order with concrete acceptance", () => {
  const plan = featurePhasePlan("Login form");
  assert(plan.map((p) => p.kind).join() === "scope,design,implement,test,complete", "phase order");
  assert(plan.every((p) => p.acceptance.length >= 1 && p.title.endsWith("Login form")), "titles + acceptance");
  const sub = featurePhasePlan("Login form", { phases: ["implement", "test"] });
  assert(sub.map((p) => p.kind).join() === "implement,test", "phase subset keeps canonical order");
});

Deno.test("detectTraits: calculations and graphics are recognised, plain CRUD is not", () => {
  assert(detectTraits("Convert DPI to millimetres").includes("calc"), "calc");
  const gl = detectTraits("WebGL starfield with camera projection");
  assert(gl.includes("graphics") && gl.includes("calc"), "graphics implies calc");
  assert(detectTraits("Add a settings page with a save button").length === 0, "plain task has no traits");
});

Deno.test("task add kind=feature: parent + five chained sub-tasks", async () => {
  const n = ns();
  const r = await call({ op: "add", kind: "feature", title: "Login form", status: "active" }, n);
  assert(r.feature === true && r.children.length === 5, "five children");
  const list = await board(n);
  assert(list.length === 6, "six tasks on the board");
  const parent = list.find((t) => t.kind === "feature")!;
  const kids = r.children as any[];
  assert(kids.every((k) => k.parent_id === parent.id), "children point at the feature");
  assert(kids[0].status === "active" && kids[1].status === "pending", "scope active, rest pending");
  assert(kids[1].depends_on?.[0] === kids[0].id && kids[4].depends_on?.[0] === kids[3].id, "phases are chained");
  assert(parent.status === "active", "parent rolled up to active: " + parent.status);
  // Re-adding the same feature merges instead of duplicating.
  await call({ op: "add", kind: "feature", title: "Login form" }, n);
  assert((await board(n)).length === 6, "duplicate feature did not add tasks");
});

Deno.test("rollup + strict completion: feature is done only when its sub-tasks are", async () => {
  const n = ns();
  const r = await call({ op: "add", kind: "feature", title: "CSV export" }, n);
  const [scope, design, impl, test, complete] = r.children as any[];
  const featureId = r.added.id;

  // Out-of-order completion is refused by the dependency chain.
  assert((await fails({ op: "update", id: impl.id, status: "done", evidence: "src/export.ts writeCsv" }, n)).includes("dependency not done"), "chain enforced");
  // Placeholder evidence is refused.
  assert((await fails({ op: "update", id: scope.id, status: "done", evidence: "done" }, n)).includes("placeholder"), "placeholder refused");
  // Echoing the criterion is refused.
  assert((await fails({ op: "update", id: scope.id, status: "done", evidence: scope.acceptance[0] }, n)).includes("repeats the criterion"), "echo refused");

  const up1 = await call({ op: "update", id: scope.id, status: "done", evidence: "Scope: export visible rows as RFC4180 CSV; excludes XLSX and streaming" }, n);
  assert(up1.parent.status === "active", "parent active after first phase: " + up1.parent.status);
  await call({ op: "update", id: design.id, status: "done", evidence: "Design: exportCsv(rows) in src/export.ts, quoting via escapeField; notes updated" }, n);
  // implement needs an artifact
  assert((await fails({ op: "update", id: impl.id, status: "done", evidence: "wrote the whole thing carefully" }, n)).includes("file(s)"), "implement needs artifact");
  await call({ op: "update", id: impl.id, status: "done", evidence: "src/export.ts exportCsv + escapeField" }, n);
  // test needs a run result
  assert((await fails({ op: "update", id: test.id, status: "done", evidence: "I looked at it and it seems fine to me" }, n)).includes("test run"), "test needs run result");
  await call({ op: "update", id: test.id, status: "done", evidence: "deno test tests/export_test.ts: 6 passed" }, n);

  // Feature cannot be completed by hand while 'complete' is open.
  assert((await fails({ op: "update", id: featureId, status: "done" }, n)).includes("sub-task not finished"), "feature blocked by open sub-task");
  const last = await call({ op: "update", id: complete.id, status: "done", evidence: "Scope met; README.md updated with the CSV export section" }, n);
  assert(last.parent.status === "done", "feature rolled up to done: " + last.parent.status);
});

Deno.test("calculation features need expected-value tests and unit evidence", async () => {
  const n = ns();
  const r = await call({ op: "add", kind: "feature", title: "WebGL camera projection with DPI scaling" }, n);
  assert(r.traits?.includes("graphics"), "graphics trait stored");
  const [scope, design, impl, test] = r.children as any[];
  assert(design.acceptance.length === 2 && /DPI/.test(design.acceptance[1]), "graphics design criterion present");
  assert(test.acceptance.some((a: string) => /expected values/i.test(a)), "calc test criterion present");
  await call({ op: "update", id: scope.id, status: "done", evidence: "Scope: perspective camera, canvas sized from CSS px x devicePixelRatio" }, n);
  assert((await fails({
    op: "update", id: design.id, status: "done",
    verification: design.acceptance.map((criterion: string) => ({ criterion, evidence: "Design: a camera module and a render loop are documented in notes" })),
  }, n)).includes("graphics design evidence"), "graphics design must mention dpi/projection/units");
  await call({
    op: "update", id: design.id, status: "done",
    verification: design.acceptance.map((criterion: string) => ({ criterion, evidence: "screen 1920x1080 css px, dpr 2, perspective projection, view matrix; world unit = 1 m, pixel pitch_mm" })),
  }, n);
  assert((await fails({ op: "update", id: impl.id, status: "done", evidence: "src/camera.ts projectToScreen" }, n)).includes("units"), "calc implement states units");
  await call({ op: "update", id: impl.id, status: "done", evidence: "src/camera.ts projectToScreen; world_m, pixel_pitch_mm, px_per_m variables" }, n);
  assert((await fails({
    op: "update", id: test.id, status: "done",
    verification: test.acceptance.map((criterion: string) => ({ criterion, evidence: "deno test tests/camera_test.ts: 4 passed" })),
  }, n)).includes("expected values"), "calc tests must cite expected values");
  const ok = await call({
    op: "update", id: test.id, status: "done",
    verification: test.acceptance.map((criterion: string) => ({ criterion, evidence: "deno test tests/camera_test.ts: 4 passed; asserts px_per_m = 3779.5 +/- 0.1 expected at 96 dpi" })),
  }, n);
  assert(ok.updated.status === "done", "calc test accepted with expected values");
});

Deno.test("cancelling a feature cancels its open sub-tasks; done work stays done", async () => {
  const n = ns();
  const r = await call({ op: "add", kind: "feature", title: "Dark mode" }, n);
  await call({ op: "update", id: r.children[0].id, status: "done", evidence: "Scope: toggle in header, persists in localStorage, no per-page themes" }, n);
  const c = await call({ op: "cancel", id: r.added.id }, n);
  assert(c.cancelled_children.length === 4, "four open sub-tasks cancelled: " + c.cancelled_children?.length);
  const list = await board(n);
  assert(list.find((t) => t.id === r.children[0].id)!.status === "done", "completed scope stays done");
  assert(list.filter((t) => t.parent_id === r.added.id && t.status === "cancelled").length === 4, "rest cancelled");
  assert(list.find((t) => t.id === r.added.id)!.status === "cancelled", "feature cancelled");
});

Deno.test("manual sub-task + cancelled phase does not wedge the chain", async () => {
  const n = ns();
  const r = await call({ op: "add", kind: "feature", title: "Search box" }, n);
  const extra = await call({ op: "add", parent: r.added.id, title: "Keyboard shortcut for Search box", assignee: "builder" }, n);
  assert(extra.added.parent_id === r.added.id, "custom sub-task attached");
  assert((await call({ op: "list", include_done: true }, n)).tasks.find((t: any) => t.id === r.added.id).progress.total === 6, "progress counts the extra sub-task");
  // User skips design: cancelling it must not block implement.
  await call({ op: "cancel", id: r.children[1].id }, n);
  await call({ op: "update", id: r.children[0].id, status: "done", evidence: "Scope: incremental filter over visible list, no server search" }, n);
  const impl = await call({ op: "update", id: r.children[2].id, status: "done", evidence: "src/search.ts filterItems" }, n);
  assert(impl.updated.status === "done", "implement completes past a cancelled design phase");
  assert((await fails({ op: "add", parent: "nope", title: "x1 task" }, n)).includes("parent does not match"), "bad parent refused");
});

Deno.test("evidenceProblem: lenient for artifacts, strict for placeholders", () => {
  assert(evidenceProblem("docs updated", "docs/client.md") === null, "short artifact path is fine");
  assert(evidenceProblem("tests pass", "ok") !== null, "ok is a placeholder");
  assert(evidenceProblem("tests pass", "Tests pass") !== null, "criterion echo rejected");
  assert(evidenceProblem("tests pass", "deno test: 12 passed") === null, "specific evidence passes");
});

Deno.test("featureRollup derives status from sub-tasks", () => {
  const mk = (status: any): any => ({ status });
  assert(featureRollup([mk("pending"), mk("pending")]).status === "pending", "pending");
  assert(featureRollup([mk("done"), mk("pending")]).status === "active", "started");
  assert(featureRollup([mk("done"), mk("blocked")]).status === "blocked", "blocked");
  assert(featureRollup([mk("done"), mk("cancelled")]).status === "done", "done ignoring cancelled");
  assert(featureRollup([mk("cancelled")]).status === "cancelled", "all cancelled");
  assert(featureRollup([mk("done"), mk("pending"), mk("cancelled")]).pct === 50, "pct excludes cancelled");
});

// ---- client planner: one FEATURE per feature ----
async function clientApi(): Promise<{ plan: (t: string) => any[]; calls: (i: any) => any[] }> {
  const src = await Deno.readTextFile(new URL("../ui/chat-queue-tasks.js", import.meta.url));
  return new Function(`${src}; return { plan: requestTaskPlan, calls: queuedTaskCalls };`)();
}

Deno.test("client plan: an enumerated request becomes one feature per feature", async () => {
  const { plan } = await clientApi();
  const titles = plan("Create a starfield simulation with zoom controls, a settings panel and a legend.").map((t) => t.title);
  assert(titles.join("|") === "Create a starfield simulation|Zoom controls|Settings panel|Legend", "features: " + titles.join("|"));
  assert(plan("What is the capital of France?").length === 0, "questions create no tasks");
  assert(plan("Fix the login bug").length === 1, "a single request is one feature");
});

Deno.test("client plan: queued calls create flat tasks, with only real acceptance criteria", async () => {
  const { calls } = await clientApi();
  const out = calls({ text: "Add a CSV export button" });
  // Flat tasks, not kind:"feature": a feature fans out to six board
  // entries per request (feature + five phase sub-tasks); that churn is
  // what the 2026-12 streamlining pass removed. kind stays available
  // explicitly via the task tool.
  assert(out.length === 1 && out[0].arguments.kind === undefined, "flat task add: " + JSON.stringify(out[0].arguments));
  assert(out[0].arguments.split_parts === undefined, "no split_parts opt-out any more");
  assert(out[0].arguments.acceptance === undefined, "boilerplate acceptance is not sent");
  const gated = calls({ text: "Implement the parser.: Parses 1MB in under 50 ms\nImplement the writer.: Round-trips the parser output\nacceptance: Parses 1MB in under 50 ms\nacceptance: Round-trips the parser output" });
  assert(gated.length === 2 && gated[0].arguments.acceptance?.[0].includes("50 ms"), "explicit criteria ride along");
});

Deno.test("needsReadme: projects need a README, lone notes do not", async () => {
  const { needsReadme } = await import("../toolbox/testing/gate.ts");
  assert(needsReadme(["index.html", "app.js"]) === true, "web project without README");
  assert(needsReadme(["index.html", "README.md"]) === false, "README present");
  assert(needsReadme(["docs/readme.md", "src/main.ts", "src/util.ts"]) === true, "only a root README counts");
  assert(needsReadme(["notes.txt"]) === false, "no source files");
  assert(needsReadme(["lib.ts"]) === false, "a lone file is not a project");
  assert(needsReadme(["package.json", "main.js"]) === true, "manifest + source is a project");
});

Deno.test("prompts carry the project standards", async () => {
  const mod = await import("../tool-plane/projections.ts");
  const text = mod.toolPreamble(["fs_read", "fs_patch"]);
  for (const needle of ["README.md", "expected values", "devicePixelRatio", "_mm millimeters", "_um micrometers", "_km kilometers", "_nm nanometers", 'kind="feature"']) {
    assert(text.includes(needle), "preamble missing: " + needle);
  }
});
