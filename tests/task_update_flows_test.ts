// Task-board update flows that used to fail confusingly and made the board
// hard to operate from agent runs: blank titles rejected on update, empty
// evidence recorded as nothing, verification keyed by a paraphrased
// criterion silently unmatched, and missing-evidence errors that did not
// say how to record evidence. Regression tests for the fix.
// deno-lint-ignore-file no-explicit-any
import { executeTool, type ToolExecutionOk } from "../tools.ts";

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
  assert(!exec.ok, "expected the call to be refused, got: " + JSON.stringify((exec as any).result));
  return String((exec as any).error);
}
const ns = () => "taskflow-" + crypto.randomUUID();

Deno.test("update: blank/null title keeps the current title instead of failing with 'title is required'", async () => {
  const n = ns();
  const r = await call({ op: "add", title: "My task" }, n);
  for (const blank of ["", "   ", null, undefined]) {
    const out = await call({ op: "update", id: r.added.id, status: "active", ...(blank === undefined ? {} : { title: blank }) }, n);
    assert(out.updated.title === "My task", `title unchanged for ${JSON.stringify(blank)}`);
  }
  // A real rename still works.
  const renamed = await call({ op: "update", id: r.added.id, title: "Renamed task" }, n);
  assert(renamed.updated.title === "Renamed task", "rename works");
  // add still requires a title.
  assert((await fails({ op: "add", title: "   " }, n)).includes("title is required"), "add without a title is still refused");
});

Deno.test("update done without evidence: error says how to record it", async () => {
  const n = ns();
  const r = await call({ op: "add", title: "Scope thing", acceptance: ["Scope of X written down"] }, n);
  const err = await fails({ op: "update", id: r.added.id, status: "done" }, n);
  assert(err.includes("acceptance evidence missing"), "names the problem: " + err);
  assert(/evidence=/.test(err) && /verification/.test(err), "error explains evidence=/verification=: " + err);
});

Deno.test("update done with empty evidence: 'evidence is empty', not a phantom missing criterion", async () => {
  const n = ns();
  const r = await call({ op: "add", title: "Scope thing", acceptance: ["Scope of X written down"] }, n);
  const err = await fails({ op: "update", id: r.added.id, status: "done", evidence: "  " }, n);
  assert(/evidence is empty/.test(err), "empty evidence reported as empty: " + err);
  assert(!/acceptance evidence missing/.test(err), "not misreported as a missing criterion: " + err);
  // Empty evidence is harmless when every criterion already has proof.
  await call({ op: "update", id: r.added.id, status: "done", evidence: "README.md scope section: inputs S1-S3, outputs O1-O2, excludes Y" }, n);
});

Deno.test("update done: verification keyed by a paraphrased criterion is called out as unmatched", async () => {
  const n = ns();
  const r = await call({ op: "add", title: "Scope thing", acceptance: ["Scope of X written down: inputs, outputs"] }, n);
  const err = await fails({
    op: "update", id: r.added.id, status: "done",
    verification: [{ criterion: "Scope documented in README.md", evidence: "README.md section Scope: stars=10000" }],
  }, n);
  assert(/matches no acceptance criterion/.test(err), "mismatched key surfaced: " + err);
});

Deno.test("update done: verification matches case/quote/punctuation-insensitively and clipped restatements", async () => {
  const n = ns();
  const r = await call({
    op: "add", title: "Docs thing",
    acceptance: [`Scope of "Deep Dives" written down: inputs, outputs, boundaries`],
  }, n);
  const out = await call({
    op: "update", id: r.added.id, status: "done",
    verification: [{ criterion: `scope of deep dives written down: inputs outputs boundaries`, evidence: "README.md scope section lists inputs I1-I2, outputs O1-O2, excludes Z" }],
  }, n);
  assert(out.updated.status === "done", "mechanically restated key still counts");
});

Deno.test("add done with evidence= records proof, and the agent-team log flow completes", async () => {
  const n = ns();
  const r = await call({ op: "add", title: "Plain task", acceptance: ["tests pass"], status: "done", evidence: "deno test tests/plain_test.ts: 4 passed" }, n);
  assert(r.added.status === "done", "add done + evidence= lands done");
  const n2 = ns();
  const f = await call({ op: "add", kind: "feature", title: "Deep 3D Modern Research Quality Holographic Starfield Simulation", status: "active" }, n2);
  const scope = (f.children as any[])[0];
  const out = await call({
    op: "update", id: scope.id, status: "done", title: scope.title,
    evidence: "Scope documented in README.md Scope: stars=10000, distance 0.1-1000 km, blue-purple palette, speed 0.1-1.0 units/s; output depth-based starfield, parallax, additive glow; boundaries raw WebGL2, unit suffixes, DPR responsive, Dec 2026 standards; out of scope controls, physics, animation, multi-user",
  }, n2);
  assert(out.updated.status === "done", "scope phase settles with the documented scope as evidence");
});
