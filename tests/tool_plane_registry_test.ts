import { registryResponse } from "./registry_fixture.ts";
// deno-lint-ignore-file no-explicit-any
/**
 * Tool Plane (ASCK-T v1) integration tests — registry publication and direct
 * execution: GET /v1/tools, GET /v1/storage/status, and POST /v1/tools/execute
 * through the real Hono app against a fully mocked upstream registry.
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
// Registry publication
// ---------------------------------------------------------------------------

test("GET /v1/storage/status reports whether writes can survive a process restart", async () => {
  const data = await getJson("/v1/storage/status");
  if (!data.storage || !["turso", "deno-kv", "memory"].includes(data.storage.backend)) throw new Error(`storage backend ${JSON.stringify(data)}`);
  if (typeof data.storage.persistent !== "boolean") throw new Error(`persistent flag missing: ${JSON.stringify(data)}`);
  if (!["remote", "runtime-managed", "volatile"].includes(data.storage.durability)) throw new Error(`durability scope missing: ${JSON.stringify(data)}`);
  if (data.storage.backend === "memory" && (data.storage.persistent !== false || data.storage.durability !== "volatile")) throw new Error("memory fallback must be marked volatile");
});

test("GET /v1/tools publishes the executable registry, aliases and vendor wire shapes", async () => {
  installMock(dead);
  try {
    const data = await getJson("/v1/tools");
    if (data.object !== "list") throw new Error(`object ${data.object}`);
    if (data.plane !== "asck-t-v2") throw new Error(`plane ${data.plane}`);
    if (data.enabled !== true) throw new Error("plane disabled by default");
    if (!(data.agent.max_rounds >= 1)) throw new Error(`max_rounds ${data.agent.max_rounds}`);
    if (!Array.isArray(data.agent.auto_tools) || !data.agent.auto_tools.includes("calculate")) {
      throw new Error(`auto_tools ${JSON.stringify(data.agent.auto_tools)}`);
    }

    const byName = new Map<string, any>(data.data.map((t: any) => [t.name, t]));
    for (const name of [
      "calculate", "data", "text", "time", "crypto", "web_search", "web_fetch", "http_request",
      "fs_read", "fs_write", "fs_patch", "fs_grep", "fs_list", "fs_delete", "clipboard",
      "memory_write", "memory_recall", "memory_forget", "memory_graph", "rag_index",
      "rag_search", "rag_collections", "embed", "task", "code_overview", "code_feature", "code_file", "code_query", "code_symbol", "code_routes", "code_split_plan", "code_dependencies", "code_tests", "code_audit", "code_cycles", "router_capabilities",
      "router_catalog", "router_health", "router_models", "router_endpoints", "router_lane",
    ]) {
      if (!byName.has(name)) throw new Error(`missing tool ${name}`);
    }
    // Every published name has to survive the wire-name rule relays enforce.
    for (const t of data.data) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(t.name)) throw new Error(`unsafe tool name ${t.name}`);
      if (typeof t.description !== "string" || t.description.length < 20) throw new Error(`thin description for ${t.name}`);
      if (!Array.isArray(t.aliases)) throw new Error(`aliases missing for ${t.name}`);
      if (typeof t.deterministic !== "boolean" || typeof t.admin !== "boolean") throw new Error(`flags for ${t.name}`);
    }
    const calc = byName.get("calculate");
    if (calc.parameters?.properties?.expression?.type !== "string") throw new Error("schema not published");
    if (!calc.aliases.includes("math.evaluate")) throw new Error(`aliases ${JSON.stringify(calc.aliases)}`);
    if (calc.deterministic !== true) throw new Error("calculate must be deterministic");

    // Vendor projections, one registry.
    if (data.wire.flavor !== "openai") throw new Error(`default flavor ${data.wire.flavor}`);
    const wireMath = data.wire.tools.find((t: any) => t.function?.name === "calculate");
    if (wireMath?.type !== "function") throw new Error("openai projection broken");
    if (!wireMath.function.parameters?.properties?.expression) throw new Error("openai projection lost the schema");

    const slim = await getJson("/v1/tools?schemas=0&flavor=gemini");
    if (slim.data.some((t: any) => "parameters" in t)) throw new Error("schemas=0 still published schemas");
    if (slim.wire.flavor !== "gemini") throw new Error(`flavor ${slim.wire.flavor}`);
    // Gemini wraps the whole registry in one functionDeclarations envelope.
    const gem = slim.wire.tools[0]?.functionDeclarations?.find((t: any) => t.name === "calculate");
    if (gem?.parameters?.properties?.expression?.type !== "STRING") {
      throw new Error(`gemini types not uppercased: ${JSON.stringify(gem)}`);
    }
    if (slim.wire.tools[0]?.functionDeclarations?.length !== slim.count) {
      throw new Error("gemini envelope dropped declarations");
    }

    const strict = await getJson("/v1/tools?flavor=openai-strict");
    const strictMath = strict.wire.tools.find((t: any) => t.function?.name === "calculate");
    if (strictMath?.function?.strict !== true) throw new Error("strict projection did not set strict:true");
    if (strictMath.function.parameters?.additionalProperties !== false) throw new Error("strict projection not closed");
    if (!Array.isArray(strictMath.function.parameters?.required)) throw new Error("strict projection dropped required");

    const anthropic = await getJson("/v1/tools?flavor=anthropic");
    const ant = anthropic.wire.tools.find((t: any) => t.name === "calculate");
    if (!ant?.input_schema?.properties?.expression) throw new Error("anthropic projection missing input_schema");
    if (anthropic.wire.flavor !== "anthropic") throw new Error("anthropic flavor not echoed");
  } finally {
    restoreMock();
  }
});

test("GET /v1/tools hides admin tools unless the deployment's admin secret is presented", async () => {
  installMock(dead);
  try {
    await withEnv("ADMIN_SECRET", "s3cret", async () => {
      const open = await getJson("/v1/tools");
      if (open.data.some((t: any) => t.name === "router_trace")) throw new Error("admin tool published without the secret");
      if (open.wire.tools.some((t: any) => t.function?.name === "router_trace")) throw new Error("admin tool projected onto the wire");

      const wrong = await getJson("/v1/tools", { "x-admin-secret": "nope" });
      if (wrong.data.some((t: any) => t.name === "router_trace")) throw new Error("wrong secret unlocked admin tools");

      const admin = await getJson("/v1/tools", { "x-admin-secret": "s3cret" });
      const trace = admin.data.find((t: any) => t.name === "router_trace");
      if (!trace) throw new Error("admin tool hidden from an authorised admin");
      if (trace.admin !== true) throw new Error("admin tool not flagged");
      if (!admin.wire.tools.some((t: any) => t.function?.name === "router_trace")) throw new Error("admin projection missing");
    });

    // Fail-closed: with no ADMIN_SECRET configured there is no admin
    // tier, so admin tools stay hidden even though nothing can unlock them.
    await withEnv("ADMIN_SECRET", undefined, async () => {
      const data = await getJson("/v1/tools");
      if (data.data.some((t: any) => t.name === "router_trace")) throw new Error("admin tool published with no admin tier configured");
      if (data.wire.tools.some((t: any) => t.function?.name === "router_trace")) throw new Error("admin tool projected with no admin tier configured");
    });
  } finally {
    restoreMock();
  }
});

// ---------------------------------------------------------------------------
// Direct execution
// ---------------------------------------------------------------------------

test("POST /v1/tools/execute runs built-ins and reports the repair ladder it used", async () => {
  installMock(dead);
  try {
    const res = await app.fetch(new Request("https://router.test/v1/tools/execute", {
      method: "POST",
      headers: { "content-type": "application/json", ...AUTH },
      body: JSON.stringify({ name: "calculate", arguments: { expression: "2^10 + 1" } }),
    }));
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    if (!/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(res.headers.get("traceparent") ?? "")) throw new Error("no traceparent");
    const data = await asJson(res);
    if (data.object !== "list" || data.count !== 1 || data.ok !== true) {
      throw new Error(`envelope ${JSON.stringify(data).slice(0, 240)}`);
    }
    const r = data.results[0];
    if (r.name !== "calculate" || r.ok !== true) throw new Error(JSON.stringify(r));
    if (r.result?.value !== 1025) throw new Error(`value ${JSON.stringify(r.result)}`);
    if (r.strategy !== "native") throw new Error(`strategy ${r.strategy}`);
    if (!(r.ms >= 0) || !(r.bytes > 0)) throw new Error(`telemetry ${JSON.stringify(r)}`);
    if (data.trace_id?.length !== 32) throw new Error(`trace_id ${data.trace_id}`);
    if (!(data.totals.calls >= 1)) throw new Error(`totals ${JSON.stringify(data.totals)}`);
    await withEnv("ADMIN_SECRET", "s3cret", async () => {
      const trace = await getJson(`/v1/traces/${data.trace_id}`, { "x-admin-secret": "s3cret" });
      const toolSpan = trace.spans?.find((span: any) => span.name === "tool" && span.attrs?.name === "calculate");
      if (!toolSpan?.io?.request || !toolSpan?.io?.response) throw new Error(`tool trace must link exact arguments and result: ${JSON.stringify(toolSpan)}`);
      if (!String(toolSpan.io.request).includes("2^10 + 1") || !String(toolSpan.io.response).includes("1025")) throw new Error(`trace IO mismatch: ${JSON.stringify(toolSpan.io)}`);
    });

    // A batch in OpenAI nesting, an alias spelling, and arguments wrapped in a
    // markdown fence — what real models actually emit.
    const batch = await execute({
      calls: [
        { id: "call_a", function: { name: "calculate", arguments: '```json\n{"expression": "6*7"}\n```' } },
        { id: "call_b", function: { name: "crypto", arguments: { op: "digest", algorithm: "sha-256", data: "abc" } } },
        { id: "call_c", name: "data", arguments: { op: "query", data: { a: { b: [10, 20, 30] } }, path: "$.a.b[1]" } },
      ],
    });
    if (batch.count !== 3 || batch.ok !== true) throw new Error(`batch ${JSON.stringify(batch).slice(0, 400)}`);
    const [a, b, cq] = batch.results;
    if (a.id !== "call_a" || a.result?.value !== 42) throw new Error(JSON.stringify(a));
    if (a.strategy !== "extract") throw new Error(`fenced arguments used strategy ${a.strategy}`);
    if (!a.repairs.includes("fence-or-prose")) throw new Error(`repairs ${JSON.stringify(a.repairs)}`);
    if (b.result?.hex !== "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") {
      throw new Error(`digest ${JSON.stringify(b.result)}`);
    }
    if (!String(JSON.stringify(cq.result)).includes("20")) throw new Error(`data query ${JSON.stringify(cq.result)}`);
  } finally {
    restoreMock();
  }
});

test("POST /v1/tools/execute reports failures per call so a model can retry", async () => {
  installMock(dead);
  try {
    const data = await execute({
      calls: [
        { id: "u", name: "get_weather", arguments: { city: "Paris" } },
        { id: "n", name: "json_querry", arguments: { data: {}, path: "$.a" } },
        { id: "i", name: "fs_read", arguments: {} },
        { id: "e", name: "time", arguments: { op: "parse", value: "sometime last tuesday-ish" } },
      ],
    });
    if (data.ok !== false) throw new Error("batch reported ok despite failures");
    const [unknown, nearMiss, invalid, errored] = data.results;

    if (unknown.ok !== false || unknown.code !== "UNKNOWN_TOOL") throw new Error(JSON.stringify(unknown));
    if (!Array.isArray(unknown.suggestions)) throw new Error("suggestions must always be an array");

    // A one-character typo has to come back with the tool the model meant, so
    // the next round can call it instead of guessing again.
    if (nearMiss.ok !== false || nearMiss.code !== "UNKNOWN_TOOL") throw new Error(JSON.stringify(nearMiss));
    if (nearMiss.suggestions?.[0]?.name !== "data") {
      throw new Error(`no fuzzy suggestion for a near miss: ${JSON.stringify(nearMiss.suggestions)}`);
    }
    if (!(nearMiss.suggestions[0].score > 0.6 && nearMiss.suggestions[0].score < 1)) {
      throw new Error(`suggestion score ${nearMiss.suggestions[0].score}`);
    }
    if (!/data/.test(String(nearMiss.error))) throw new Error(`error text lost the suggestion: ${nearMiss.error}`);

    if (invalid.ok !== false || invalid.code !== "INVALID_ARGUMENTS") throw new Error(JSON.stringify(invalid));
    if (!invalid.issues?.some((i: any) => i.keyword === "required" && String(i.path).includes("path"))) {
      throw new Error(`issues ${JSON.stringify(invalid.issues)}`);
    }

    if (errored.ok !== false || errored.code !== "TOOL_ERROR") throw new Error(JSON.stringify(errored));
    if (!/cannot parse instant/i.test(String(errored.error))) throw new Error(`error ${errored.error}`);

    // A tool can succeed while the value it computed failed: the expression
    // evaluator reports per-expression errors instead of throwing.
    const partial = await execute({ name: "calculate", arguments: { expression: "2+" } });
    if (partial.results[0].ok !== true) throw new Error(`expression failure became a tool failure: ${JSON.stringify(partial.results[0])}`);
    if (typeof partial.results[0].result?.error !== "string") throw new Error(`per-expression error lost: ${JSON.stringify(partial.results[0].result)}`);

    // Unusable request bodies stay 200 with a shaped envelope.
    const empty = await execute({});
    if (empty.count !== 1 || empty.results[0].ok !== false || empty.results[0].code !== "UNKNOWN_TOOL") {
      throw new Error(JSON.stringify(empty));
    }
    const unparsable = await app.fetch(new Request("https://router.test/v1/tools/execute", {
      method: "POST", headers: { "content-type": "application/json", ...AUTH }, body: "{not json",
    }));
    if (unparsable.status !== 200) throw new Error(`unparsable body -> ${unparsable.status}`);
    const unparsableBody = await asJson(unparsable);
    if (unparsableBody.results?.[0]?.ok !== false) throw new Error(JSON.stringify(unparsableBody).slice(0, 200));
  } finally {
    restoreMock();
  }
});

test("admin tools refuse to execute without the secret and run with it", async () => {
  installMock(dead);
  try {
    await withEnv("ADMIN_SECRET", "s3cret", async () => {
      const denied = await execute({ name: "router_trace", arguments: { limit: 5 } });
      if (denied.results[0].ok !== false || denied.results[0].code !== "ADMIN_REQUIRED") {
        throw new Error(JSON.stringify(denied.results[0]));
      }
      const allowed = await execute({ name: "router_trace", arguments: { limit: 5 } }, { "x-admin-secret": "s3cret" });
      if (allowed.results[0].ok !== true) throw new Error(JSON.stringify(allowed.results[0]));
      if (!Array.isArray(allowed.results[0].result?.traces)) throw new Error(`trace tool ${JSON.stringify(allowed.results[0].result).slice(0, 200)}`);
    });
  } finally {
    restoreMock();
  }
});

test("execution stays bounded: deadlines are enforced and oversized inputs are clamped", async () => {
  installMock(dead);
  // A tool that outlives its budget must report TIMEOUT rather than hang the
  // request; registered here and removed again so it cannot leak into counts.
  registerTool({
    name: "plane_test_slow",
    kind: "compute",
    description: "test-only tool that resolves long after its deadline has passed",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    run: (_args, ctx) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ late: true }), 3_000);
        ctx.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve({ aborted: true });
        });
      }),
  });
  try {
    const slow = await execute({ name: "plane_test_slow", arguments: {}, timeout_ms: 60 });
    if (slow.results[0].ok !== false || slow.results[0].code !== "TIMEOUT") {
      throw new Error(`deadline not enforced: ${JSON.stringify(slow.results[0])}`);
    }
    if (!(slow.results[0].ms >= 50)) throw new Error(`timeout reported too early: ${slow.results[0].ms}ms`);

    // Inclusive bounds are clamped and recorded, so a model cannot make a tool
    // fan out without limit.
    const batch = await execute({ name: "calculate", arguments: { expressions: new Array(5000).fill("1+1") } });
    if (batch.results[0].ok !== true) throw new Error(JSON.stringify(batch.results[0]));
    if (batch.results[0].result.count !== 64) throw new Error(`batch not clamped: ${batch.results[0].result.count}`);
    if (!batch.results[0].repairs.some((r: string) => r.includes("maxItems"))) throw new Error("clamp not reported");

    // The global body limit still applies in front of the plane: an oversized
    // payload is refused at the edge rather than parsed.
    const oversized = await app.fetch(new Request("https://router.test/v1/tools/execute", {
      method: "POST",
      headers: { "content-type": "application/json", ...AUTH },
      body: JSON.stringify({ name: "crypto", arguments: { data: "x".repeat(5_000_000) } }),
    }));
    if (oversized.status !== 413) throw new Error(`oversized body -> ${oversized.status}`);

    const sample = await execute({ name: "crypto", arguments: { op: "id", count: 20_000, bogus: 1 } });
    if (sample.results[0].ok !== true) throw new Error(JSON.stringify(sample.results[0]));
    if (sample.results[0].result.count !== 20) throw new Error(`sample not clamped: ${sample.results[0].result.count}`);
    if (!sample.results[0].repairs.some((r: string) => r.includes("additionalProperties"))) {
      throw new Error("undeclared key was not reported as dropped");
    }

    // A declared default being filled is not damage: `repaired` must stay false.
    const clean = await execute({ name: "calculate", arguments: { expression: "1+1" } });
    if (clean.results[0].ok !== true) throw new Error(JSON.stringify(clean.results[0]));
    if (clean.results[0].repairs.some((r: string) => r.includes("maxItems"))) throw new Error("unexpected clamp");
    const skillAfter = (await getJson("/v1/tools")).skills.calculate;
    if (!(skillAfter.repair_rate < 1)) throw new Error(`default fills counted as damage: ${JSON.stringify(skillAfter)}`);
  } finally {
    unregisterTool("plane_test_slow");
    restoreMock();
  }
});
