// Task creation quality and completion speed.
//
// Quality: add/update report a creation-time lint grounded in modern
// requirements practice — SMART (specific + measurable outcomes), INVEST
// (Wake 2003: small, testable stories), Given/When/Then observability, and
// the Definition-of-Ready vs Definition-of-Done split: suggested criteria
// are offered, never auto-inserted, because every added criterion gates
// completion on real evidence.
//
// Speed: finishing a task auto-starts the pending work that was waiting on
// it (chained phases, dependency queues) — `activated_next` — and
// `subtasks` decomposes a feature in one call (optionally chained).
// deno-lint-ignore-file no-explicit-any
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { assessTaskQuality, isVagueCriterion, isVagueTitle, suggestAcceptance } from "../toolbox/task-quality.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function assertEquals(actual: unknown, expected: unknown, msg = ""): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg} — expected ${e}, got ${a}`);
}
async function call(args: unknown, ns: string): Promise<any> {
  const exec = await executeTool("task", args, { caps: { namespace: ns } });
  if (!exec.ok) throw new Error(`task failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
async function fails(args: unknown, ns: string): Promise<string> {
  const exec = await executeTool("task", args, { caps: { namespace: ns } });
  assert(!exec.ok, "expected the call to be refused, got: " + JSON.stringify((exec as any).result));
  return String((exec as any).error);
}
const ns = () => "taskqual-" + crypto.randomUUID();

// ---------- creation quality (research-grounded lint) ----------

Deno.test("quality: vague titles are flagged (SMART: Specific) with a rewrite hint", async () => {
  const n = ns();
  const out = await call({ op: "add", title: "fix stuff" }, n);
  assert(out.quality.score < 100, "score drops for a vague title");
  assert(out.quality.warnings.some((w: string) => w.includes("Specific") && w.includes("observable outcome")),
    "warning names the principle and the fix: " + JSON.stringify(out.quality.warnings));
  assert(out.suggested_acceptance?.length > 0, "a task with no criteria gets suggested acceptance lines");
  // Specific titles stay clean.
  assert(!isVagueTitle("Fix login 500 on empty email by validating input"), "specific fix title is not vague");
  assert(isVagueTitle("update the code"), "generic update title is vague");
});

Deno.test("quality: unmeasurable criteria are flagged with Given/When/Then guidance", async () => {
  const n = ns();
  const vague = await call({ op: "add", title: "Speed up dashboard", acceptance: ["it works well"] }, n);
  assert(vague.quality.warnings.some((w: string) => w.includes("pass/fail outcome") && w.includes("Given/When/Then")),
    "placeholder criterion flagged: " + JSON.stringify(vague.quality.warnings));
  const unmeasured = await call({ op: "add", title: "Tune cache layer", acceptance: ["The UI is fast"] }, n);
  assert(unmeasured.quality.warnings.some((w: string) => w.includes("unmeasured adjective") && w.includes("under 2s")),
    "adjective criterion flagged with the numeric rewrite: " + JSON.stringify(unmeasured.quality.warnings));
  // Clean, measurable criteria stay quiet.
  const good = await call({
    op: "add",
    title: "Add pagination to /api/logs",
    acceptance: ["GET /api/logs?page=<cursor> returns 50 items and next_cursor", "An empty page returns items: [] with no error"],
  }, n);
  assertEquals(good.quality.warnings, [], "measurable criteria raise no warnings");
  assert(good.quality.score >= 85, "clean task scores high: " + good.quality.score);
  assertEquals(good.suggested_acceptance, undefined, "clean tasks get no suggestions");
});

Deno.test("quality: 6+ criteria reads as several tasks (INVEST: Small) and points at sub-tasks", async () => {
  const n = ns();
  const out = await call({
    op: "add",
    title: "Rework export pipeline",
    acceptance: [
      "Export writes a .csv file with the 4 documented columns",
      "Export rejects an empty date range with error 400",
      "Export logs one summary line per run",
      "Export retries transient failures up to 3 times",
      "Export streams files over 100 MB without buffering",
      "Export cancels cleanly when the client disconnects",
    ],
  }, n);
  assert(out.quality.warnings.some((w: string) => w.includes("INVEST: Small") && w.includes("sub-tasks")),
    "sprawl warning points at decomposition: " + JSON.stringify(out.quality.warnings));
});

Deno.test("quality: suggestions are advisory — gates still pass without them and are not auto-inserted", async () => {
  const n = ns();
  const out = await call({ op: "add", title: "Clean up the release script" }, n);
  assert(out.suggested_acceptance?.length > 0, "suggestions offered");
  const done = await call({ op: "update", id: out.added.id, status: "done", evidence: "ran ./release.sh twice; both runs logged ok" }, n);
  assertEquals(done.updated.status, "done", "no criteria were auto-inserted: done passes on observed proof");
  // Re-lint fires when the caller edits what the task promises.
  const renamed = await call({ op: "update", id: out.added.id, title: "make it better" }, n);
  assert(renamed.quality.warnings.some((w: string) => w.includes("Specific")), "rename re-lints");
});

Deno.test("quality units: vague criteria and suggested acceptance shape", () => {
  assert(isVagueCriterion("done") && isVagueCriterion("it works"), "placeholders are vague");
  assert(!isVagueCriterion("the export writes 3 files under /tmp/out"), "observable criterion is not vague");
  const s = suggestAcceptance({ title: "Add rate limiter to the public API", kind: "implement" });
  assert(s.length >= 2 && s.some((c) => c.includes("named files")), "implement suggestions name artifacts: " + JSON.stringify(s));
});

// ---------- completion speed: auto-advance ----------

Deno.test("speed: finishing a task auto-starts the pending work waiting on it (activated_next)", async () => {
  const n = ns();
  const a = (await call({ op: "add", title: "Chain A" }, n)).added;
  const b = (await call({ op: "add", title: "Chain B", depends_on: [a.id] }, n)).added;
  const c = (await call({ op: "add", title: "Chain C", depends_on: [b.id] }, n)).added;
  const held = (await call({ op: "add", title: "Held work", status: "blocked", depends_on: [a.id] }, n)).added;
  const free = (await call({ op: "add", title: "Unrelated work" }, n)).added;

  const out = await call({ op: "update", id: a.id, status: "done", evidence: "ran it" }, n);
  assertEquals(out.activated_next.map((t: any) => t.id), [b.id], "the released dependent starts; blocked and unrelated do not");
  const listed = await call({ op: "list", include_done: true }, n);
  const rows = new Map<string, any>(listed.tasks.map((t: any) => [String(t.id), t] as [string, any]));
  assertEquals(rows.get(b.id).status, "active", "dependent is active without an extra call");
  assertEquals(rows.get(c.id).status, "pending", "transitive dependents stay pending until their turn");
  assertEquals(rows.get(held.id).status, "blocked", "blocked is a human signal and stays");
  assertEquals(rows.get(free.id).status, "pending", "unrelated work is untouched");

  const out2 = await call({ op: "update", id: b.id, status: "done", evidence: "ran it too" }, n);
  assertEquals(out2.activated_next.map((t: any) => t.id), [c.id], "the chain keeps rolling");
});

Deno.test("speed: multi-dependency tasks activate once, when the last blocker clears", async () => {
  const n = ns();
  const x = (await call({ op: "add", title: "Blocker X" }, n)).added;
  const y = (await call({ op: "add", title: "Blocker Y" }, n)).added;
  const f = (await call({ op: "add", title: "Needs both", depends_on: [x.id, y.id] }, n)).added;
  const out = await call({ op: "update", ids: [x.id, y.id], status: "done", evidence: "batch done" }, n);
  const activated = (out.activated_next ?? []).map((t: any) => t.id);
  assertEquals(activated.filter((id: string) => id === f.id).length, 1, "activated exactly once");
  const listed = await call({ op: "list", include_done: true }, n);
  assertEquals(listed.tasks.find((t: any) => t.id === f.id).status, "active", "active after the last blocker cleared");
});

Deno.test("speed: completing a feature phase auto-starts the next chained phase", async () => {
  const n = ns();
  const f = await call({ op: "add", title: "Reports engine", kind: "feature", phases: ["scope", "implement", "test"] }, n);
  const scope = f.children.find((c: any) => c.kind === "scope");
  const impl = f.children.find((c: any) => c.kind === "implement");
  const out = await call({
    op: "update", id: scope.id, status: "done",
    verification: [{ criterion: scope.acceptance[0], evidence: "scope decisions written in docs/reports-scope.md" }],
  }, n);
  assertEquals(out.activated_next.map((t: any) => t.id), [impl.id], "next phase starts itself");
});

Deno.test("speed: auto-advance never bypasses completion gates", async () => {
  const n = ns();
  const a = (await call({ op: "add", title: "Gate chain A" }, n)).added;
  await call({ op: "add", title: "Gate chain B", depends_on: [a.id], acceptance: ["proof is shown"] }, n);
  await call({ op: "update", id: a.id, status: "done", evidence: "ran it" }, n);
  const err = await fails({ op: "update", id: (await call({ op: "list" }, n)).next.id, status: "done" }, n);
  assert(err.includes("acceptance evidence missing"), "the released task is still gated: " + err);
});

// ---------- better sub-tasks ----------

Deno.test("subtasks: one call decomposes a feature into (optionally chained) sub-tasks", async () => {
  const n = ns();
  const f = await call({ op: "add", title: "Import wizard", kind: "feature", phases: ["scope"] }, n);
  const out = await call({
    op: "add", parent: f.added.id, subtasks: ["Parse CSV uploads", "Map columns", "Validate rows"],
    chain: true,
  }, n);
  assertEquals(out.children.map((t: any) => t.title), ["Parse CSV uploads", "Map columns", "Validate rows"], "one task per entry");
  assertEquals(out.children[0].depends_on, undefined, "first is free");
  assertEquals(out.children[1].depends_on, [out.children[0].id], "chained on the previous");
  assertEquals(out.children[2].depends_on, [out.children[1].id], "chain keeps order");
  assertEquals(out.parent.kind, "feature", "parent re-rolled in the response");
  assert(out.quality, "decomposition reports quality");

  // Acceptance pairs by order when the counts match.
  const paired = await call({
    op: "add", parent: f.added.id, subtasks: ["Export PDF", "Export SVG"],
    acceptance: ["Export PDF writes a .pdf file with 4 pages", "Export SVG writes a .svg file under /tmp"],
  }, n);
  assert(paired.children[0].acceptance[0].includes("4 pages"), "criterion 1 paired to sub-task 1");
  assert(paired.children[1].acceptance[0].includes(".svg"), "criterion 2 paired to sub-task 2");

  // Chained sub-tasks roll forward with the same auto-advance.
  const done = await call({
    op: "update", id: out.children[0].id, status: "done",
    evidence: "parse step lands in src/import/csv.ts and is covered by tests/import_test.ts",
  }, n);
  assertEquals(done.activated_next.map((t: any) => t.id), [out.children[1].id], "chain sub-tasks auto-advance too");
});

Deno.test("subtasks: unchained entries are parallel work with no depends_on", async () => {
  const n = ns();
  const f = await call({ op: "add", title: "Polish settings page", kind: "feature", phases: ["scope"] }, n);
  const out = await call({ op: "add", parent: f.added.id, subtasks: ["Fix avatar crop", "Dark mode contrast"] }, n);
  assertEquals(out.children.map((t: any) => t.depends_on ?? null), [null, null], "parallel by default");
});
