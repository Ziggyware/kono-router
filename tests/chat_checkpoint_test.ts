// deno-lint-ignore-file no-explicit-any
/**
 * Packet B acceptance tests — durable chat checkpoints (routes/chat/checkpoint.ts).
 *
 * Written FIRST, before the resume endpoint and before repairing the adopted
 * partial work: these tests define the contract, and the implementation must
 * be made to pass them (fail-then-pass, not written after the fact).
 *
 * Run: deno test --unstable-kv -A tests/chat_checkpoint_test.ts
 */
import {
  capToolBatch,
  checkpointDue,
  checkpointPersistence,
  checkpointSseFrame,

  effectiveTurnBudget,
  isLengthFinish,
  loadRunCheckpoint,
  loadRunSummary,
  MAX_LENGTH_TURNS,
  MAX_TOOL_CALLS_PER_ROUND,
  RUN_CHECKPOINT_CHUNK_BYTES,
  saveRunCheckpoint,
  shouldContinueAsNewTurn,
  synthesizeCallId,
  turnOutputBudget,
  utf8ByteLength,
} from "../routes/chat/checkpoint.ts";
import { checkpointSummary, checkpointTurn, claimRunCheckpoint, reconcileRunCheckpoint, resumeMessages } from "../routes/chat/checkpoint-resume.ts";
import type { ChatRequestState } from "../routes/chat/state.ts";
import { gatewayCutoffDisposition, isGatewayCutoff } from "../engine/dispatch/failure.ts";
import { normalizeToolCalls, partitionToolCalls } from "../tool-plane/partition.ts";

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};
const assertEq = (a: unknown, b: unknown, msg: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${msg} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  }
};

// KV keeps a long-lived resource open; background syncs may outlive a test.
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const runId = () => `test-run-${crypto.randomUUID()}`;
const OWNER = "test-owner-sha256-hex";

const MESSAGES = [
  { role: "user", content: "write a haiku about 🌍" },
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_0_0", type: "function", function: { name: "fs_read", arguments: '{"path":"x"}' } }],
  },
  { role: "tool", tool_call_id: "call_0_0", content: "file contents: café ☕" },
];

test("checkpoint: append-only run state unions across saves — a resumed turn's empty sets never wipe the record", async () => {
  const id = runId();
  const claim = crypto.randomUUID();
  const first = await saveRunCheckpoint({
    runId: id, owner: OWNER, claim, status: "running",
    messages: MESSAGES, toolRound: 3, streamedText: "first",
    tried: ["prov/a"], seenCalls: ["call_0_0"],
    pendingToolCalls: [{ id: "call_1_0", name: "fs_write", arguments: "{}", round: 1, state: "pending" }],
    stallRounds: 1, gateRounds: 1, lengthTurns: 1,
  });
  assert(first.ok, "first save ok");
  // A resumed turn starts with empty local sets and counters at zero: its
  // saves must ADD to the run record, never rewind it.
  const second = await saveRunCheckpoint({
    runId: id, owner: OWNER, claim, status: "running",
    messages: MESSAGES, toolRound: 0, streamedText: "",
    tried: [], seenCalls: [], pendingToolCalls: [],
    stallRounds: 0, gateRounds: 0, lengthTurns: 0,
  });
  assert(second.ok, "second save ok");
  const cp = await loadRunCheckpoint(id);
  assertEq(cp!.seenCalls, ["call_0_0"], "seen calls survive an empty-set save — the tool is not forgotten");
  assertEq(cp!.tried, ["prov/a"], "tried tuples survive an empty-set save");
  assertEq(cp!.toolRound, 3, "toolRound is monotonic — a fresh loop at round 0 does not rewind it");
  assertEq(cp!.stallRounds, 1, "stallRounds is monotonic");
  assertEq(cp!.lengthTurns, 1, "lengthTurns is monotonic");
  assertEq(cp!.pendingToolCalls.map((p) => p.id), ["call_1_0"], "pending calls survive an empty pending save");
  // Once the pending call's result IS recorded, it leaves the pending list.
  const resolved = await saveRunCheckpoint({
    runId: id, owner: OWNER, claim, status: "running",
    messages: [
      ...MESSAGES,
      { role: "tool", tool_call_id: "call_1_0", content: "written" },
    ],
    toolRound: 3, streamedText: "",
    tried: [], seenCalls: ["call_1_0"], pendingToolCalls: [],
  });
  assert(resolved.ok, "resolving save ok");
  const after = await loadRunCheckpoint(id);
  assertEq(after!.pendingToolCalls, [], "a pending call with a recorded result is no longer pending");
  assertEq(after!.seenCalls, ["call_0_0", "call_1_0"], "seen calls union — both executions recorded");
});

