import { registryResponse } from "./registry_fixture.ts";
// deno-lint-ignore-file no-explicit-any
/** Workspace auto-fix server regressions:
 *  - semantic checks run offline from the local npm typescript libs (never CDN-gated)
 *  - app_debug / buildGate actively ask the connected browser runner to probe current
 *    files (even with the preview hidden) and never sleep when no runner exists
 *  - buildGate short-circuits on static errors, and cannot loop forever on a dead tab
 *  - the build gate's round extension is LIVE in both buffered and SSE loops, and SSE
 *    reports the real gate_round (previously copied by value: stuck at initial rounds / 0).
 */
import { app } from "../main.ts";
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { semanticCheck } from "../toolbox/semantic.ts";
import { buildGate } from "../toolbox/testing.ts";
import { workspaceSigFor } from "../toolbox/project.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const ns = (p: string) => ({ namespace: `${p}_${crypto.randomUUID().slice(0, 8)}` });
async function run(name: string, args: unknown, caps: Record<string, unknown>, admin = false): Promise<any> {
  const exec = await executeTool(name, args, { caps, admin });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}

Deno.test("autofix semantic: TS lib checks run with network disabled (no CDN dependency)", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new Error("network disabled"));
  try {
    const r = await semanticCheck(new Map([["app.js", 'const n = 1;\nn = 2;\ndocument.addEventListner("click", () => console.log(missingName));\n']]));
    const codes = r.diagnostics.map((d) => d.message.match(/TS(\d+)/)?.[1]);
    assert(codes.includes("2588") && codes.includes("2551") && codes.includes("2304"), `expected semantic diagnostics offline, got ${JSON.stringify(r)}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("autofix app_debug: returns immediately when no browser runner is connected", async () => {
  const caps = ns("ad_norun");
  await run("fs_write", { path: "index.html", content: "<p>hi</p>" }, caps);
  const t0 = performance.now();
  const r = await run("app_debug", { wait_ms: 3000 }, caps);
  const ms = performance.now() - t0;
  assert(ms < 1500, `app_debug slept ${Math.round(ms)}ms waiting for a runner that does not exist`);
  assert(r.runtime.status === "none", JSON.stringify(r.runtime));
});

Deno.test("autofix probe: app_debug nudges the browser runner via app_runner take and waits for its report", async () => {
  const caps = ns("ad_probe");
  await run("fs_write", { path: "index.html", content: '<script type="module" src="app.js"></script>' }, caps);
  await run("fs_write", { path: "app.js", content: 'document.querySelector("#nope").textContent = "x";\n' }, caps);
  // Heartbeat: browser is connected but its preview panel is hidden.
  await run("app_runner", { op: "take", wait_ms: 0 }, caps, true);
  const pending = run("app_debug", { wait_ms: 5000 }, caps);
  const taken = await run("app_runner", { op: "take", wait_ms: 2500 }, caps, true);
  assert(taken.probe?.sig, `expected app_runner take to hand out a probe request, got ${JSON.stringify(taken)}`);
  await run("app_report", { sig: taken.probe.sig, page: "index.html", errors: [{ message: "TypeError: Cannot set properties of null", path: "app.js", line: 1, kind: "exception" }] }, caps, true);
  const r = await pending;
  assert(r.runtime.status === "current" && r.ok === false, JSON.stringify(r).slice(0, 400));
  assert(r.runtime.errors[0]?.path === "app.js" && r.runtime.errors[0]?.excerpt, JSON.stringify(r.runtime.errors));
});

Deno.test("autofix gate: static errors short-circuit before any runtime wait; runtime probe feeds buildGate", async () => {
  const caps = ns("gate_probe");
  const startSig = await workspaceSigFor(caps);
  await run("app_runner", { op: "take", wait_ms: 0 }, caps, true); // runner alive
  await run("fs_write", { path: "index.html", content: '<script type="module" src="app.js"></script>' }, caps);
  await run("fs_write", { path: "app.js", content: "export const x = (;\n", mode: "append" }, caps);
  const t0 = performance.now();
  let g = await buildGate(caps, { startSig, waitRuntimeMs: 4000 });
  const staticMs = performance.now() - t0;
  assert(!g.done && /Static errors/.test(g.message!), String(g.message));
  assert(staticMs < 2500, `static-error gate should not wait for runtime; took ${Math.round(staticMs)}ms`);

  await run("fs_write", { path: "app.js", content: 'document.querySelector("#nope").click();\n' }, caps);
  const gatePromise = buildGate(caps, { startSig, waitRuntimeMs: 5000 });
  const taken = await run("app_runner", { op: "take", wait_ms: 2500 }, caps, true);
  assert(taken.probe?.sig, `buildGate should request a probe, got ${JSON.stringify(taken)}`);
  await run("app_report", { sig: taken.probe.sig, page: "index.html", errors: [{ message: "TypeError: null.click", path: "app.js", line: 1 }] }, caps, true);
  g = await gatePromise;
  assert(!g.done && /Runtime errors/.test(g.message!) && /null\.click/.test(g.message!), String(g.message));
});

Deno.test("autofix gate: actionable static warnings are surfaced once, then remain visible in summary", async () => {
  const caps = ns("gate_warnings");
  const startSig = await workspaceSigFor(caps);
  await run("fs_write", { path: "index.html", content: "<p>ok</p>" }, caps);
  await run("fs_write", { path: "src/types.ts", content: "const score: string = 7;\n" }, caps);
  const debug = await run("app_debug", { wait_ms: 0 }, caps);
  assert(debug.ok === false && debug.warning_count === 1 && /warning/.test(debug.next), JSON.stringify(debug));
  const first = await buildGate(caps, { startSig, tests: false, attempt: 0 });
  assert(!first.done && first.summary.static_warnings === 1 && /Static warnings \(1\)/.test(first.message!), JSON.stringify(first));
  assert(/TS2322/.test(first.message!), `warning gate must include exact TypeScript diagnostic: ${first.message}`);
  const second = await buildGate(caps, { startSig, tests: false, attempt: 1 });
  assert(second.done && second.summary.warning_status === "unresolved-after-review", JSON.stringify(second));
});

Deno.test("autofix gate: an unresponsive browser blocks at most once, never loops every round", async () => {
  const caps = ns("gate_dead");
  const startSig = await workspaceSigFor(caps);
  await run("fs_write", { path: "index.html", content: "<p>ok</p>" }, caps);
  // Client promised a runner at request start (caps.runner), but no browser answers.
  const rcaps = { ...caps, runner: true };
  // Prime a fresh heartbeat so round 1 genuinely believes a browser is present.
  await run("app_runner", { op: "take", wait_ms: 0 }, caps, true);
  const g0 = await buildGate(rcaps, { startSig, tests: false, waitRuntimeMs: 400, attempt: 0 });
  assert(!g0.done && /app_debug/.test(g0.message!), `first round should ask for runtime verification: ${JSON.stringify(g0)}`);
  const g1 = await buildGate(rcaps, { startSig, tests: false, waitRuntimeMs: 200, attempt: 1 });
  assert(g1.done && g1.summary.runtime_status === "unverified", `second round must not block forever: ${JSON.stringify(g1)}`);
});

Deno.test("autofix runner: long-poll refreshes its heartbeat while held so runnerAlive never flaps", async () => {
  const caps = ns("hb");
  const take = run("app_runner", { op: "take", wait_ms: 4000 }, caps, true);
  // Cross the 1.5s heartbeat-refresh threshold, then queue the job while
  // the same take is still held. Margins are wide (2.4s of slack after the
  // sleep) so scheduler delay under load cannot expire the held take
  // before the job is queued; pickup ends the take early on success.
  await new Promise((r) => setTimeout(r, 1600));
  await run("fs_write", { path: "index.html", content: "<p>hi</p>" }, caps);
  const testP = run("app_test", { steps: [{ expect: "p", text: "hi" }], timeout_ms: 5000 }, caps);
  const first = await take;
  const second = first.job ? { job: null } : await run("app_runner", { op: "take", wait_ms: 2500 }, caps, true);
  const job = first.job ?? second.job;
  assert(job, `held long-poll should pick up the queued job: ${JSON.stringify({ first, second })}`);
  await run("app_runner", { op: "done", id: job.id, result: { results: [{ name: "inline", kind: "ui", ok: true }] } }, caps, true);
  assert((await testP).ok === true, "queued test should complete");
});

// ---- Full chat-loop regressions: gate round extension + SSE gate_round ----
const realFetch = globalThis.fetch;
const encoder = new TextEncoder();
const AUTH = { authorization: `Bearer ${Deno.env.get("ROUTER_API_KEY") ?? "testkey"}` };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const toolRes = (name: string, args: unknown, id: string, stream: boolean) => {
  const call = { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
  if (!stream) return json({ id: "m", object: "chat.completion", created: 1, choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [call] } }] });
  return sse([{ tool_calls: [{ index: 0, ...call }] }], "tool_calls");
};
const answerRes = (content: string, stream: boolean) => {
  if (!stream) return json({ id: "m", object: "chat.completion", created: 1, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }] });
  return sse([{ content }], "stop");
};
function sse(deltas: Array<Record<string, unknown>>, finish: string): Response {
  const lines = [...deltas.map((d) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: d }] })}\n\n`), `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`, "data: [DONE]\n\n"];
  return new Response(new ReadableStream<Uint8Array>({ start(c) { for (const l of lines) c.enqueue(encoder.encode(l)); c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

let healthyUrl: string | null = null;
async function pickHealthyUrl(): Promise<string> {
  if (healthyUrl) return healthyUrl;
  const res = await registryResponse();
  const list = ((await res.json()) as { data: Array<{ url: string }> }).data;
  healthyUrl = list[Math.floor(list.length * 0.63)]?.url ?? list[0].url;
  return healthyUrl!;
}

for (const stream of [false, true]) {
  Deno.test({
    name: `autofix gate loop (${stream ? "sse" : "buffered"}): extends exhausted tool rounds live and fixes the app`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const good = await pickHealthyUrl();
      const seen: any[] = [];
      const session = `gate-live-${stream}-${crypto.randomUUID().slice(0, 8)}`;
      globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!init || init.method !== "POST") return Promise.resolve(json({ data: [] }));
        if (url !== good) return Promise.resolve(json({ error: "dead" }, 503));
        const payload = JSON.parse(String(init.body));
        const call = seen.length;
        seen.push(payload);
        // kono_rounds: 1 -> the single fs_write exhausts the initial tool budget.
        // index.html references missing app.js, so the gate MUST fire after "Done!"
        // and its extension MUST let call 2's fs_write execute.
        const out = [
          () => toolRes("fs_write", { path: "index.html", content: '<script type="module" src="app.js"></script>' }, "c1", stream),
          () => answerRes("Done!", stream),
          () => toolRes("fs_write", { path: "app.js", content: 'document.body.append("ok");\n' }, "c2", stream),
          () => answerRes("Now it is clean.", stream),
        ][Math.min(call, 3)]();
        return Promise.resolve(out);
      }) as typeof globalThis.fetch;
      try {
        const res = await app.fetch(new Request("https://router.test/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json", ...AUTH, "x-kono-session": session },
          body: JSON.stringify({ model: "free:code", stream, tools: "auto", kono_rounds: 1, messages: [{ role: "user", content: "build a sum app" }] }),
        }));
        if (stream) {
          const text = await res.text();
          const statuses = [...text.matchAll(/^data: (\{.*"type":"build_gate".*\})$/gm)].map((m) => JSON.parse(m[1]).kono);
          assert(statuses.length >= 1, `expected build_gate status frame in SSE:\n${text.slice(-1500)}`);
          assert(statuses[0].gate_round === 1, `SSE gate_round must be 1, got ${statuses[0].gate_round}`);
          assert(text.includes("Now it is clean."), `final SSE text missing fix:\n${text.slice(-1200)}`);
        } else {
          const data = await res.json() as any;
          assert(data.choices?.[0]?.message?.content === "Now it is clean.", `final: ${JSON.stringify(data.choices?.[0]?.message)} calls=${seen.length}`);
        }
        assert(seen.length === 4, `expected exactly 4 upstream calls (write, premature answer, fix write, clean answer); got ${seen.length}`);
        const gateTurn = seen[2].messages.at(-1);
        assert(gateTurn.role === "user" && /\[build gate\]/.test(gateTurn.content), `gate turn: ${JSON.stringify(gateTurn)}`);
        const read = await app.fetch(new Request("https://router.test/v1/tools/execute", {
          method: "POST",
          headers: { "content-type": "application/json", ...AUTH, "x-kono-session": session },
          body: JSON.stringify({ name: "fs_read", arguments: { path: "app.js" } }),
        }));
        const rj = await read.json() as any;
        assert(rj.results?.[0]?.ok === true, `gate-extended fs_write must actually execute: ${JSON.stringify(rj)}`);
      } finally {
        globalThis.fetch = realFetch;
      }
    },
  });
}

