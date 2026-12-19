import { registryResponse } from "./registry_fixture.ts";
// deno-lint-ignore-file no-explicit-any
/**
 * Tool Plane (ASCK-T v1) integration tests — the build gate, agent teams, and
 * the per-request call guard, through the real Hono app against a fully mocked
 * upstream registry. No external network is used: globalThis.fetch is replaced.
 *
 * Split from tests/tool_plane_test.ts (Packet 3, cleanup-round-1).
 *
 * Run: deno test --unstable-kv -A tests/
 */
import { app } from "../main.ts";
import { getTrace } from "../trace.ts";
import { REQUEST_POLICY } from "../engine/request-policy.ts";
import { registerTool, unregisterTool } from "../tools.ts";

const realFetch = globalThis.fetch;
const encoder = new TextEncoder();

interface MockState {
  urls: Set<string>;
  chatUrls: Set<string>;
  calls: number;
  responder: (url: string, init: RequestInit | undefined) => Response;
}

let mock: MockState;

function installMock(responder: MockState["responder"]): MockState {
  mock = { urls: new Set(), chatUrls: new Set(), calls: 0, responder };
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    mock.calls++;
    mock.urls.add(url);
    if (init?.method === "POST") mock.chatUrls.add(url);
    return Promise.resolve(mock.responder(url, init));
  }) as typeof globalThis.fetch;
  return mock;
}

function restoreMock() {
  globalThis.fetch = realFetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function dead(_url: string, init?: RequestInit): Response {
  // Discovery must still succeed (with an empty catalog) so the sweep can build
  // synthetic candidates; every chat POST is refused.
  if (!init || init.method !== "POST") return jsonResponse({ data: [] });
  return jsonResponse({ error: { message: "upstream unavailable" } }, 503);
}

/** One healthy endpoint; every POST to it is recorded and answered in order. */
function scripted(good: string, respond: (payload: any, call: number) => Response, seen?: any[]) {
  return (url: string, init?: RequestInit) => {
    if (!init || init.method !== "POST") return jsonResponse({ data: [] });
    if (url !== good) return jsonResponse({ error: "dead" }, 503);
    const payload = JSON.parse(String(init.body));
    const call = seen?.length ?? 0;
    seen?.push(payload);
    return respond(payload, call);
  };
}

function sseOf(deltas: Array<Record<string, unknown>>, finish = "stop"): Response {
  const lines = [
    ...deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const l of lines) ctrl.enqueue(encoder.encode(l));
      ctrl.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** An upstream completion that asks for a tool call instead of answering. */
function toolCallCompletion(name: string, args: string, id = "call_plane_1"): Response {
  return jsonResponse({
    id: "mock",
    object: "chat.completion",
    created: 1,
    choices: [{
      index: 0,
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
      },
    }],
  });
}

function answerCompletion(content: string): Response {
  return jsonResponse({
    id: "mock",
    object: "chat.completion",
    created: 1,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
  });
}

// The suite authenticates with the key it configures: without a key these
// requests ride the anonymous free tier (50/day per IP in shared KV) and the
// edge rate bucket, which made the tail of this file fail with 429s once the
// free tier shipped. Production behavior is unchanged; tests just present
// the credential they already set in the environment.
const AUTH: Record<string, string> = {
  authorization: `Bearer ${Deno.env.get("ROUTER_API_KEY") ?? "testkey"}`,
};

function chatRequest(body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request("https://router.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...AUTH, ...headers },
    body: JSON.stringify(body),
  });
}

