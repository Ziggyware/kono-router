// Things that must not wait forever: the task gate, workspace tool calls, the
// build chain and the turn-end probe.
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { buildGate } from "../toolbox/testing.ts";
import { workspaceSigFor } from "../toolbox/project.ts";

function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }
// deno-lint-ignore no-explicit-any
async function run(name: string, args: unknown, caps: Record<string, unknown>, admin = false): Promise<any> {
  const exec = await executeTool(name, args, { caps, admin });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
const read = (p: string) => Deno.readTextFile(new URL(`../${p}`, import.meta.url));

Deno.test("task gate: asks twice about the same open tasks, then parks them as blocked and lets the run finish", async () => {
  const caps = { namespace: `hang_${crypto.randomUUID().slice(0, 8)}` };
  const start = await workspaceSigFor(caps);
  await run("fs_write", { path: "index.html", content: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hang</title></head><body><main><h1>Hang</h1></main></body></html>\n' }, caps);
  const { sig } = await run("fs_list", {}, caps);
  await run("app_report", { sig, page: "index.html", errors: [] }, caps, true);
  const t = await run("task", { op: "add", title: "never finished task", status: "active" }, caps);
  const id = t.added.id as string;
  const ask = () => buildGate(caps, { startSig: start, tests: false });
  let g = await ask();
  assert(!g.done && /\[task gate\]/.test(g.message!) && /never finished task/.test(g.message!), String(g.message));
  g = await ask();
  assert(!g.done && /last time this gate asks/.test(g.message!), "second ask warns it is the last: " + String(g.message));
  g = await ask();
  assert(!/\[task gate\]/.test(g.message ?? ""), "third round is no longer held by the task gate: " + String(g.message));
  const board = await run("task", { op: "list" }, caps);
  const parked = (board.tasks ?? board.list ?? []).find((x: { id: string }) => x.id === id);
  assert(parked && parked.status === "blocked" && /Left open at the end of the run/.test(parked.notes ?? ""), JSON.stringify(board).slice(0, 600));
});

Deno.test("task gate: progress resets the question (a changed open set is asked afresh)", async () => {
  const caps = { namespace: `hang_${crypto.randomUUID().slice(0, 8)}` };
  const start = await workspaceSigFor(caps);
  await run("fs_write", { path: "index.html", content: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hang</title></head><body><main><h1>Hang</h1></main></body></html>\n' }, caps);
  const { sig } = await run("fs_list", {}, caps);
  await run("app_report", { sig, page: "index.html", errors: [] }, caps, true);
  const a = await run("task", { op: "add", title: "first open task", status: "active" }, caps);
  await buildGate(caps, { startSig: start, tests: false });
  await buildGate(caps, { startSig: start, tests: false });
  await run("task", { op: "add", title: "second open task", status: "active" }, caps);
  const g = await buildGate(caps, { startSig: start, tests: false });
  assert(!g.done && /\[task gate\]/.test(g.message!) && /second open task/.test(g.message!), "a new open task is asked about again: " + String(g.message));
  assert(a.added.id, "fixture");
});

Deno.test("UI: every workspace tool call has a deadline, builds are released, the turn probe is capped", async () => {
  const core = await read("ui/core.js");
  assert(/timeoutMs > 0 \? timeoutMs : 1800 \* 1000/.test(core), "req honours timeoutMs");
  const ws = await read("ui/workspace.js");
  const calls = ws.match(/req\("\/v1\/tools\/execute"[^\n]*\n?[^\n]*/g) ?? [];
  assert(calls.length >= 3 && calls.every((c) => /timeoutMs/.test(c)), `all workspace tool calls carry timeoutMs:\n${calls.join("\n")}`);
  assert(/app_runner: 60_000/.test(ws), "the runner's long poll is bounded (a hung poll left jobBusy set forever)");
  const prelude = await read("ui/workspace-prelude.js");
  assert(/Promise\.race\(\[work, stuck\]\)/.test(prelude) && /buildCapMs \?\? 120000/.test(prelude) && /release\(\)/.test(prelude), "wspBuild watchdog");
  const complete = await read("ui/chat-complete.js");
  assert(/timing_turn_probe_cap/.test(complete) && /timeoutMs: 300000/.test(complete), "turn-end probe and tool answers are bounded");
});

// The watchdog itself, with a stalled build: joins resolve, the next build starts.
Deno.test("wspBuild watchdog releases a stalled build for everyone waiting on it", async () => {
  const src = await read("ui/workspace-prelude.js");
  const start = src.indexOf("function wspBuild(");
  const end = src.indexOf("async function wspBuildOnce(");
  assert(start > 0 && end > start, "found wspBuild");
  const logs: Array<{ text: string; noFix?: boolean }> = [];
  const wsp = { building: false, settle: null as Promise<unknown> | null, queued: false, pendingBuild: false, probe: true, buildCapMs: 40, run: { settled: false } as { settled: boolean } | null };
  let calls = 0;
  const factory = new Function("wsp", "wspLog", "wspConBadge", "wspBuildOnce", "wspRunSettled", "wspPreviewVisible", `${src.slice(start, end)}; return wspBuild;`);
  const wspBuild = factory(wsp, (d: { text: string }) => logs.push(d), () => {}, () => { calls++; return calls === 1 ? new Promise(() => {}) : Promise.resolve(); }, () => Promise.resolve(), () => true);
  const first = wspBuild(true);
  const joined = wspBuild(true);
  await Promise.race([Promise.all([first, joined]), new Promise((_, no) => setTimeout(() => no(new Error("stalled build never released its waiters")), 1500))]);
  assert(!wsp.building && wsp.settle === null, "released");
  assert(logs.some((l) => /did not finish within/.test(l.text) && l.noFix), JSON.stringify(logs));
  assert(wsp.run?.settled === true, "run marked settled so auto-fix does not wait on it");
  await wspBuild(true); // a fresh build runs normally
  assert(calls >= 2, "next build ran");
});