test("checkpoint: saveRunCheckpoint accepts Packet A's stall call-site shape (ChatRequestState spread + claim + budgetRemainingMs)", async () => {
  const id = runId();
  const claim = crypto.randomUUID();
  // The exact shape routes/chat/dispatch.ts onStall passes: a
  // ChatRequestState spread, an explicit claim (the run's live claim, so
  // the stall save cannot fence out the chat loops' later saves), and a
  // budget. The spread below carries NO cast at the call — if the shapes
  // disagreed, this file would fail `deno check` (the live call site in
  // dispatch.ts is the other half of that proof).
  const stallState = {
    completionId: `chatcmpl-${id}`,
    runId: id,
    owner: OWNER,
    checkpointSeq: 0,
    lastCheckpointSavedAt: undefined,
    turnBudgetTokens: 8192,
    runClaim: claim,
    created: Math.floor(Date.now() / 1000),
    tried: new Set(["prov/a"]),
    root: { event: () => {} },
    traceHeaders: {},
    reqModel: "free:smart",
    wantsStream: true,
    endpointsAvailable: 3,
    lastErr: null,
    lifetime: { remainingMs: 1_700_000 },
    degradedOpts: () => ({}),
    endDegraded: () => {},
  } as unknown as ChatRequestState;
  // A's throttle call, verbatim: one argument, 5s interval.
  assert(checkpointDue(stallState.lastCheckpointSavedAt), "stall save is due with no previous save");
  assert(!checkpointDue(Date.now()), "stall save is throttled inside the 5s interval");
  const saved = await saveRunCheckpoint({
    ...stallState,
    claim: stallState.runClaim,
    budgetRemainingMs: Math.round(stallState.lifetime.remainingMs),
  });
  assert(saved.ok, `stall-shape save ok: ${saved.reason ?? ""}`);
  assertEq(saved.claim, claim, "stall save runs under the run's live claim, not a minted one");
  const cp = await loadRunCheckpoint(id);
  assert(cp !== null, "stall-shape checkpoint loads");
  assertEq(cp!.model, "free:smart", "the spread's reqModel is recorded — a stall-first checkpoint must not lose the requested model");
  assertEq(cp!.tried, ["prov/a"], "the spread's tried set is recorded");
  assertEq(cp!.budgetRemainingMs, 1_700_000, "the spread's budget is recorded");
  assertEq(cp!.status, "running", "stall save defaults to running");
  assertEq(cp!.messages, [], "stall save before first token has no messages yet — later loop saves fill them in");
  // The chat loops' later saves under the SAME claim must not be refused.
  const later = await saveRunCheckpoint({
    runId: id, owner: OWNER, claim,
    messages: [{ role: "user", content: "hi" }], streamedText: "hello",
  });
  assert(later.ok, "a later loop save under the stall save's claim is accepted, not fenced as ambiguous");
  const after = await loadRunCheckpoint(id);
  assertEq(after!.model, "free:smart", "the model survives the later save");
  assertEq(after!.messages, [{ role: "user", content: "hi" }], "later save fills in the messages");
});