Deno.test("autofix freshness: a pre-call report with the same sig does not satisfy a live app_debug or forced gate", async () => {
  const caps = ns("fresh");
  const startSig = await workspaceSigFor(caps);
  await run("fs_write", { path: "index.html", content: "<p>ok</p>" }, caps);
  const { sig } = await run("fs_list", {}, caps);
  // Old report from before this turn (e.g. files went A -> B -> A, or an earlier session).
  await run("app_report", { sig, page: "index.html", errors: [] }, caps, true);
  await new Promise((r) => setTimeout(r, 30));
  await run("app_runner", { op: "take", wait_ms: 0 }, caps, true); // live browser heartbeat

  // 1) Unresponsive browser: forced/waiting gate must not rubber-stamp the pre-gate report.
  const turnStart = Date.now();
  const g0 = await buildGate(caps, { startSig, force: true, tests: false, waitRuntimeMs: 350, attempt: 0, sinceAt: turnStart });
  assert(!g0.done && g0.summary.runtime_status === "pending", `pre-gate report must not satisfy forced gate: ${JSON.stringify(g0)}`);
  // Attempt 1 still refuses to loop on a dead tab.
  const g1 = await buildGate(caps, { startSig, force: true, tests: false, waitRuntimeMs: 150, attempt: 1, sinceAt: turnStart });
  assert(g1.done && g1.summary.runtime_status === "unverified", `attempt 1 must cap at unverified: ${JSON.stringify(g1)}`);

  // 2) Responsive browser: app_debug must nudge a probe even though sig already matches,
  //    and wait until a post-call report lands.
  const dbg = run("app_debug", { wait_ms: 4000 }, caps);
  const taken = await run("app_runner", { op: "take", wait_ms: 2500 }, caps, true);
  assert(taken.probe?.sig === sig, `same-sig cached report must still trigger a probe: ${JSON.stringify(taken)}`);
  await run("app_report", { sig: taken.probe.sig, page: "index.html", errors: [] }, caps, true);
  const r = await dbg;
  assert(r.runtime.status === "current" && r.runtime_verified === true, JSON.stringify(r.runtime));

  // 3) Forced gate now passes on the fresh report.
  const g2 = await buildGate(caps, { startSig, force: true, tests: false, waitRuntimeMs: 1500, attempt: 0, sinceAt: turnStart });
  assert(g2.done && g2.summary.runtime_status === "current", `fresh post-gate report should pass: ${JSON.stringify(g2)}`);
});
