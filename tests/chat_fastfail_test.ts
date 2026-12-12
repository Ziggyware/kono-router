// deno-lint-ignore-file no-explicit-any
/**
 * Fast-fail client tests (Packet D) — behavioural, not source greps.
 *
 * Covers the pure helpers the chat UI uses to present hard failures:
 * errorFrameInfo (Packet C structured error fields, with a message-text
 * fallback for the machine code and failure kind) and konoRunFrame
 * (checkpoint/resume bookkeeping frames carrying the run id a gateway
 * cutoff asks the client to resume).
 *
 * The helpers live in ui/chat-error-info.js (split out of
 * ui/chat-complete.js to keep it under the 24 KB cohesive ceiling) and
 * are extracted from there the same way tests/chat_resume_test.ts
 * extracts chatAppendAt/chatDeadlineError from ui/chat-complete.js: the
 * whole module, evaluated with a cleanErrorText shim standing in for
 * the ui/core.js global.
 *
 * DOM rendering of the structured error block, the stop-vs-abort label,
 * and the live resume round-trip are covered by tests/chat_ui_browser.mjs.
 *
 * Run: deno test --unstable-kv -A tests/chat_fastfail_test.ts
 */
import { checkpointSseFrame, utf8ByteLength } from "../routes/chat/checkpoint.ts";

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

const ui = await Deno.readTextFile("ui/chat-error-info.js");
const helpers = new Function(
  `const cleanErrorText = (s, max = 240) => String(s ?? "").replace(/<[^>\\n]{1,200}>/g, " ").trim().slice(0, max);\n${ui}; return { errorFrameInfo, konoRunFrame };`,
)();

test("Packet C enriched frame: structured fields and the bracketed message text agree", () => {
  // Shape from routes/chat/idle.ts enrichedErrorFrame(): the machine code
  // leads the message text, the routing facts follow in brackets, and the
  // same facts ride as structured fields on j.error.
  const frame = {
    error: {
      message: "POISON_SOFTBLOCK: upstream returned an HTML page instead of a completion [provider openrouter | tuple openrouter/free:auto | tier 1 | attempts 3 | kind upstream]",
      provider: "openrouter",
      tuple: "openrouter/free:auto",
      tier: 1,
      attempts: 3,
      kind: "upstream",
    },
  };
  const info = helpers.errorFrameInfo(frame);
  assertEq(info.code, "POISON_SOFTBLOCK", "machine code leads the enriched message text");
  assertEq(info.provider, "openrouter", "provider from the structured field");
  assertEq(info.tuple, "openrouter/free:auto", "tuple from the structured field");
  assertEq(info.tier, 1, "tier from the structured field");
  assertEq(info.attempts, 3, "attempts from the structured field");
  assertEq(info.kind, "upstream", "kind from the structured field");
  // Same facts, structured fields stripped: the bracketed text alone must do.
  const textOnly = helpers.errorFrameInfo({
    error: { message: frame.error.message },
  });
  assertEq(textOnly.provider, "openrouter", "provider recovered from the bracketed text");
  assertEq(textOnly.tuple, "openrouter/free:auto", "tuple recovered from the bracketed text");
  assertEq(textOnly.tier, "1", "tier recovered from the bracketed text");
  assertEq(textOnly.attempts, 3, "attempts recovered from the bracketed text");
  assertEq(textOnly.kind, "upstream", "kind recovered from the bracketed text");
  // Packet C defaults ("unknown" provider/tuple) are not shown as facts.
  const unknown = helpers.errorFrameInfo({
    error: { message: "boom [provider unknown | tuple unknown | tier ? | attempts 0 | kind upstream]", provider: "unknown", tuple: "unknown", tier: null, attempts: 0, kind: "upstream" },
  });
  assertEq(unknown.provider, "", "unknown provider collapses to empty");
  assertEq(unknown.tuple, "", "unknown tuple collapses to empty");
  assertEq(unknown.tier, "", "null tier collapses to empty");
});

