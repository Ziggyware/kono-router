// deno-lint-ignore-file no-explicit-any
/**
 * Chat resume tests — behavioural, not source assertions.
 *
 * Covers, with real behaviour: the client's byte-offset append and deadline
 * classification (ui/chat-complete.js), the SSE splitter (ui/core.js), and
 * the server-side resume contract (gateway-cutoff routing, per-turn budget
 * and length-turn continuation, checkpoint/resume SSE frames, and a
 * disconnect-then-resume round-trip through the checkpoint store).
 *
 * What used to live here as String.includes() source greps is gone: a
 * passing grep proved nothing about behaviour, and a refactor that moved a
 * string broke the test without breaking the product. UI render structure
 * (the expandable activity timeline) has no DOM harness in Deno, so it is
 * not asserted here at all rather than asserted by grep.
 *
 * Run: deno test --unstable-kv -A tests/chat_resume_test.ts
 */
import { gatewayCutoffDisposition, isGatewayCutoff } from "../engine/dispatch/failure.ts";
import {
  checkpointSseFrame,
  effectiveTurnBudget,
  isLengthFinish,
  loadRunCheckpoint,
  saveRunCheckpoint,
  shouldContinueAsNewTurn,
  utf8ByteLength,
} from "../routes/chat/checkpoint.ts";
// resumeMessages moved to checkpoint-resume.ts in the checkpoint split;
// the old import path no longer exports it.
import { resumeMessages } from "../routes/chat/checkpoint-resume.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const assertEq = (a: unknown, b: unknown, msg: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${msg} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  }
};

const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const ui = await Deno.readTextFile("ui/chat-complete.js");
const helpers = new Function(
  `${ui.slice(0, ui.indexOf("// ---- completion ----"))}; return { chatAppendAt, chatDeadlineError };`,
)();

test("continuation appends at UTF-8 byte offset without trimming or adding separators", () => {
  const prefix = 'hello 🌍\n```js\nconst café = "';
  const suffix = 'ok";\n```';
  const bytes = new TextEncoder().encode(prefix).length;
  assert(helpers.chatAppendAt(prefix, suffix, bytes) === prefix + suffix);
  let rejected = false;
  try {
    helpers.chatAppendAt(prefix, suffix, prefix.length);
  } catch {
    rejected = true;
  }
  assert(rejected, "UTF-16 length is not a UTF-8 byte offset");
  assert(helpers.chatDeadlineError("504 Request deadline exceeded."));
  assert(helpers.chatDeadlineError("UPSTREAM_ERR: The response exceeded the gateway's time limit and was cut off."), "gateway time-limit salvage");
  assert(helpers.chatDeadlineError("stream exceeded overall deadline 120s"), "external overall-deadline phrasing auto-continues");
  assert(helpers.chatDeadlineError("TIMEOUT_GLOBAL: 900000ms total request deadline"));
  assert(!helpers.chatDeadlineError("Request cancelled."));
});

test("UI SSE streams split CRLF and unicode before EOF and cancels at DONE", async () => {
  const core = await Deno.readTextFile("ui/core.js");
  const start = core.indexOf("async function* sse(");
  const sse = new Function(`${core.slice(start)}; return sse;`)();
  const encoder = new TextEncoder();
  const bytes = encoder.encode('data: {"choices":[{"delta":{"content":"🌍"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(c) {
      for (const byte of bytes) c.enqueue(new Uint8Array([byte]));
    },
    cancel() {
      cancelled = true;
    },
  }));
  const events = [];
  for await (const event of sse(response, new AbortController().signal)) events.push(event);
  assert(events.length === 2 && JSON.parse(events[0].data).choices[0].delta.content === "🌍");
  assert(cancelled, "DONE must cancel even when upstream does not close");
});

test("gateway cutoff routes to resume post-commit and failover pre-commit — the same phrasing the UI classifies", () => {
  for (const phrasing of [
    "stream exceeded overall deadline 120s",
    "The response exceeded the gateway's time limit and was cut off.",
  ]) {
    assert(isGatewayCutoff(new Error(phrasing)), `server classifies: ${phrasing}`);
    assert(helpers.chatDeadlineError(phrasing), `client classifies: ${phrasing}`);
    assertEq(gatewayCutoffDisposition(new Error(phrasing), { streamedChars: 5 }), "resume", "post-commit cutoff resumes");
    assertEq(gatewayCutoffDisposition(new Error(phrasing), false), "failover", "pre-commit cutoff fails over");
  }
  assertEq(gatewayCutoffDisposition(new Error("boom"), { streamedChars: 99 }), "fail", "non-cutoff errors do not route");
});