async function asJson(res: Response): Promise<any> {
  return await res.json() as any;
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}): Promise<any> {
  const res = await app.fetch(new Request(`https://router.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...AUTH, ...headers },
    body: JSON.stringify(body),
  }));
  if (res.status !== 200) throw new Error(`${path} -> status ${res.status}`);
  return await asJson(res);
}

async function getJson(path: string, headers: Record<string, string> = {}): Promise<any> {
  const res = await app.fetch(new Request(`https://router.test${path}`, { headers: { ...AUTH, ...headers } }));
  if (res.status !== 200) throw new Error(`${path} -> status ${res.status}`);
  return await asJson(res);
}

function execute(body: unknown, headers: Record<string, string> = {}): Promise<any> {
  return postJson("/v1/tools/execute", body, headers);
}

// KV keeps a long-lived resource open and background skill writes may outlive a
// test, so the sanitizers are relaxed exactly as the dispatch suite does.
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

let healthyUrl: string | null = null;
async function pickHealthyUrl(): Promise<string> {
  if (healthyUrl) return healthyUrl;
  const data = await (await registryResponse()).json();
  const list = data.data as Array<{ url: string }>;
  healthyUrl = list[Math.floor(list.length * 0.63)]?.url ?? list[0].url;
  return healthyUrl!;
}

/** Set an env var for the duration of `fn`, restoring the previous value. */
function withEnv(name: string, value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = Deno.env.get(name);
  if (value === undefined) Deno.env.delete(name);
  else Deno.env.set(name, value);
  return fn().finally(() => {
    if (prev === undefined) Deno.env.delete(name);
    else Deno.env.set(name, prev);
  });
}

/** Chat-path learning is deliberately fire-and-forget; poll until it lands. */
async function until<T>(probe: () => Promise<T>, want: (value: T) => boolean, what: string, tries = 30): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < tries; i++) {
    last = await probe();
    if (want(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`${what} never settled: ${JSON.stringify(last)?.slice(0, 300)}`);
}

// ---------------------------------------------------------------------------
// Build gate and agent teams
// ---------------------------------------------------------------------------

test("the build gate sends an agent that broke the workspace back to work until it is clean", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  const session = "gate-" + crypto.randomUUID().slice(0, 8);
  installMock(scripted(good, (_p, call) => [
    () => toolCallCompletion("fs_write", JSON.stringify({ path: "index.html", content: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sum</title><style>*,*::before,*::after{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;color-scheme:light dark}main{max-width:60rem;margin:auto;padding:1rem}:focus-visible{outline:2px solid currentColor;outline-offset:2px}@media (max-width:40rem){main{padding:.5rem}}@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}</style></head><body><header><h1>Sum</h1></header><main><p>ok</p></main><footer>done</footer><script type="module" src="app.js"></script></body></html>' })),
    () => toolCallCompletion("fs_write", JSON.stringify({ path: "app.js", content: "export const total = (a, b => a + b;\n", mode: "append" })),
    () => answerCompletion("All done."),
    () => toolCallCompletion("fs_write", JSON.stringify({ path: "app.js", content: "export const total = (a, b) => a + b;\n" })),
    () => answerCompletion("Fixed the syntax error; the build is clean."),
  ][Math.min(call, 4)](), seen));
  try {
    const res = await app.fetch(chatRequest({ model: "free:smart", stream: false, tools: "auto", messages: [{ role: "user", content: "build a sum app" }] }, { "x-kono-session": session }));
    const data = await asJson(res);
    if (data.choices?.[0]?.message?.content !== "Fixed the syntax error; the build is clean.") throw new Error(`final ${JSON.stringify(data.choices?.[0]?.message)}`);
    if (seen.length < 5) throw new Error(`upstream calls ${seen.length}`);
    const gateTurn = seen[3].messages.at(-1);
    if (gateTurn.role !== "user" || !/\[build gate\]/.test(gateTurn.content) || !/app\.js:1/.test(gateTurn.content)) throw new Error(`gate turn ${JSON.stringify(gateTurn)}`);
    if (seen[3].messages.at(-2).content !== "All done.") throw new Error("the premature answer stays in the transcript");
    // Every later user turn is a sign-off ladder prompt (task gate for the
    // auto-created file tasks, readme gate, section review) pushing back on
    // the premature completion claim until the gate finally passes; tool
    // result turns (the fix landing) sit between them.
    for (const p of seen.slice(4)) {
      const last = p.messages.at(-1);
      if (last.role !== "user") continue;
      if (!/\[(?:build gate|task gate|readme gate|section review)\]|Workspace work must be tracked|Incomplete tasks/.test(String(last.content))) {
        throw new Error(`non-gate round ${JSON.stringify(last).slice(0, 200)}`);
      }
    }
    if (!data.kono.tools_executed.some((e: any) => e.tool === "build_gate")) throw new Error(`no gate in log ${JSON.stringify(data.kono.tools_executed)}`);
    // kono_gate:false opts out: the same broken build ends at the first answer.
    seen.length = 0;
    const off = await asJson(await app.fetch(chatRequest({ model: "free:smart", stream: false, tools: "auto", kono_gate: false, messages: [{ role: "user", content: "again" }] }, { "x-kono-session": session + "b" })));
    if (off.choices?.[0]?.message?.content !== "All done." || seen.length !== 3) throw new Error(`opt-out ${seen.length} ${JSON.stringify(off.choices?.[0]?.message)}`);
  } finally {
    restoreMock();
  }
});

test("agent_team runs sub-agents through the router in the caller's session, one level deep", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  const session = "team-" + crypto.randomUUID().slice(0, 8);
  installMock(scripted(good, (p) => {
    const sub = p.messages.some((m: any) => m.role === "system" && /builder agent on a team/.test(String(m.content)));
    const tools = p.messages.filter((m: any) => m.role === "tool").length;
    if (sub) return tools === 0 ? toolCallCompletion("fs_write", JSON.stringify({ path: "notes/plan.md", content: "# plan\n" }), "call_sub") : answerCompletion("Wrote notes/plan.md.");
    return tools === 0 ? toolCallCompletion("agent_team", JSON.stringify({ agents: [{ role: "builder", task: "Write notes/plan.md with a heading." }] })) : answerCompletion("The team wrote the plan.");
  }, seen));
  try {
    const data = await asJson(await app.fetch(chatRequest({ model: "free:smart", stream: false, tools: "auto", messages: [{ role: "user", content: "plan it with a team" }] }, { "x-kono-session": session })));
    if (data.choices?.[0]?.message?.content !== "The team wrote the plan.") throw new Error(`final ${JSON.stringify(data.choices?.[0]?.message)}`);
    const subCalls = seen.filter((p) => p.messages.some((m: any) => /builder agent on a team/.test(String(m.content))));
    if (subCalls.length !== 2) throw new Error(`sub-agent upstream calls ${subCalls.length}`);
    if (subCalls[0].tools.some((t: any) => t.function?.name === "agent_team")) throw new Error("sub-agents must not see agent_team");
    if (!seen[0].tools.some((t: any) => t.function?.name === "agent_team")) throw new Error("the lead agent should have agent_team");
    // The sign-off ladder can send the lead further rounds after the team
    // report; the report is the round whose last message is the agent_team
    // tool result, not necessarily the final round.
    const teamRound = [...seen].reverse().find((p) => {
      const last = p.messages.at(-1);
      return last?.role === "tool" && /"reports"\s*:/.test(String(last.content));
    });
    if (!teamRound) throw new Error("no agent_team result round in " + seen.length);
    const report = JSON.parse(teamRound.messages.at(-1).content);
    if (report.reports?.[0]?.content !== "Wrote notes/plan.md." || report.reports[0].ok !== true) throw new Error(`report ${JSON.stringify(report).slice(0, 300)}`);
    const read = await postJson("/v1/tools/execute", { calls: [{ name: "fs_read", arguments: { path: "notes/plan.md" } }] }, { "x-kono-session": session });
    if (read.results?.[0]?.result?.content !== "# plan\n") throw new Error(`shared workspace ${JSON.stringify(read).slice(0, 300)}`);
  } finally {
    restoreMock();
  }
});

// ---------------------------------------------------------------------------
// Per-request call guard: identical-call memory in executeOwnedToolCalls.
// ---------------------------------------------------------------------------

test("call guard: identical failures blocked, deterministic results replayed, world changes invalidate", async () => {
  const { executeOwnedToolCalls } = await import("../routes/chat-dispatch.ts");
  let detRuns = 0;
  let failRuns = 0;
  registerTool({
    name: "guard_det",
    kind: "compute",
    deterministic: true,
    description: "test-only deterministic tool",
    parameters: { type: "object", properties: { x: { type: "number" } }, additionalProperties: false },
    run: (args: any) => { detRuns++; return { n: detRuns, x: args.x }; },
  });
  registerTool({
    name: "guard_fail",
    kind: "compute",
    description: "test-only always-failing tool",
    parameters: { type: "object", properties: { x: { type: "number" } }, additionalProperties: false },
    run: () => { failRuns++; throw new Error("guard boom"); },
  });
  registerTool({
    name: "fs_guard_touch",
    kind: "compute",
    description: "test-only stateful tool (runtime-registered tools are treated as mutating)",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    // dynamic: runtime-registered/forged tools are treated as mutating by
    // isMutatingTool, so a success bumps the guard's world.
    dynamic: true,
    run: () => ({ touched: true }),
  });
  try {
    const ac = new AbortController();
    const call = (id: string, name: string, args: unknown) => ({ id, name, arguments: args });

    // Identical failure: executed once, then blocked without re-executing.
    const r1 = await executeOwnedToolCalls([call("a1", "guard_fail", { x: 1 })], { signal: ac.signal });
    if (r1.executed[0]?.ok !== false || (failRuns as number) !== 1) throw new Error(`first failure ${JSON.stringify(r1.executed)} runs=${failRuns}`);
    const r2 = await executeOwnedToolCalls([call("a2", "guard_fail", { x: 1 })], { signal: ac.signal });
    if ((failRuns as number) !== 1) throw new Error(`identical failure re-executed (runs=${failRuns})`);
    if (!String(r2.messages[0]?.content).includes("REPEATED_CALL")) throw new Error(`repeat not escalated: ${String(r2.messages[0]?.content).slice(0, 160)}`);
    // Different arguments execute again.
    await executeOwnedToolCalls([call("a3", "guard_fail", { x: 2 })], { signal: ac.signal });
    if ((failRuns as number) !== 2) throw new Error(`changed args should execute (runs=${failRuns})`);
    // A successful stateful call changes the world: the blocked call may retry.
    await executeOwnedToolCalls([call("a4", "fs_guard_touch", {})], { signal: ac.signal });
    await executeOwnedToolCalls([call("a5", "guard_fail", { x: 1 })], { signal: ac.signal });
    if ((failRuns as number) !== 3) throw new Error(`world change should unblock the retry (runs=${failRuns})`);

    // Deterministic twins in one round execute once; a later round replays.
    const ac2 = new AbortController();
    const d1 = await executeOwnedToolCalls([call("b1", "guard_det", { x: 7 }), call("b2", "guard_det", { x: 7 })], { signal: ac2.signal });
    if ((detRuns as number) !== 1) throw new Error(`twins executed ${detRuns} times`);
    if (d1.messages[0]?.content !== d1.messages[1]?.content) throw new Error("twin results differ");
    const d2 = await executeOwnedToolCalls([call("b3", "guard_det", { x: 7 })], { signal: ac2.signal });
    if ((detRuns as number) !== 1) throw new Error(`deterministic repeat re-executed (runs=${detRuns})`);
    if (d2.messages[0]?.content !== d1.messages[0]?.content) throw new Error("replay content differs");

    // Third distinct failure of one tool in a request earns the router note.
    const ac3 = new AbortController();
    await executeOwnedToolCalls([call("c1", "guard_fail", { x: 11 })], { signal: ac3.signal });
    await executeOwnedToolCalls([call("c2", "guard_fail", { x: 12 })], { signal: ac3.signal });
    const third = await executeOwnedToolCalls([call("c3", "guard_fail", { x: 13 })], { signal: ac3.signal });
    if (!String(third.messages[0]?.content).includes("[router]")) throw new Error(`no escalation note on third failure: ${String(third.messages[0]?.content).slice(0, 200)}`);
  } finally {
    unregisterTool("guard_det");
    unregisterTool("guard_fail");
    unregisterTool("fs_guard_touch");
  }
});