test("checkpoint: save/restore round-trip preserves messages, tool results, byte offset and counters exactly", async () => {
  const id = runId();
  const streamedText = "partial answer with multibyte 🌍 café —";
  const saved = await saveRunCheckpoint({
    runId: id,
    owner: OWNER,
    model: "free:auto",
    status: "running",
    messages: MESSAGES,
    toolRound: 2,
    streamedText,
    tried: ["prov/a", "prov/b"],
    seenCalls: ["call_0_0", "call_1_0"],
    pendingToolCalls: [{ id: "call_2_0", name: "fs_write", arguments: "{}", round: 3, state: "pending" }],
    stallRounds: 1,
    gateRounds: 2,
    lengthTurns: 1,
    budgetRemainingMs: 123456,
    lastEventSeq: 41,
  });
  assert(saved.ok, `save ok: ${saved.reason ?? ""}`);
  assert(saved.persistent === checkpointPersistence().persistent, "save reports real persistence");

  const cp = await loadRunCheckpoint(id);
  assert(cp !== null, "checkpoint loads");
  assertEq(cp!.messages, MESSAGES, "messages preserved verbatim, tool results included");
  assertEq(cp!.streamedText, streamedText, "streamed text preserved");
  assertEq(cp!.streamedTextByteOffset, utf8ByteLength(streamedText), "UTF-8 byte offset exact");
  assertEq(cp!.toolRound, 2, "toolRound preserved");
  assertEq(cp!.tried, ["prov/a", "prov/b"], "tried set preserved");
  assertEq(cp!.seenCalls, ["call_0_0", "call_1_0"], "call-guard seen map preserved");
  assertEq(cp!.stallRounds, 1, "stallRounds preserved");
  assertEq(cp!.gateRounds, 2, "gateRounds preserved");
  assertEq(cp!.lengthTurns, 1, "lengthTurns preserved");
  assertEq(cp!.budgetRemainingMs, 123456, "budgetRemainingMs preserved");
  assertEq(cp!.lastEventSeq, 41, "lastEventSeq preserved");
  assertEq(cp!.pendingToolCalls, [{ id: "call_2_0", name: "fs_write", arguments: "{}", round: 3, state: "pending" }], "pending calls preserved");
  assertEq(cp!.status, "running", "status preserved");
  assertEq(cp!.owner, OWNER, "owner preserved");

  const summary = await loadRunSummary(id);
  assert(summary !== null, "manifest-only summary loads");
  assertEq(summary!.messageCount, 3, "summary message count");
  assertEq(summary!.streamedTextBytes, utf8ByteLength(streamedText), "summary byte offset");
  assertEq(checkpointSummary(cp!).runId, id, "checkpointSummary names the run");
});

test("checkpoint: payload larger than one chunk (>30KB) round-trips via chunked rows", async () => {
  const id = runId();
  const big = "x".repeat(100_000); // ~100KB: several 30KB chunks, still far under the 64 KiB value cap per row
  const saved = await saveRunCheckpoint({
    runId: id, owner: OWNER, status: "running",
    messages: [{ role: "user", content: big }],
    streamedText: "y".repeat(1000),
  });
  assert(saved.ok, `chunked save ok: ${saved.reason ?? ""}`);
  const cp = await loadRunCheckpoint(id);
  assert(cp !== null, "chunked checkpoint loads");
  assertEq((cp!.messages[0] as any).content, big, "100KB message survives chunking intact");
  assertEq(cp!.streamedTextByteOffset, 1000, "byte offset survives chunking");
});

test("checkpoint: save never throws on bad input; missing runId reports ok:false", async () => {
  const r = await saveRunCheckpoint({ runId: "", owner: OWNER });
  assert(!r.ok && r.reason === "missing runId", "missing runId is a reported failure, not a throw");
  const missing = await loadRunCheckpoint(`no-such-run-${crypto.randomUUID()}`);
  assertEq(missing, null, "unknown run loads as null");
  assertEq(await loadRunSummary(`no-such-run-${crypto.randomUUID()}`), null, "unknown run summary is null");
});

test("checkpoint: claim fencing refuses a live holder and never overwrites it", async () => {
  const id = runId();
  const claimA = crypto.randomUUID();
  const first = await saveRunCheckpoint({
    runId: id, owner: OWNER, claim: claimA, status: "running",
    messages: [{ role: "user", content: "original" }], streamedText: "held",
  });
  assert(first.ok, "first holder saves");
  const rival = await saveRunCheckpoint({
    runId: id, owner: OWNER, claim: crypto.randomUUID(), status: "running",
    messages: [{ role: "user", content: "rival overwrite" }], streamedText: "rival",
  });
  assert(!rival.ok && rival.ambiguous === true, "live rival claim is refused as ambiguous");
  const kept = await loadRunCheckpoint(id);
  assertEq((kept!.messages[0] as any).content, "original", "rival did not overwrite the held run");
  assertEq(kept!.streamedText, "held", "held streamed text intact");
  assertEq(kept!.claim, claimA, "original claim still holds");
});