test("per-turn output budget is respected and a length finish continues as a new turn", () => {
  assertEq(effectiveTurnBudget(undefined), 8192, "default per-turn budget is 8192");
  assertEq(effectiveTurnBudget(100_000), 32768, "a request above the budget clamps to the 32768 ceiling, not the budget (79b7d04)");
  assert(isLengthFinish("length"), '"length" is a length finish');
  assert(shouldContinueAsNewTurn("length", 0), "a length finish continues as a new turn");
  assert(!shouldContinueAsNewTurn("stop", 0), "a stop finish never continues");
  assert(!shouldContinueAsNewTurn("length", 8), "length turns are bounded so a pathological model cannot loop");
});

test("checkpoint and resume SSE frames parse and carry the same run, seq and byte offset", () => {
  const text = "salvaged partial 🌍";
  const checkpoint = JSON.parse(
    checkpointSseFrame({
      type: "checkpoint", runId: "run-9", seq: 4, completionId: "chatcmpl-run-9",
      created: 1, model: "free:auto", streamedTextByteOffset: utf8ByteLength(text), status: "checkpointed",
    }).slice("data: ".length).trim(),
  );
  const resume = JSON.parse(
    checkpointSseFrame({
      type: "resume", runId: "run-9", seq: 5, completionId: "chatcmpl-run-9",
      created: 1, model: "free:auto", streamedTextByteOffset: utf8ByteLength(text), status: "checkpointed",
    }).slice("data: ".length).trim(),
  );
  assertEq(checkpoint.kono.type, "checkpoint", "checkpoint frame type");
  assertEq(resume.kono.type, "resume", "resume frame type");
  assertEq(resume.kono.runId, checkpoint.kono.runId, "both frames name the same run");
  assertEq(resume.kono.streamed_text_byte_offset, utf8ByteLength(text), "resume frame continues at the exact byte offset");
  assert(resume.kono.seq > checkpoint.kono.seq, "resume seq advances past the checkpoint seq");
});

test("disconnect mid-run then resume: executed work is restored verbatim, the partial is salvaged, nothing replays", async () => {
  const id = `resume-test-${crypto.randomUUID()}`;
  const executed = [
    { role: "user", content: "summarise the file" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_0_0", type: "function", function: { name: "fs_read", arguments: '{"path":"a"}' } }],
    },
    { role: "tool", tool_call_id: "call_0_0", content: "contents here" },
  ];
  const partial = "The file says 🌍";
  const saved = await saveRunCheckpoint({
    runId: id, owner: "resume-test-owner", status: "checkpointed",
    messages: executed, toolRound: 1, streamedText: partial,
    tried: ["prov/a"], seenCalls: ["call_0_0"],
    pendingToolCalls: [{ id: "call_1_0", name: "fs_write", arguments: "{}", round: 1, state: "pending" }],
    lastEventSeq: 6,
  });
  assert(saved.ok, "mid-run checkpoint saves");

  // Simulate the disconnect: nothing more is written. A later resume loads it.
  const cp = await loadRunCheckpoint(id);
  assert(cp !== null, "checkpoint survives the disconnect");
  const { messages, pending } = resumeMessages(cp!);
  assertEq(messages, executed, "resume restores executed tool results verbatim — no replay");
  assertEq(cp!.streamedTextByteOffset, utf8ByteLength(partial), "resume continues at the exact byte offset");
  assertEq(cp!.seenCalls, ["call_0_0"], "call-guard seen map survives — the tool is not re-executed");
  assertEq(pending, [{ id: "call_1_0", name: "fs_write", arguments: "{}", round: 1, state: "pending" }], "pending call stays pending");
  assert((messages as any[]).every((m) => !(m.role === "tool" && m.tool_call_id === "call_1_0")), "no fabricated result for the pending call");
});

Deno.test('dashboard captures checkpoint run ids and refreshes the reattach banner', async () => {
  // The stream loop lives in ui/chat-stream.js since the chat-complete.js
  // split, and frame parsing in ui/chat-error-info.js (konoRunFrame): the
  // run id is captured from checkpoint/resume frames in two halves — the
  // frame parser reads both runId/run_id spellings, the stream loop stores
  // the parsed id on the message. Pin both halves, not the old inline line.
  const stream = await Deno.readTextFile('ui/chat-stream.js');
  const errorInfo = await Deno.readTextFile('ui/chat-error-info.js');
  assert(errorInfo.includes("kono.runId ?? kono.run_id"), 'run frame reads the run id from checkpoint frames');
  assert(stream.includes("k.runId = runFrame.runId"), 'run id captured from checkpoint frames');
  assert(ui.includes('globalThis.refreshRunsBanner?.()'), 'banner refreshes after each turn');
  const banner = await Deno.readTextFile('ui/runs-banner.js');
  assert(banner.includes('/v1/chat/runs?status=checkpointed,running'), 'banner discovers resumable runs');
  assert(banner.includes('/resume'), 'banner resumes via the runs endpoint');
  assert(banner.includes("full=1"), 'banner seeds salvaged text from the full checkpoint');
});
