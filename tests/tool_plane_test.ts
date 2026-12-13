import { registryResponse } from "./registry_fixture.ts";
// deno-lint-ignore-file no-explicit-any
/**
 * Tool Plane (ASCK-T v1) integration tests — chat: the server-side agent loop
 * with tools:"auto", through the real Hono app against a fully mocked upstream
 * registry. No external network is used: globalThis.fetch is replaced.
 *
 * Split from the former single-file tests/tool_plane_test.ts (Packet 3,
 * cleanup-round-1); this file keeps the original name and holds the chat
 * agent-loop section.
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
// Chat: the server-side agent loop
// ---------------------------------------------------------------------------

test("chat with tools:\"auto\" attaches built-ins, executes the calls and loops to an answer", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, (_payload, call) =>
    call === 0 ? toolCallCompletion("calculate", '{"expression":"17*3"}') : answerCompletion("Seventeen times three is 51."), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart",
      stream: false,
      tools: "auto",
      messages: [{ role: "user", content: "What is 17*3? Use a tool." }],
    }));
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    const data = await asJson(res);
    if (data.kono?.degraded === true) throw new Error("request degraded instead of completing");
    if (data.choices?.[0]?.message?.content !== "Seventeen times three is 51.") {
      throw new Error(`final answer ${JSON.stringify(data.choices?.[0]?.message)}`);
    }
    if (data.choices[0].finish_reason !== "stop") throw new Error(`finish ${data.choices[0].finish_reason}`);
    if (data.kono.tool_rounds !== 1) throw new Error(`tool_rounds ${data.kono.tool_rounds}`);
    if (res.headers.get("x-kono-tool-rounds") !== "1") throw new Error("missing X-Kono-Tool-Rounds");
    if (data.telemetry.tool_rounds !== 1) throw new Error(`telemetry ${JSON.stringify(data.telemetry)}`);
    const executed = data.kono.tools_executed;
    if (executed?.length !== 1) throw new Error(`tools_executed ${JSON.stringify(executed)}`);
    if (executed[0].tool !== "calculate" || executed[0].ok !== true || executed[0].round !== 1) {
      throw new Error(JSON.stringify(executed[0]));
    }
    if (typeof executed[0].ms !== "number" || typeof executed[0].repaired !== "boolean") {
      throw new Error(`execution accounting ${JSON.stringify(executed[0])}`);
    }

    if (seen.length !== 2) throw new Error(`expected exactly 2 upstream calls, saw ${seen.length}`);
    const first = seen[0];
    if (first.tool_choice !== "required") throw new Error(`workspace artifact did not require an initial tool call: ${JSON.stringify(first.tool_choice)}`);
    if (first.reasoning_effort !== undefined) throw new Error(`workspace must not force reasoning effort down to low: ${JSON.stringify(first.reasoning_effort)}`);
    const firstNames = (first.tools ?? []).map((t: any) => t.function?.name);
    if (!firstNames.includes("calculate") || !firstNames.includes("data")) {
      throw new Error(`auto tools not declared upstream: ${JSON.stringify(firstNames)}`);
    }
    for (const name of ["code_overview", "code_feature", "code_file", "code_query", "code_symbol", "code_routes", "code_split_plan", "code_dependencies", "code_tests", "code_audit", "code_cycles"]) {
      if (!firstNames.includes(name)) throw new Error(`${name} unavailable to chat model: ${JSON.stringify(firstNames)}`);
    }
    if (!first.messages.some((m: any) => m.role === "system" && String(m.content).includes("You have server-side tools executed by the kono-router tool plane."))) {
      throw new Error(`preamble missing: ${JSON.stringify(first.messages[0])}`);
    }

    // The continuation carries the protocol-correct assistant call + tool result.
    const second = seen[1];
    if (second.tool_choice === "required") throw new Error("initial-only tool requirement must release the model to answer after the call");
    const assistant = second.messages.at(-2);
    const toolMsg = second.messages.at(-1);
    if (assistant.role !== "assistant" || !Array.isArray(assistant.tool_calls)) {
      throw new Error(`assistant turn ${JSON.stringify(assistant)}`);
    }
    if (assistant.tool_calls[0].id !== "call_plane_1") throw new Error(`call id ${assistant.tool_calls[0].id}`);
    if (toolMsg.role !== "tool" || toolMsg.tool_call_id !== "call_plane_1" || toolMsg.name !== "calculate") {
      throw new Error(`tool turn ${JSON.stringify(toolMsg)}`);
    }
    if (!String(toolMsg.content).includes("51")) throw new Error(`tool content ${toolMsg.content}`);
  } finally {
    restoreMock();
  }
});

test("the agent loop keeps going for several rounds and stops at the round cap", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  // A model that never stops calling tools must be cut off by the round cap,
  // and the cut-off has to look like an ordinary tool_calls completion.
  // The forced call uses calculate: it is in every class focus set, so it is
  // declared for this turn — forcing a tool outside the declared set (the
  // old crypto call) is now refused with TOOL_NOT_DECLARED instead of
  // executing, which is the declared-set enforcement doing its job.
  installMock(scripted(good, () => toolCallCompletion("calculate", '{"expression":"6*7"}'), seen));
  try {
    await withEnv("KONO_TOOL_ROUNDS", "2", async () => {
      const res = await app.fetch(chatRequest({
        model: "free:smart", stream: false, tools: "auto",
        messages: [{ role: "user", content: "keep multiplying 6 by 7" }],
      }));
      const data = await asJson(res);
      if (data.kono?.degraded === true) throw new Error(`degraded: ${JSON.stringify(data.kono)}`);
      if (data.choices[0].finish_reason !== "tool_calls") throw new Error(`finish ${data.choices[0].finish_reason}`);
      if (data.kono.tool_rounds !== 2) throw new Error(`rounds ${data.kono.tool_rounds}`);
      if (data.kono.tools_executed?.length !== 2) throw new Error(`executed ${JSON.stringify(data.kono.tools_executed)}`);
      // 2 rounds of learning + the final pass-through round = 3 upstream calls.
      if (seen.length !== 3) throw new Error(`upstream calls ${seen.length}`);
      const lastToolMsg = seen[2].messages.filter((m: any) => m.role === "tool");
      if (lastToolMsg.length !== 2) throw new Error(`tool turns in round 3: ${lastToolMsg.length}`);
      if (!String(lastToolMsg[1].content).includes("42")) throw new Error(`calculate result not returned: ${lastToolMsg[1].content}`);
    });
  } finally {
    restoreMock();
  }
});

test("kono_preamble:false skips the tool preamble but retains the standing policy", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () => answerCompletion("done"), seen));
  try {
    await postJson("/v1/chat/completions", {
      model: "free:smart", stream: false, tools: "auto", kono_preamble: false,
      messages: [{ role: "user", content: "hi" }],
    });
    if (seen.length < 1) throw new Error("no upstream call");
    if (seen[0].messages.some((m: any) => m.role === "system" && String(m.content).includes("You have server-side tools executed by the kono-router tool plane."))) {
      throw new Error(`preamble injected anyway: ${JSON.stringify(seen[0].messages)}`);
    }
    if (!seen[0].messages.some((m: any) => m.role === "system" && m.content === REQUEST_POLICY)) throw new Error("standing policy missing");
    if (!(seen[0].tools?.length > 0)) throw new Error("tools not attached");
  } finally {
    restoreMock();
  }
});

test("repaired tool arguments still execute and are attributed to the round", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  // Prose plus a fence plus single quotes is the common failure mode; the
  // ladder has to recover it instead of erroring back at the model.
  const mangled = "Sure! Here you go:\n```json\n{'values': [3, 5, 7, 9, 100]}\n```";
  installMock(scripted(good, (_p, call) =>
    call === 0 ? toolCallCompletion("calculate", mangled) : answerCompletion("the median is 7"), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: false, kono_tools: ["calculate"],
      messages: [{ role: "user", content: "median of 3,5,7,9,100" }],
    }));
    const data = await asJson(res);
    if (data.choices?.[0]?.message?.content !== "the median is 7") throw new Error(JSON.stringify(data.choices?.[0]));
    const executed = data.kono.tools_executed?.[0];
    if (!executed || executed.ok !== true) throw new Error(`tools_executed ${JSON.stringify(data.kono.tools_executed)}`);
    if (executed.repaired !== true) throw new Error("the repair was not attributed to the round");
    const toolMsg = seen[1].messages.at(-1);
    if (!String(toolMsg.content).includes('"median":7')) throw new Error(`tool content ${toolMsg.content}`);
  } finally {
    restoreMock();
  }
});

test("a failed tool call goes back to the model as a tool message, never as a request error", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, (_p, call) =>
    call === 0
      ? toolCallCompletion("time", '{"op":"parse","value":"sometime last tuesday"}', "call_bad")
      : answerCompletion("I could not parse that date."), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: false, tools: "auto",
      messages: [{ role: "user", content: "when was that?" }],
    }));
    const data = await asJson(res);
    if (data.kono?.degraded === true) throw new Error("a bad tool call degraded the whole request");
    if (data.choices?.[0]?.message?.content !== "I could not parse that date.") throw new Error(JSON.stringify(data.choices?.[0]));
    const executed = data.kono.tools_executed?.[0];
    if (executed?.ok !== false || executed?.code !== "TOOL_ERROR") throw new Error(`executed ${JSON.stringify(executed)}`);
    if (typeof executed.error !== "string" || executed.error.length === 0) throw new Error("error text lost");

    const toolMsg = seen[1].messages.at(-1);
    if (toolMsg.role !== "tool" || toolMsg.tool_call_id !== "call_bad") throw new Error(JSON.stringify(toolMsg));
    const payload = JSON.parse(String(toolMsg.content));
    if (payload.code !== "TOOL_ERROR" || !/cannot parse instant/i.test(String(payload.error))) {
      throw new Error(`tool error payload ${toolMsg.content}`);
    }
  } finally {
    restoreMock();
  }
});

test("client-owned tool calls pass straight through in a single round", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () =>
    jsonResponse({
      choices: [{
        index: 0, finish_reason: "tool_calls",
        message: {
          role: "assistant", content: null,
          tool_calls: [{ id: "call_w", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }],
        },
      }],
    }), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: false,
      tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
      messages: [{ role: "user", content: "weather in Paris" }],
    }));
    const data = await asJson(res);
    const msg = data.choices[0].message;
    if (data.choices[0].finish_reason !== "tool_calls") throw new Error(`finish ${data.choices[0].finish_reason}`);
    if (msg.content !== null) throw new Error(`content ${JSON.stringify(msg.content)}`);
    if (msg.tool_calls?.length !== 1 || msg.tool_calls[0].function.name !== "get_weather") {
      throw new Error(`tool_calls ${JSON.stringify(msg.tool_calls)}`);
    }
    if (seen.length !== 1) throw new Error(`router executed a client tool: ${seen.length} upstream calls`);
    if (data.kono.tool_rounds !== undefined) throw new Error("tool_rounds leaked into a passthrough response");
    if (res.headers.get("x-kono-tool-rounds")) throw new Error("round header leaked into a passthrough response");
  } finally {
    restoreMock();
  }
});

test("a round mixing built-in and client calls is handed back whole, never half-executed", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () =>
    jsonResponse({
      choices: [{
        index: 0, finish_reason: "tool_calls",
        message: {
          role: "assistant", content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "calculate", arguments: '{"expression":"1+1"}' } },
            { id: "call_2", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } },
          ],
        },
      }],
    }), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: false, tools: [{ type: "function", function: { name: "get_weather" } }],
      kono_tools: ["calculate"],
      messages: [{ role: "user", content: "go" }],
    }));
    const data = await asJson(res);
    if (data.choices[0].finish_reason !== "tool_calls") throw new Error(`finish ${data.choices[0].finish_reason}`);
    if (data.choices[0].message.tool_calls?.length !== 2) throw new Error("calls were dropped");
    if (seen.length !== 1) throw new Error(`partial execution: ${seen.length} upstream calls`);
    if (data.kono.tool_rounds !== undefined) throw new Error("rounds reported for a mixed round");
  } finally {
    restoreMock();
  }
});

test("a client declaration shadows a same-named built-in", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () => toolCallCompletion("calculate", '{"expression":"1+1"}'), seen));
  try {
    const data = await postJson("/v1/chat/completions", {
      model: "free:smart", stream: false,
      // The caller re-declares a built-in name with its own tool: the plane must
      // hand the call back rather than answer it from its own registry.
      tools: [{
        type: "function",
        function: {
          name: "calculate",
          description: "client-owned calculator",
          parameters: { type: "object", properties: { expression: { type: "string" } } },
        },
      }],
      kono_tools: ["data"],
      messages: [{ role: "user", content: "go" }],
    });
    if (data.choices[0].finish_reason !== "tool_calls") throw new Error(`finish ${data.choices[0].finish_reason}`);
    if (data.choices[0].message.tool_calls?.length !== 1) throw new Error("call dropped");
    if (seen.length !== 1) throw new Error(`shadowed built-in was executed: ${seen.length} upstream calls`);

    const declared = (seen[0].tools ?? []).map((t: any) => t.function?.name);
    if (declared.filter((n: string) => n === "calculate").length !== 1) {
      throw new Error(`declaration not de-duplicated: ${JSON.stringify(declared)}`);
    }
    const shadow = seen[0].tools.find((t: any) => t.function?.name === "calculate");
    if (shadow.function.description !== "client-owned calculator") throw new Error("built-in overwrote the client declaration");
    if (!declared.includes("data")) throw new Error(`plane tool missing: ${JSON.stringify(declared)}`);
  } finally {
    restoreMock();
  }
});

test("KONO_TOOL_ROUNDS=0 turns the plane into pure OpenAI passthrough", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () => toolCallCompletion("calculate", '{"expression":"1+1"}'), seen));
  try {
    await withEnv("KONO_TOOL_ROUNDS", "0", async () => {
      const data = await postJson("/v1/chat/completions", {
        model: "free:smart", stream: false, tools: "auto", messages: [{ role: "user", content: "1+1" }],
      });
      if (data.choices[0].finish_reason !== "tool_calls") throw new Error(`finish ${data.choices[0].finish_reason}`);
      if (seen.length !== 1) throw new Error(`executed anyway: ${seen.length} calls`);
      if (data.kono.tool_rounds !== undefined) throw new Error("rounds reported while disabled");
      // Tools are still declared upstream, and the preamble is skipped because
      // nothing will execute the calls.
      if (!(seen[0].tools?.length > 0)) throw new Error("tools not declared while rounds are off");
      if (seen[0].messages.some((m: any) => m.role === "system" && String(m.content).includes("You have server-side tools executed by the kono-router tool plane."))) {
        throw new Error("preamble promised execution that cannot happen");
      }
      const listing = await getJson("/v1/tools");
      if (listing.agent.max_rounds !== 0) throw new Error(`max_rounds ${listing.agent.max_rounds}`);
    });

    // Out-of-range and unparsable values are clamped, never trusted.
    await withEnv("KONO_TOOL_ROUNDS", "9999", async () => {
      const listing = await getJson("/v1/tools");
      if (listing.agent.max_rounds !== 128) throw new Error(`clamp high ${listing.agent.max_rounds}`);
    });
    await withEnv("KONO_TOOL_ROUNDS", "not-a-number", async () => {
      const listing = await getJson("/v1/tools");
      if (listing.agent.max_rounds !== 32) throw new Error(`default ${listing.agent.max_rounds}`);
    });
  } finally {
    restoreMock();
  }
});

test("KONO_TOOLS=0 disables the plane without breaking client tool passthrough", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () => answerCompletion("no tools here"), seen));
  try {
    await withEnv("KONO_TOOLS", "0", async () => {
      const listing = await getJson("/v1/tools");
      if (listing.enabled !== false) throw new Error("plane still reported enabled");

      const data = await postJson("/v1/chat/completions", {
        model: "free:smart", stream: false, tools: "auto", messages: [{ role: "user", content: "hi" }],
      });
      if (data.choices?.[0]?.message?.content !== "no tools here") throw new Error(JSON.stringify(data.choices?.[0]));
      if (seen[0].tools !== undefined) throw new Error("built-in tools declared while the plane is off");
      if (seen[0].messages.some((m: any) => m.role === "system" && String(m.content).includes("You have server-side tools executed by the kono-router tool plane."))) {
        throw new Error("preamble injected while the plane is off");
      }
    });

    // Client tools keep working with the plane off — that is passthrough, not a
    // plane feature.
    await withEnv("KONO_TOOLS", "0", async () => {
      const passthrough = await postJson("/v1/chat/completions", {
        model: "free:smart", stream: false,
        tools: [{ type: "function", function: { name: "get_weather" } }],
        messages: [{ role: "user", content: "hi" }],
      });
      if (passthrough.choices?.[0]?.message?.content !== "no tools here") throw new Error(JSON.stringify(passthrough.choices?.[0]));
      if (seen.at(-1).tools?.length !== 1) throw new Error(`client tools dropped: ${JSON.stringify(seen.at(-1).tools)}`);
    });
  } finally {
    restoreMock();
  }
});