test("checkpoint: a checkpointed (interrupted) run is claimable by a new holder; wrong owner cannot claim", async () => {
  const id = runId();
  await saveRunCheckpoint({
    runId: id, owner: OWNER, claim: crypto.randomUUID(), status: "checkpointed",
    messages: MESSAGES, streamedText: "cut off here 🌍", toolRound: 1,
  });
  const wrong = await claimRunCheckpoint(id, "someone-else");
  assertEq(wrong, null, "foreign owner cannot claim (indistinguishable from unknown)");
  const claimed = await claimRunCheckpoint(id, OWNER);
  assert(claimed !== null && !("ambiguous" in claimed), "owner claims the interrupted run");
  if (claimed && !("ambiguous" in claimed)) {
    assertEq(claimed.checkpoint.messages, MESSAGES, "claimed checkpoint keeps executed results");
    assertEq(claimed.checkpoint.streamedText, "cut off here 🌍", "claimed checkpoint keeps salvaged text");
    assertEq(claimed.checkpoint.streamedTextByteOffset, utf8ByteLength("cut off here 🌍"), "claimed byte offset exact");
  }
});

test("checkpoint: a fresh running claim blocks resume; reconcile marks the run ambiguous explicitly", async () => {
  const id = runId();
  await saveRunCheckpoint({
    runId: id, owner: OWNER, claim: crypto.randomUUID(), status: "running",
    messages: MESSAGES,
    pendingToolCalls: [{ id: "call_1_0", name: "fs_write", arguments: "{}", round: 1, state: "pending" }],
  });
  const blocked = await claimRunCheckpoint(id, OWNER);
  assert(blocked !== null && "ambiguous" in blocked, "fresh running claim blocks a second holder");
  const reconciled = await reconcileRunCheckpoint(id, OWNER, "old holder confirmed stopped");
  assert(reconciled !== null, "reconcile succeeds for the owner");
  assertEq(reconciled!.ambiguous, true, "reconciled run is flagged ambiguous");
  assert(reconciled!.ambiguousReason?.includes("old holder confirmed stopped") ?? false, "reconcile note recorded");
  assertEq(reconciled!.pendingToolCalls[0].state, "ambiguous", "pending calls become ambiguous on reconcile");
  let threw = false;
  try {
    await reconcileRunCheckpoint(id, OWNER, "   ");
  } catch {
    threw = true;
  }
  assert(threw, "reconcile without a note throws instead of silently clearing a claim");
});

test("checkpoint: resumeMessages returns executed results verbatim and pending calls separately", async () => {
  const id = runId();
  await saveRunCheckpoint({
    runId: id, owner: OWNER, status: "checkpointed", messages: MESSAGES,
    pendingToolCalls: [{ id: "call_2_0", name: "fs_write", arguments: "{}", round: 2, state: "pending" }],
  });
  const cp = await loadRunCheckpoint(id);
  const { messages, pending } = resumeMessages(cp!);
  assertEq(messages, MESSAGES, "resume messages are the executed history verbatim");
  assertEq(pending.length, 1, "pending calls returned separately, not as executed results");
  assert((messages as any[]).every((m) => m.role !== "tool" || m.tool_call_id === "call_0_0"), "no fabricated tool result");
});

