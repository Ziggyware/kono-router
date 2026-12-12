import { registryResponse } from "./registry_fixture.ts";
// deno-lint-ignore-file no-explicit-any
/**
 * Tool Plane (ASCK-T v1) integration tests — streaming: assistant text and
 * tool calls over SSE, through the real Hono app against a fully mocked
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
// Streaming
// ---------------------------------------------------------------------------

test("assistant text streams before a tool-bearing generation finishes", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  let finish!: () => void;
  installMock(scripted(good, (_p, call) => {
    if (call > 0) return sseOf([{ content: "Done." }]);
    return new Response(new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: {
          content: "I am calculating now.",
          tool_calls: [{index:0,id:"call_live",type:"function",function:{name:"calculate",arguments:'{"expression":"6*7"}'}}],
        } }] })}\n\n`));
        finish = () => { ctrl.enqueue(encoder.encode('data: [DONE]\n\n')); ctrl.close(); };
      },
    }), { headers: { "content-type": "text/event-stream" } });
  }, seen));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await app.fetch(chatRequest({model:"free:smart",stream:true,tools:"auto",messages:[{role:"user",content:"calculate 6*7"}]}));
    const reader = res.body!.getReader();
    let text = "";
    await Promise.race([
      (async () => { while (!text.includes("I am calculating now.")) {
        const r = await reader.read();
        if (r.done) throw new Error("closed before live text");
        text += new TextDecoder().decode(r.value);
      } })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("text buffered until tool generation finished")), 3000); }),
    ]);
    clearTimeout(timer);
    finish();
    while (!(await reader.read()).done) { /* drain request cleanup */ }
  } finally { clearTimeout(timer); restoreMock(); }
});

for (const stream of [false,true]) test(`read loops force a tool-free answer (${stream ? "sse" : "buffered"})`, async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, (_payload, call) => {
    if (call === 0) return sseOf([{ tool_calls: [{index:0,id:"loop_write",type:"function",function:{name:"fs_write",arguments:JSON.stringify({path:"loop.txt",content:"The fixture file."})}}] }], "tool_calls");
    if (call <= 3) return sseOf([{ tool_calls: [{index:0,id:`loop_read_${call}`,type:"function",function:{name:"fs_read",arguments:'{"path":"loop.txt"}'}}] }], "tool_calls");
    return sseOf([{content:"Read complete; no more reads are necessary."}]);
  }, seen));
  try {
    const res = await app.fetch(chatRequest({model:"free:smart",stream,tools:"auto",kono_rounds:8,kono_gate:"off",messages:[{role:"user",content:"Read the file."}]}));
    const text = await res.text();
    if (seen.length !== 5 || seen[4].tool_choice !== "none") throw new Error(`unbounded loop: ${seen.length}, ${seen.at(-1)?.tool_choice}`);
    if (!seen[4].messages.some((m:any) => m.role === "system" && String(m.content).includes("Repeated identical file reads"))) throw new Error("missing stop instruction");
    if (!text.includes("no more reads are necessary")) throw new Error(`missing final answer: ${text.slice(-1000)}`);
  } finally { restoreMock(); }
});

test("streaming holds owned tool calls, reports them in-band, then streams the answer", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, (_p, call) =>
    call === 0
      ? sseOf([{
        tool_calls: [{
          index: 0, id: "call_s1", type: "function",
          function: { name: "calculate", arguments: '{"expression":"6*7"}' },
        }],
      }], "tool_calls")
      : sseOf([{ content: "The answer is 42." }], "stop"), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: true, tools: "auto",
      messages: [{ role: "user", content: "6*7 over SSE" }],
    }));
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    if (!res.headers.get("content-type")?.includes("text/event-stream")) throw new Error("not SSE");
    const text = await res.text();
    if (!text.startsWith(": trace ")) throw new Error(`first bytes ${JSON.stringify(text.slice(0, 40))}`);
    const frames = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
    const traceId = /^: trace ([0-9a-f]+)/.exec(text)?.[1];
    const generations = getTrace(traceId ?? "")?.spans.filter((span) => span.name === "generation") ?? [];
    if (generations.filter((span) => span.attrs.mode === "stream" && span.status === "ok" && span.end !== null).length < 2) {
      throw new Error(`missing completed generation spans: ${JSON.stringify(generations)}`);
    }

    const stages = frames.filter((f) => f.kono?.type === "activity");
    if (stages.filter((f) => f.kono.stage === "routing").length < 2 || !stages.some((f) => f.kono.stage === "collecting_tool_call")) throw new Error(`missing activity phases ${JSON.stringify(stages)}`);
    if (stages.some((f) => f.choices?.length !== 0 || !f.kono.trace_id)) throw new Error("activity must be bookkeeping only and include trace id");
    const progress = frames.filter((f) => f.kono?.type === "tool_round" && f.kono.stage === "running");
    if (progress.length !== 1) throw new Error(`expected one running frame, got ${progress.length}`);
    const rounds = frames.filter((f) => f.kono?.type === "tool_round" && f.kono.stage !== "running");
    if (rounds.length !== 1) throw new Error(`expected one tool_round frame, got ${rounds.length}`);
    if (!Array.isArray(rounds[0].choices) || rounds[0].choices.length !== 0) {
      throw new Error(`status frame carried choices: ${JSON.stringify(rounds[0].choices)}`);
    }
    if (rounds[0].kono.round !== 1) throw new Error(`round ${rounds[0].kono.round}`);
    if (rounds[0].kono.tools?.[0]?.name !== "calculate" || rounds[0].kono.tools[0].ok !== true) {
      throw new Error(`tools ${JSON.stringify(rounds[0].kono.tools)}`);
    }
    if (rounds[0].object !== "chat.completion.chunk") throw new Error(`status object ${rounds[0].object}`);

    // The intermediate turn must never look like assistant output.
    if (frames.some((f) => f.choices?.[0]?.delta?.tool_calls)) throw new Error("streamed the intermediate tool calls");
    const content = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("");
    if (!content.includes("The answer is 42.")) throw new Error(`content ${JSON.stringify(content)}`);
    const fin = frames.filter((f) => f.choices?.[0]?.finish_reason);
    if (fin.at(-1)?.choices[0].finish_reason !== "stop") throw new Error(`finish ${JSON.stringify(fin)}`);
    if (fin.at(-1)?.kono?.tool_rounds !== 1) throw new Error(`final meta ${JSON.stringify(fin.at(-1)?.kono)}`);
    if (!text.trimEnd().endsWith("data: [DONE]")) throw new Error("stream did not end with [DONE]");

    if (seen.length !== 2) throw new Error(`expected 2 upstream calls, saw ${seen.length}`);
    const toolMsg = seen[1].messages.at(-1);
    if (toolMsg.role !== "tool" || !String(toolMsg.content).includes("42")) throw new Error(JSON.stringify(toolMsg));
  } finally {
    restoreMock();
  }
});