test("structured error fields win over message text when Packet C ships them", () => {
  const info = helpers.errorFrameInfo({
    error: {
      message: "UPSTREAM_ERR: boom",
      code: "UPSTREAM_ERR",
      provider: "openrouter",
      tuple: "openrouter/free:auto",
      tier: "free",
      attempts: 3,
      kind: "upstream",
    },
    kono: { failure_kind: "upstream", attempts: 3, endpoints_available: 5 },
    provider: "openrouter",
  });
  assertEq(info.provider, "openrouter", "provider from the structured field");
  assertEq(info.tuple, "openrouter/free:auto", "tuple from the structured field");
  assertEq(info.tier, "free", "tier from the structured field");
  assertEq(info.attempts, 3, "attempts from the structured field");
  assertEq(info.endpoints, 5, "endpoints from the kono mirror");
  assertEq(info.code, "UPSTREAM_ERR", "code from the structured field");
  assertEq(info.kind, "upstream", "kind from the structured field");
});

test("message-text fallback recovers the machine code and kind (HTML poison case)", () => {
  const info = helpers.errorFrameInfo({
    error: { message: "POISON_SOFTBLOCK: upstream returned an HTML page instead of a completion" },
  });
  assertEq(info.code, "POISON_SOFTBLOCK", "POISON_SOFTBLOCK recovered from the message text");
  assertEq(info.kind, "upstream", "poison classifies as an upstream failure");
  assertEq(info.provider, "", "no provider is invented when the frame carries none");
  assertEq(info.attempts, null, "no attempt count is invented when the frame carries none");
});

test("message-text fallback recovers gateway-deadline and rate-limit kinds", () => {
  const deadline = helpers.errorFrameInfo({
    error: { message: "TIMEOUT_GLOBAL: 900000ms total request deadline" },
  });
  assertEq(deadline.code, "TIMEOUT_GLOBAL", "gateway deadline code recovered");
  assertEq(deadline.kind, "timeout", "gateway deadline classifies as timeout");
  const limited = helpers.errorFrameInfo({
    error: { message: "HTTP_429: upstream rate limit exceeded, retry in 30s" },
  });
  assertEq(limited.code, "HTTP_429", "HTTP_429 code recovered");
  assertEq(limited.kind, "rate_limit", "429 classifies as rate_limit");
});

test("kono mirror supplies kind/attempts/endpoints when j.error is bare", () => {
  const info = helpers.errorFrameInfo({
    error: { message: "Every upstream endpoint failed" },
    kono: { failure_kind: "rate_limit", attempts: 2, endpoints_available: 4, retry_after_sec: 30 },
  });
  assertEq(info.kind, "rate_limit", "kind from the kono mirror");
  assertEq(info.attempts, 2, "attempts from the kono mirror");
  assertEq(info.endpoints, 4, "endpoints from the kono mirror");
});

test("konoRunFrame reads checkpoint and resume frames, ignores anything else", () => {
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
  const cp = helpers.konoRunFrame(checkpoint);
  assertEq(cp, { type: "checkpoint", runId: "run-9", seq: 4, byteOffset: utf8ByteLength(text) }, "checkpoint frame carries run, seq and byte offset");
  const rs = helpers.konoRunFrame(resume);
  assertEq(rs, { type: "resume", runId: "run-9", seq: 5, byteOffset: utf8ByteLength(text) }, "resume frame carries run, seq and byte offset");
  assertEq(helpers.konoRunFrame({ kono: { type: "activity", stage: "routing" } }), null, "activity frames are not run frames");
  assertEq(helpers.konoRunFrame({ choices: [{ delta: { content: "hi" } }] }), null, "content chunks are not run frames");
  assertEq(helpers.konoRunFrame({ kono: { type: "resume" } }).runId, "", "a resume frame with no run id reports empty, never a fabricated id");
});
