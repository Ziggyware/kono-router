import { registryResponse } from "./registry_fixture.ts";
// deno-lint-ignore-file no-explicit-any
/**
 * Tool Plane (ASCK-T v1) integration tests — compounding intelligence and
 * routing: skill memory that compounds across requests, and the mesh learning
 * which tuples emit valid tool calls. The skill-compounding test and the
 * tuple-posterior test share router-side learning state, so they stay in this
 * one file; do not split them apart.
 * No external network is used: globalThis.fetch is replaced.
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
// Compounding intelligence
// ---------------------------------------------------------------------------

test("skill memory compounds: repeated executions move calls, competence and latency", async () => {
  installMock(dead);
  try {
    const tool = "crypto";
    for (let i = 0; i < 6; i++) {
      await execute({ name: tool, arguments: { op: "digest", algorithm: "sha-256", data: `sample-${i}` } });
    }
    // One repaired call (single quotes) and one schema failure (missing `data`).
    const repairedCall = await execute({ name: tool, arguments: "{'op': 'digest', 'algorithm': 'sha-256', 'data': 'abc'}" });
    if (repairedCall.results[0].strategy !== "repair") throw new Error(`strategy ${repairedCall.results[0].strategy}`);
    await execute({ name: tool, arguments: { op: "not_an_op" } });

    const data = await getJson("/v1/tools");
    const skill = data.skills[tool];
    if (!skill) throw new Error(`no skill record for ${tool}`);
    if (!(skill.calls >= 8)) throw new Error(`calls ${skill.calls}`);
    if (!(skill.errors >= 1)) throw new Error(`errors ${skill.errors}`);
    if (!(skill.repair_rate > 0 && skill.repair_rate < 1)) throw new Error(`repair_rate ${skill.repair_rate}`);
    if (!(skill.competence > 0 && skill.competence < 1)) throw new Error(`competence ${skill.competence}`);
    if (!(skill.success_rate > skill.competence)) throw new Error("competence is not a lower bound on success");
    if (!(skill.p50_ms > 0 && skill.p95_ms >= skill.p50_ms && skill.p99_ms >= skill.p95_ms)) {
      throw new Error(`latency quantiles ${JSON.stringify(skill)}`);
    }
    if (!skill.top_errors.some((e: any) => e.code === "INVALID_ARGUMENTS")) {
      throw new Error(`top_errors ${JSON.stringify(skill.top_errors)}`);
    }
    if (!(skill.stale_hours >= 0)) throw new Error(`stale_hours ${skill.stale_hours}`);

    // The registry entry carries the same summary and the totals aggregate it.
    const entry = data.data.find((t: any) => t.name === tool);
    if (entry.skill?.calls !== skill.calls) throw new Error("registry skill disagrees with the summary");
    if (!(data.totals.calls >= skill.calls)) throw new Error(`totals.calls ${data.totals.calls}`);
    if (!(data.totals.errors >= skill.errors)) throw new Error(`totals.errors ${data.totals.errors}`);
    if (!(data.totals.repairs >= 1)) throw new Error(`totals.repairs ${data.totals.repairs}`);
    if (!(data.totals.tools >= 19)) throw new Error(`totals.tools ${data.totals.tools}`);
    if (data.totals.instrumented < 1) throw new Error("no instrumented tools");
  } finally {
    restoreMock();
  }
});

test("mesh introspection tools answer from live router state", async () => {
  installMock(dead);
  try {
    const data = await execute({
      calls: [
        { id: "h", name: "router_health", arguments: { section: "tool_plane" } },
        { id: "c", name: "router_catalog", arguments: { mode: "tools", limit: 3 } },
        { id: "m", name: "router_models", arguments: { limit: 5 } },
        { id: "l", name: "router_lane", arguments: { prompt: "write a python function", with_tools: true } },
        { id: "e", name: "router_endpoints", arguments: { limit: 2 } },
        { id: "cap", name: "router_capabilities", arguments: {} },
      ],
    });
    if (data.ok !== true) throw new Error(`mesh tools failed: ${JSON.stringify(data.results).slice(0, 500)}`);
    const [health, catalog, models, lane, endpoints, caps] = data.results;

    if (health.result?.tool_plane?.name !== "ASCK-T v2") {
      throw new Error(`router_health ${JSON.stringify(health.result).slice(0, 240)}`);
    }
    if (!(health.result.tool_plane.builtin_tools >= 19)) throw new Error(`builtin_tools ${health.result.tool_plane.builtin_tools}`);

    if (catalog.result?.mode !== "tools" || catalog.result?.lane !== "free:tools") {
      throw new Error(`router_catalog ${JSON.stringify(catalog.result).slice(0, 240)}`);
    }
    if (!(Array.isArray(catalog.result.candidates) && catalog.result.candidates.length <= 3)) {
      throw new Error(`router_catalog candidates ${JSON.stringify(catalog.result.candidates).slice(0, 200)}`);
    }
    const top = catalog.result.candidates[0];
    if (typeof top?.tool_competence !== "number" || typeof top?.tool_pulls !== "number") {
      throw new Error(`tool evidence missing from the ranking: ${JSON.stringify(top)}`);
    }

    if (!(models.result?.data?.length > 0) || !(models.result.total >= models.result.returned)) {
      throw new Error(`router_models ${JSON.stringify(models.result).slice(0, 240)}`);
    }
    if (lane.result?.tool_aware !== true || typeof lane.result?.mode !== "string") {
      throw new Error(`router_lane ${JSON.stringify(lane.result).slice(0, 240)}`);
    }
    if (!(Array.isArray(lane.result.candidates))) throw new Error("router_lane returned no candidates");
    if (!(endpoints.result?.configured_endpoints >= 100)) {
      throw new Error(`router_endpoints ${JSON.stringify(endpoints.result).slice(0, 240)}`);
    }
    if (!(caps.result?.tools?.length > 0) || !(caps.result.count >= 14)) {
      throw new Error(`router_capabilities ${JSON.stringify(caps.result).slice(0, 240)}`);
    }
    if (caps.result.tools.some((t: any) => t.admin)) throw new Error("capabilities exposed an admin tool to a model");
  } finally {
    restoreMock();
  }
});

// ---------------------------------------------------------------------------
// Routing: the mesh learns which tuples emit valid tool calls
// ---------------------------------------------------------------------------

test("GET /health publishes the tool plane and a tool-ranked best-of list", async () => {
  installMock(dead);
  try {
    const data = await getJson("/health");
    if (data.tool_plane?.name !== "ASCK-T v2") throw new Error(`tool_plane ${JSON.stringify(data.tool_plane)}`);
    if (!(data.tool_plane.builtin_tools >= 19)) throw new Error(`builtin_tools ${data.tool_plane.builtin_tools}`);
    if (data.tool_plane.agent_rounds !== 32) throw new Error(`agent_rounds ${data.tool_plane.agent_rounds}`);
    if (data.tool_plane.auto_tools < 5) throw new Error(`auto_tools ${data.tool_plane.auto_tools}`);
    if (typeof data.tool_plane.learning !== "string") throw new Error("learning not described");
    if (!Array.isArray(data.current_best_tools)) throw new Error("missing current_best_tools");
    if (typeof data.engine !== "string" || !/toolbox|toolplane/.test(data.engine)) throw new Error(`engine ${data.engine}`);

    const models = await getJson("/v1/models");
    const ids = (models.data ?? []).map((m: any) => m.id);
    if (!ids.includes("free:tools")) throw new Error(`free:tools alias missing from ${JSON.stringify(ids.slice(0, 12))}`);
  } finally {
    restoreMock();
  }
});

test("free:tools routes through the tool-aware lane and completes", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () => answerCompletion("tool lane answer"), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:tools", stream: false, tools: "auto",
      messages: [{ role: "user", content: "what can you call?" }],
    }));
    const data = await asJson(res);
    if (data.kono?.degraded === true) throw new Error(`degraded: ${JSON.stringify(data.kono)}`);
    if (data.choices?.[0]?.message?.content !== "tool lane answer") throw new Error(JSON.stringify(data.choices?.[0]));
    if (!(seen[0].tools?.length > 0)) throw new Error("tools not declared on the tool lane");
    if (typeof data.telemetry.tool_competence !== "number" || typeof data.telemetry.tool_pulls !== "number") {
      throw new Error(`telemetry ${JSON.stringify(data.telemetry)}`);
    }
  } finally {
    restoreMock();
  }
});

test("chat traffic teaches the winning tuple's tool posterior", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, (_p, call) =>
    call % 2 === 0
      ? toolCallCompletion("data", '{"op":"validate","data":{"a":1},"schema":{"type":"object"}}', `call_v${call}`)
      : answerCompletion("valid"), seen));
  try {
    const first = await postJson("/v1/chat/completions", {
      model: "free:smart", stream: false, kono_tools: ["data"],
      messages: [{ role: "user", content: "validate this" }],
    });
    if (first.choices[0].message.content !== "valid") throw new Error(JSON.stringify(first.choices[0]));
    if (seen.length !== 2) throw new Error(`expected 2 upstream calls, saw ${seen.length}`);
    if (typeof first.telemetry.tool_competence !== "number") throw new Error("competence not reported");

    // The tool itself is instrumented synchronously enough to poll.
    const skill = await until(
      async () => (await getJson("/v1/tools")).skills?.data,
      (s: any) => Boolean(s) && s.calls >= 1 && s.errors === 0,
      "data skill",
    );
    if (!(skill.competence > 0)) throw new Error(`competence never moved: ${JSON.stringify(skill)}`);

    // The tuple-level posterior is written in the background, so a later
    // request has to see it: that is the compounding part of the design.
    const later = await until(
      () => postJson("/v1/chat/completions", {
        model: "free:smart", stream: false, kono_tools: ["data"],
        messages: [{ role: "user", content: "validate this again" }],
      }),
      (d: any) => Number(d.telemetry?.tool_pulls ?? 0) >= 1 && Number(d.telemetry?.tool_competence ?? 0) > 0,
      "tuple tool competence",
    );
    if (later.choices[0].message.content !== "valid") throw new Error("polling changed the answer");

    // And the tool-ranked lane has to be able to surface that evidence.
    const catalog = await execute({ name: "router_catalog", arguments: { mode: "tools", limit: 50 } });
    const rows = catalog.results[0].result.candidates as any[];
    if (!rows.some((r) => Number(r.tool_pulls ?? 0) >= 1)) {
      throw new Error(`no tuple in the tool lane shows learned evidence: ${JSON.stringify(rows.slice(0, 3))}`);
    }
  } finally {
    restoreMock();
  }
});

test("tool rounds and direct executions are traced inside the request trace", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, (_p, call) =>
    call === 0 ? toolCallCompletion("crypto", '{"op":"digest","algorithm":"sha-256","data":"abc"}') : answerCompletion("hashed"), seen));
  try {
    const data = await postJson("/v1/chat/completions", {
      model: "free:smart", stream: false, tools: "auto", messages: [{ role: "user", content: "hash abc" }],
    });
    const traceId = data.kono?.trace_id;
    if (!traceId) throw new Error("no trace id");

    // router_trace is admin-only and the guard is fail-closed: pin a
    // test secret when the ambient environment has none.
    let adminSecret = Deno.env.get("ADMIN_SECRET");
    if (!adminSecret?.trim()) {
      adminSecret = "tool-plane-learning-test-admin";
      Deno.env.set("ADMIN_SECRET", adminSecret);
    }
    const adminHeaders: Record<string, string> = { "x-admin-secret": adminSecret };
    const viaTrace = await execute(
      { name: "router_trace", arguments: { trace_id: traceId } },
      adminHeaders,
    );
    if (viaTrace.results[0].ok !== true) throw new Error(JSON.stringify(viaTrace.results[0]).slice(0, 300));
    const spans = JSON.stringify(viaTrace.results[0].result);
    if (!spans.includes("tool_round")) throw new Error(`no tool_round span: ${spans.slice(0, 400)}`);
    const generations = getTrace(traceId)?.spans.filter((span) => span.name === "generation") ?? [];
    if (generations.length < 2 || generations.some((span) => span.attrs.mode !== "buffered" || span.status !== "ok" || span.end === null)) throw new Error(`missing buffered generation spans: ${JSON.stringify(generations)}`);
    if (!spans.includes("tool_verdict")) throw new Error("no tool_verdict event in the trace");

    // An inbound traceparent is honoured, so a client can stitch its own trace.
    const exec = await execute(
      { name: "time", arguments: { op: "convert", value: "2026-11-04T12:00:00Z" } },
      { traceparent: `00-${traceId}-0123456789abcdef-01` },
    );
    if (exec.results[0].ok !== true) throw new Error(JSON.stringify(exec.results[0]));
    if (exec.trace_id !== traceId) throw new Error(`inbound traceparent not honoured: ${exec.trace_id} != ${traceId}`);
    if (exec.results[0].result.epoch_s !== 1793793600) throw new Error(`epoch_s ${exec.results[0].result.epoch_s}`);
  } finally {
    restoreMock();
  }
});

test("tools:auto never hands a call to the user: undeclared names execute, a spent budget forces an answer", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, (_p, call) =>
    call === 0
      ? toolCallCompletion("get_weather", '{"city":"Oslo"}')
      : jsonResponse({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "No weather tool; answering directly." } }] }), seen));
  try {
    const data = await asJson(await app.fetch(chatRequest({
      model: "free:smart", stream: false, tools: "auto", kono_rounds: 1,
      messages: [{ role: "user", content: "weather in Oslo" }],
    })));
    if (data.choices[0].finish_reason !== "stop") throw new Error(`finish ${data.choices[0].finish_reason}`);
    if (data.choices[0].message.tool_calls) throw new Error("calls reached the client");
    if (seen.length !== 2) throw new Error(`expected 2 upstream calls, saw ${seen.length}`);
    const toolMsg = seen[1].messages.at(-1);
    if (toolMsg.role !== "tool" || !String(toolMsg.content).includes("UNKNOWN_TOOL")) throw new Error(JSON.stringify(toolMsg));
    if (seen[1].tool_choice !== "none") throw new Error(`final turn tool_choice ${JSON.stringify(seen[1].tool_choice)}`);
  } finally {
    restoreMock();
  }
});

test("a streamed tool call that arrives after the head committed still runs in-plane", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  const preamble = "Let me work this out carefully before calling the calculator tool for the exact value.";
  installMock(scripted(good, (_p, call) =>
    call === 0
      ? sseOf([{ content: preamble }, { tool_calls: [{ index: 0, id: "call_late", type: "function", function: { name: "calculate", arguments: '{"expression":"6*7"}' } }] }], "tool_calls")
      : sseOf([{ content: "The answer is 42." }]), seen));
  try {
    const text = await (await app.fetch(chatRequest({
      model: "free:smart", stream: true, tools: "auto",
      messages: [{ role: "user", content: "6*7?" }],
    }))).text();
    const frames = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
    if (frames.some((f) => f.choices?.[0]?.delta?.tool_calls)) throw new Error("late calls reached the client");
    if (!frames.some((f) => f.kono?.type === "tool_round")) throw new Error("no tool round reported");
    const fin = frames.filter((f) => f.choices?.[0]?.finish_reason).at(-1);
    if (fin?.choices[0].finish_reason !== "stop") throw new Error(`finish ${JSON.stringify(fin)}`);
    if (seen.length !== 2) throw new Error(`expected 2 upstream calls, saw ${seen.length}`);
    const toolMsg = seen[1].messages.at(-1);
    if (toolMsg.role !== "tool" || !String(toolMsg.content).includes("42")) throw new Error(JSON.stringify(toolMsg));
  } finally {
    restoreMock();
  }
});

test("a tool call written as text (Qwen3-Coder XML) is lifted and executed in-plane", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, (_p, call) =>
    call === 0
      ? sseOf([{ content: "Computing.\n<tool_call> <function=calc" }, { content: "ulate> <parameter=expression> 6*7 </tool_call>" }], "stop")
      : sseOf([{ content: "It is 42." }]), seen));
  try {
    const text = await (await app.fetch(chatRequest({
      model: "free:smart", stream: true, tools: "auto",
      messages: [{ role: "user", content: "6*7?" }],
    }))).text();
    if (text.includes("<tool_call>")) throw new Error("text call leaked to the client");
    if (!text.includes('"type":"tool_round"')) throw new Error("no tool round");
    if (seen.length !== 2) throw new Error(`expected 2 upstream calls, saw ${seen.length}`);
    const toolMsg = seen[1].messages.at(-1);
    if (toolMsg.role !== "tool" || !String(toolMsg.content).includes("42")) throw new Error(JSON.stringify(toolMsg));
  } finally {
    restoreMock();
  }
});