test("streamed client tool calls still arrive as indexed deltas with finish_reason tool_calls", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () => sseOf([
    { tool_calls: [{ index: 0, id: "call_c", type: "function", function: { name: "get_weather", arguments: '{"ci' } }] },
    { tool_calls: [{ index: 0, function: { arguments: 'ty":"Rome"}' } }] },
    { tool_calls: [{ index: 1, id: "call_c2", type: "function", function: { name: "get_time", arguments: "{}" } }] },
  ], "tool_calls"), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: true,
      tools: [{ type: "function", function: { name: "get_weather" } }, { type: "function", function: { name: "get_time" } }],
      messages: [{ role: "user", content: "weather and time" }],
    }));
    const text = await res.text();
    const frames = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
    const merged = new Map<number, any>();
    for (const f of frames) {
      for (const t of f.choices?.[0]?.delta?.tool_calls ?? []) {
        const prev = merged.get(t.index) ?? { id: "", name: "", arguments: "" };
        merged.set(t.index, {
          id: t.id ?? prev.id,
          name: t.function?.name ?? prev.name,
          arguments: prev.arguments + (t.function?.arguments ?? ""),
        });
      }
    }
    if (merged.size !== 2) throw new Error(`merged ${JSON.stringify([...merged])}`);
    if (merged.get(0)?.arguments !== '{"city":"Rome"}') throw new Error(`call 0 ${JSON.stringify(merged.get(0))}`);
    if (merged.get(1)?.name !== "get_time") throw new Error(`call 1 ${JSON.stringify(merged.get(1))}`);
    const fin = frames.filter((f) => f.choices?.[0]?.finish_reason);
    if (fin.at(-1)?.choices[0].finish_reason !== "tool_calls") throw new Error(`finish ${JSON.stringify(fin)}`);
    if (frames.some((f) => f.kono?.type === "tool_round")) throw new Error("client calls were treated as plane rounds");
    if (seen.length !== 1) throw new Error(`executed client tools: ${seen.length}`);
    if (!text.trimEnd().endsWith("data: [DONE]")) throw new Error("stream did not end with [DONE]");
  } finally {
    restoreMock();
  }
});

test("a streaming round whose calls belong to the client is emitted buffered, not dropped", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  // The plane attached its own tools, but the model called a client tool: the
  // quiet round must stop and hand the calls over.
  installMock(scripted(good, () => sseOf([
    { tool_calls: [{ index: 0, id: "call_mix", type: "function", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } }] },
  ], "tool_calls"), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: true,
      tools: [{ type: "function", function: { name: "get_weather" } }], kono_tools: "auto",
      messages: [{ role: "user", content: "weather" }],
    }));
    const text = await res.text();
    const frames = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
    const withCalls = frames.filter((f) => f.choices?.[0]?.delta?.tool_calls);
    if (withCalls.length !== 1) throw new Error(`expected one buffered tool_calls delta, got ${withCalls.length}`);
    if (withCalls[0].choices[0].delta.tool_calls[0].function.name !== "get_weather") {
      throw new Error(JSON.stringify(withCalls[0].choices[0].delta.tool_calls));
    }
    const fin = frames.filter((f) => f.choices?.[0]?.finish_reason);
    if (fin.at(-1)?.choices[0].finish_reason !== "tool_calls") throw new Error(`finish ${JSON.stringify(fin)}`);
    if (frames.some((f) => f.kono?.type === "tool_round")) throw new Error("reported a round that never ran");
    if (seen.length !== 1) throw new Error(`extra upstream calls: ${seen.length}`);
  } finally {
    restoreMock();
  }
});
