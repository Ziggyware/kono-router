import { collectUpstream, openUpstream } from "../engine/dispatch/upstream.ts";
const enc = new TextEncoder();
const answer = "This response has enough validated plain text to commit the upstream race before its tail is read.";
const frame = (delta: unknown, finish?: string) => `data: ${JSON.stringify({ choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;
function assert(ok: unknown, message = "assertion failed"): asserts ok { if (!ok) throw new Error(message); }
async function mocked(test: (state: { controller: ReadableStreamDefaultController<Uint8Array>; signal: AbortSignal; cancelled: boolean }) => Promise<void>) {
  const original = globalThis.fetch;
  const keys = ["KONO_UPSTREAM_READ_IDLE_MS", "KONO_UPSTREAM_FIRST_TOKEN_MS"];
  const before = keys.map((key) => Deno.env.get(key));
  const state = {} as { controller: ReadableStreamDefaultController<Uint8Array>; signal: AbortSignal; cancelled: boolean };
  Deno.env.set(keys[0], "80"); Deno.env.set(keys[1], "2000");
  globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
    state.signal = init!.signal!; state.cancelled = false;
    return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      start(controller) { state.controller = controller; controller.enqueue(enc.encode(frame({ content: answer }))); },
      cancel() { state.cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } }));
  }) as typeof fetch;
  try { await test(state); }
  finally {
    globalThis.fetch = original;
    keys.forEach((key, i) => before[i] === undefined ? Deno.env.delete(key) : Deno.env.set(key, before[i]!));
  }
}

for (const terminal of ["done", "finish"] as const) {
  Deno.test(`completed ${terminal} stream does not wait for relay EOF`, () => mocked(async (state) => {
    const up = await openUpstream("https://example.invalid", {}, {}, new AbortController().signal);
    state.controller.enqueue(enc.encode(terminal === "done" ? "data: [DONE]\n\n" : frame({}, "stop")));
    // Deliberately never close the HTTP body.
    const result = await collectUpstream(up);
    assert(result.content === answer);
    if (terminal === "finish") assert(result.finish === "stop");
    assert(state.cancelled, "terminal event must cancel the unused HTTP body");
  }));
}

Deno.test("active bytes hidden by tool-call parser buffering do not count as read idle", () => mocked(async (state) => {
  const up = await openUpstream("https://example.invalid", {}, { tools: [{ type: "function", function: { name: "fs_read" } }] }, new AbortController().signal);
  const pending = collectUpstream(up);
  // liftTextToolCalls holds this text until the complete wrapper is available.
  const pieces = ['<tool_call>', '{"name":"fs_read",', '"arguments":{', '"path":"index.html"}', '}', '</tool_call>'];
  for (const piece of pieces) {
    state.controller.enqueue(enc.encode(frame({ content: piece })));
    await new Promise((r) => setTimeout(r, 25));
  }
  state.controller.enqueue(enc.encode("data: [DONE]\n\n"));
  const result = await pending;
  assert(result.toolCalls?.[0]?.function?.name === "fs_read", JSON.stringify(result));
}));

Deno.test("SSE heartbeats count as byte activity, but a later truly silent read still aborts", () => mocked(async (state) => {
  const up = await openUpstream("https://example.invalid", {}, {}, new AbortController().signal);
  const pending = collectUpstream(up).then(() => null, (error) => error);
  for (let i = 0; i < 6; i++) {
    state.controller.enqueue(enc.encode(": relay still processing\n\n"));
    await new Promise((r) => setTimeout(r, 25));
    assert(!state.signal.aborted, "active heartbeat bytes incorrectly timed out");
  }
  const error = await pending;
  assert(String(error).includes("TIMEOUT_UPSTREAM_READ_IDLE"), String(error));
  assert(state.signal.aborted && state.cancelled);
}));

Deno.test("downstream pause does not arm a read-idle watchdog", () => mocked(async (state) => {
  const up = await openUpstream("https://example.invalid", {}, {}, new AbortController().signal);
  await new Promise((r) => setTimeout(r, 130));
  assert(!state.signal.aborted, "watchdog ran without a pending consumer read");
  state.controller.enqueue(enc.encode(frame({ content: " Continued after downstream pause." }, "stop")));
  const result = await collectUpstream(up);
  assert(result.content.endsWith("pause."));
}));