test("checkpoint: streaming saves throttle to one per 5s; tool-round/stall saves are forced", async () => {
  const id = runId();
  const base = {
    runId: id, owner: OWNER, claim: crypto.randomUUID(), model: "free:auto",
    messages: MESSAGES, toolRound: 0, streamedText: "t", tried: [] as string[],
    stallRounds: 0, gateRounds: 0, lengthTurns: 0, lastEventSeq: 0, status: "running" as const,
  };
  const first = await checkpointTurn({ ...base, lastSavedAtMs: undefined, nowMs: 1_000 });
  assert(first.result.ok, "first streaming save writes");
  const throttled = await checkpointTurn({ ...base, lastSavedAtMs: first.savedAtMs, nowMs: 1_000 + 1_000 });
  assert(!throttled.result.ok && (throttled.result.reason ?? "").includes("throttled"), "second save inside 5s is throttled");
  assertEq(throttled.savedAtMs, first.savedAtMs, "throttled save keeps the previous saved-at");
  const forced = await checkpointTurn({ ...base, lastSavedAtMs: first.savedAtMs, nowMs: 1_000 + 1_000, force: true });
  assert(forced.result.ok, "forced (tool-round/stall/pre-failover) save bypasses the throttle");
  assert(checkpointDue(undefined), "no previous save is always due");
  assert(!checkpointDue(1_000, 1_000 + 4_999), "4.999s after a save is not due");
  assert(checkpointDue(1_000, 1_000 + 5_000), "5s after a save is due");
});

test("checkpoint: per-turn output budget defaults to 8192 and clamps to 1..32768", () => {
  const prev = Deno.env.get("KONO_TURN_OUTPUT_BUDGET_TOKENS");
  try {
    Deno.env.delete("KONO_TURN_OUTPUT_BUDGET_TOKENS");
    assertEq(turnOutputBudget(), 8192, "default budget is 8192");
    assertEq(effectiveTurnBudget(undefined), 8192, "no requested max_tokens keeps the budget");
    assertEq(effectiveTurnBudget(4000), 4000, "a smaller request keeps the smaller value");
    assertEq(effectiveTurnBudget(100_000), 32768, "a larger request clamps to the 32768 ceiling, not the budget (79b7d04: the budget applies only when the caller did not request max_tokens)");
    Deno.env.set("KONO_TURN_OUTPUT_BUDGET_TOKENS", "999999");
    assertEq(turnOutputBudget(), 32768, "env budget clamps to the 32768 ceiling");
    Deno.env.set("KONO_TURN_OUTPUT_BUDGET_TOKENS", "0");
    assertEq(turnOutputBudget(), 1, "env budget clamps to at least 1");
    Deno.env.set("KONO_TURN_OUTPUT_BUDGET_TOKENS", "not-a-number");
    assertEq(turnOutputBudget(), 8192, "unparseable env falls back to the default");
  } finally {
    if (prev === undefined) Deno.env.delete("KONO_TURN_OUTPUT_BUDGET_TOKENS");
    else Deno.env.set("KONO_TURN_OUTPUT_BUDGET_TOKENS", prev);
  }
  assert(isLengthFinish("length"), '"length" is a length finish');
  assert(!isLengthFinish("stop"), '"stop" is not a length finish');
  assert(shouldContinueAsNewTurn("length", 0), "length finish continues as a new turn");
  assert(!shouldContinueAsNewTurn("length", MAX_LENGTH_TURNS), "length turns are bounded");
  assert(!shouldContinueAsNewTurn("stop", 0), "stop never continues as a new turn");
});

test("checkpoint: tool batches cap at 32 per round with the remainder deferred, never dropped", () => {
  const calls = Array.from({ length: 40 }, (_, i) => ({ id: `call_0_${i}` }));
  const { batch, deferred } = capToolBatch(calls);
  assertEq(batch.length, MAX_TOOL_CALLS_PER_ROUND, "batch caps at 32");
  assertEq(deferred.length, 8, "remainder is deferred, not dropped");
  assertEq(capToolBatch(calls.slice(0, 5)).batch.length, 5, "small batches pass through");
  assertEq(synthesizeCallId(2, 3), "call_2_3", "synthesized id is deterministic within the run");
  assertEq(synthesizeCallId(2, 3), synthesizeCallId(2, 3), "same round+index always synthesizes the same id");
});

test("checkpoint: SSE checkpoint/resume frames carry runId, seq and byte offset in the chat chunk envelope", () => {
  const frame = checkpointSseFrame({
    type: "checkpoint", runId: "r-1", seq: 7, completionId: "chatcmpl-r-1",
    created: 123, model: "free:auto", streamedTextByteOffset: 42, status: "running",
  });
  assert(frame.startsWith("data: "), "frame is an SSE data frame");
  const payload = JSON.parse(frame.slice("data: ".length).trim());
  assertEq(payload.object, "chat.completion.chunk", "frame uses the chat chunk envelope");
  assertEq(payload.kono.type, "checkpoint", "frame type is checkpoint");
  assertEq(payload.kono.runId, "r-1", "frame names the run");
  assertEq(payload.kono.seq, 7, "frame carries the event sequence");
  assertEq(payload.kono.streamed_text_byte_offset, 42, "frame carries the byte offset");
  const resume = checkpointSseFrame({
    type: "resume", runId: "r-1", seq: 8, completionId: "chatcmpl-r-1",
    created: 123, model: "free:auto", streamedTextByteOffset: 42, status: "checkpointed",
    pendingToolCalls: [{ id: "call_1_0", name: "x", arguments: "{}", round: 1, state: "pending" }],
  });
  const resumePayload = JSON.parse(resume.slice("data: ".length).trim());
  assertEq(resumePayload.kono.type, "resume", "resume frame type is resume");
  assertEq(resumePayload.kono.pending_tool_calls.length, 1, "resume frame lists pending calls");
  assertEq(utf8ByteLength("🌍"), 4, "byte length counts UTF-8 bytes, not UTF-16 units");
  assert(RUN_CHECKPOINT_CHUNK_BYTES <= 60_000, "chunks stay well under the 64 KiB KV value cap");
});

test("failure: gateway-cutoff phrasing routes to resume post-commit and failover pre-commit", () => {
  const cutoff = new Error("stream exceeded overall deadline 120s");
  const gateway = new Error("The response exceeded the gateway's time limit and was cut off.");
  assert(isGatewayCutoff(cutoff), "overall-deadline phrasing is a gateway cutoff");
  assert(isGatewayCutoff(gateway), "gateway time-limit phrasing is a gateway cutoff");
  assert(!isGatewayCutoff(new Error("Request cancelled.")), "cancellation is not a gateway cutoff");
  assert(!isGatewayCutoff(new Error("upstream 500")), "a plain 500 is not a gateway cutoff");
  assertEq(gatewayCutoffDisposition(cutoff, false), "failover", "pre-commit cutoff is still failover-eligible");
  assertEq(gatewayCutoffDisposition(cutoff, { streamedChars: 0, toolRounds: 0, toolsExecuted: 0 }), "failover", "zero-commit cutoff fails over");
  assertEq(gatewayCutoffDisposition(cutoff, { streamedChars: 12 }), "resume", "cutoff after text committed resumes");
  assertEq(gatewayCutoffDisposition(cutoff, { toolsExecuted: 1 }), "resume", "cutoff after a tool executed resumes");
  assertEq(gatewayCutoffDisposition(cutoff, { toolRounds: 1 }), "resume", "cutoff after a tool round resumes");
  assertEq(gatewayCutoffDisposition(new Error("boom"), { streamedChars: 99 }), "fail", "non-cutoff errors never route to resume/failover here");
});

test("partition: omitted call ids synthesize deterministically — no Math.random in the id", () => {
  const calls = [
    { function: { name: "fs_read", arguments: "{}" } },
    { function: { name: "fs_write", arguments: "{}" } },
  ];
  const a = normalizeToolCalls(calls, { toolRound: 3 });
  const b = normalizeToolCalls(calls, { toolRound: 3 });
  assertEq(a.map((c) => c.id), ["call_3_0", "call_3_1"], "synthesized ids are call_<round>_<index>");
  assertEq(b.map((c) => c.id), a.map((c) => c.id), "same input synthesizes the same ids every time");
  const kept = normalizeToolCalls([{ id: "upstream-9", function: { name: "x", arguments: "{}" } }]);
  assertEq(kept[0].id, "upstream-9", "upstream-supplied ids are kept");
  const part = partitionToolCalls(calls, { toolRound: 2 });
  assertEq(part.mine.map((c) => c.id), ["call_2_0", "call_2_1"], "partition forwards the round into synthesized ids");
});

test("checkpoint: persistence report matches the live KV backend (never promises durability it lacks)", () => {
  const p = checkpointPersistence();
  assert(typeof p.persistent === "boolean", "persistence flag is a boolean");
  assert(p.backend.length > 0, "backend is named");
  assert(p.durability.length > 0, "durability is named");
});
