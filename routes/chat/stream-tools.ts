// Streaming tool-round execution, extracted from routes/chat/stream.ts
// (which sat 91 B under the 24 KB cohesive ceiling at base): cap the batch,
// run the patch hold gate and the ask_user wait-for-human gate, execute
// the router-owned calls, and either loop the turn (tool results back to
// the model) or hand the calls to the client.
//
// This is an async generator: frames are yielded AS THEY ARE PRODUCED, so
// a patch_proposal / question frame reaches the chat UI while the round
// is suspended waiting for the human — buffering frames until the round
// returned (the previous shape) meant the card could only appear after
// the decision it was asking for. The caller yields each frame and reads
// the mutated loop state from the generator's return value.
import { isAdminContext, toolCaps } from "../../engine/dispatch.ts";
import { patchDecisionMs } from "../../engine/deadline.ts";
import type { Json, ScoredCandidate } from "../../types.ts";
import type { Span } from "../../trace.ts";
import type { Context } from "hono";
import { executeOwnedToolCalls } from "../chat-dispatch.ts";
import { declaredToolNames } from "../dispatch/guard.ts";
import { partitionToolCalls } from "../../tools.ts";
import { capToolBatch } from "./checkpoint.ts";
import type { PendingToolCall, RunStatus } from "./checkpoint.ts";
import { toolRoundDisplay } from "./tool-display.ts";
import { toolCallView } from "../../tool-plane/call-parser.ts";
import {
  consumePatchProposal,
  mergeGatedOutcome,
  openPatchProposal,
  partitionPatchCalls,
  patchGateEnabled,
  previewPatchCalls,
  waitPatchDecision,
  type PatchDecision,
  type PatchProposal,
} from "./patch-gate.ts";
import {
  askUserGateEnabled,
  isAskUserCall,
  mergeQuestionOutcome,
  openQuestion,
  waitForAnswer,
  type QuestionRecord,
} from "./ask-user-gate.ts";
import type { ChatSetup } from "./setup.ts";
import type { ChatRequestState } from "./state.ts";

export interface StreamToolRoundResult {
  /** True when the round looped: messages carry the tool results and the caller must `continue` its outer loop. */
  looped: boolean;
  toolRound: number;
  pendingCalls: PendingToolCall[];
  readLoopStopped: boolean;
  first: boolean;
}

type RoundCall = { id: string; type: string; function: { name: string; arguments: string } };
const flat = (call: RoundCall) => ({
  id: call.id,
  name: call.function?.name ?? "tool",
  arguments: call.function?.arguments ?? "",
});

export async function* runStreamToolRound(opts: {
  late: RoundCall[];
  toolRound: number;
  streamedText: string;
  /** Model reasoning streamed this round; attached to the display rows. */
  reasoning?: string;
  first: boolean;
  readLoopStopped: boolean;
  state: ChatRequestState;
  setup: ChatSetup;
  root: Span;
  master: AbortController;
  c: Context;
  body: Json;
  clientToolNames: string[];
  declaredTools: unknown[];
  messages: ChatSetup["messages"];
  seenCalls: Set<string>;
  pendingCalls: PendingToolCall[];
  tried: Set<string>;
  completionOptions: ChatSetup["completionOptions"];
  workspaceToolRequired: boolean;
  baseToolChoice: unknown;
  cand: ScoredCandidate;
  status: (payload: Json) => string;
  chunk: (delta: Record<string, unknown>, finish: string | null, extra?: Json) => string;
  checkpointNow: (status: RunStatus, snap: { streamedText: string; finishReason?: string; force?: boolean }) => Promise<{ ok: boolean; seq: number; reason?: string }>;
  checkpointFrame: (type: "checkpoint" | "resume", seq: number, streamedText: string, status?: RunStatus) => string;
}): AsyncGenerator<string, StreamToolRoundResult> {
  const { cand, clientToolNames, completionOptions, master, root, state, setup } = opts;
  let { first, pendingCalls, toolRound } = opts;
  let readLoopStopped = opts.readLoopStopped;
  const roundSpan = root.child("tool_round", { round: toolRound + 1, calls: opts.late.length, tuple: cand.tupleId, late: true });
  // Tool-call batches stay <=32/round. The remainder is NOT
  // dropped: it is recorded as pending in the checkpoint so
  // the model re-decides it on the next round (fresh call
  // ids), instead of the router silently losing the call.
  const { batch: roundCalls, deferred } = capToolBatch(opts.late);
  pendingCalls = deferred.map((call) => ({
    ...toolCallView(call), id: call.id, round: toolRound + 1, state: "pending" as const,
    note: "deferred: batch exceeded 32 calls per round",
  }));
  const gateCaps = toolCaps(opts.c, state.reqModel, (opts.body as Record<string, unknown>).kono_runner === true);
  const mineIds = new Set(partitionToolCalls(roundCalls, { clientNames: clientToolNames, toolRound }).mine.map((call) => call.id));
  // Patch hold gate (opt-in via kono_patch_approval): router-owned
  // fs_patch/fs_write calls are previewed (dry_run diff) and held
  // for the user's apply/reject decision over SSE. Client-owned
  // calls are never held — the router does not execute them.
  // A preview that errors is executed normally so the model sees
  // the real error; a decision timeout rejects safely.
  const gatedDecisions = new Map<string, PatchDecision>();
  let executableCalls = roundCalls;
  let assistantPushed = false;
  let outcomePushed = false;
  if (patchGateEnabled(opts.body)) {
    const { patch } = partitionPatchCalls(roundCalls.map((call) => ({ ...toolCallView(call), id: call.id })).filter((call) => mineIds.has(call.id)));
    if (patch.length > 0) {
      state.runPhase = "awaiting_patch";
      const previews = await state.lifetime.wait(async () => (previewPatchCalls(patch, { caps: gateCaps, signal: master.signal })));
      // Persist proposals + checkpoint the dangling calls BEFORE the
      // card shows, so a stream cut/resume/deploy restores the exact
      // card (diff + decision state) instead of auto-rejecting it.
      const held = patch.filter((call) => previews.has(call.id));
      if (held.length > 0) {
        for (const call of held) {
          await state.lifetime.wait(async () => openPatchProposal({
            runId: state.runId, owner: state.owner, round: toolRound + 1,
            call, proposal: previews.get(call.id)!,
          })).catch(() => null);
        }
        opts.messages.push({ role: "assistant", content: opts.streamedText || null, tool_calls: roundCalls } as unknown as { role: string; content: unknown });
        assistantPushed = true;
        const saved = await opts.checkpointNow("running", { streamedText: "", force: true });
        if (saved.ok) yield opts.checkpointFrame("checkpoint", saved.seq, "");
      }
      for (const call of patch) {
        const proposal: PatchProposal | undefined = previews.get(call.id);
        if (!proposal) { gatedDecisions.set(call.id, "apply"); continue; }
        yield opts.status({
          type: "patch_proposal",
          run_id: state.runId,
          round: toolRound + 1,
          trace_id: root.traceId,
          proposal,
          timeout_ms: patchDecisionMs(),
        });
        const waited = await state.lifetime.wait(async () => (waitPatchDecision(state.runId, call.id, { signal: master.signal })));
        gatedDecisions.set(call.id, waited.decision);
        // Claim execution/injection exactly once (resume does the same
        // when the stream died before the decision).
        await consumePatchProposal(state.runId, call.id).catch(() => null);
        root.event("patch_decision", { call_id: call.id, name: call.name, path: proposal.path, decision: waited.decision, timed_out: waited.timedOut });
        yield opts.status({
          type: "patch_decision",
          run_id: state.runId,
          round: toolRound + 1,
          trace_id: root.traceId,
          call_id: call.id,
          name: call.name,
          path: proposal.path,
          decision: waited.decision,
          timed_out: waited.timedOut,
        });
      }
      state.runPhase = "running_tools";
      executableCalls = roundCalls.filter((call) => gatedDecisions.get(call.id) !== "reject");
    }
  }
  // Wait-for-human gate (opt-in via kono_ask_user): router-owned ask_user
  // calls are recorded as pending questions BEFORE the round suspends
  // (routes/chat/ask-user-gate.ts), so the question, its expiry and any
  // answer survive a restart. Client-owned calls are never held, and a
  // call outside the declared set is never held either — it must hit the
  // same TOOL_NOT_DECLARED refusal as any other undeclared tool. Invalid
  // arguments are not held: the call executes normally and the model
  // sees the real validation error instead of a card it cannot answer.
  const heldQuestions = new Map<string, QuestionRecord>();
  if (askUserGateEnabled(opts.body)) {
    const declared = opts.declaredTools.length ? declaredToolNames(opts.declaredTools) : null;
    for (const call of executableCalls.map(flat)) {
      if (!isAskUserCall(call.name) || !mineIds.has(call.id)) continue;
      if (declared && !declared.has("ask_user")) continue;
      try {
        const record = await state.lifetime.wait(async () =>
          openQuestion({ runId: state.runId, owner: state.owner, call }));
        heldQuestions.set(call.id, record);
      } catch (e) {
        if (master.signal.aborted) throw e;
        root.event("question_open_failed", { call_id: call.id, error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      }
    }
    if (heldQuestions.size > 0) {
      executableCalls = executableCalls.filter((call) => !heldQuestions.has(call.id));
    }
  }
  if (partitionToolCalls(executableCalls, { clientNames: clientToolNames, toolRound }).mine.length) {
    yield opts.status({
      type: "tool_round",
      round: toolRound + 1,
      trace_id: root.traceId,
      stage: "running",
      tools: executableCalls.map((call) => ({ ...toolCallView(call), id: call.id, status: "running" })),
    });
  }
  state.runPhase = "running_tools";
  // Nothing left to execute (all rejected / all held questions): the
  // round still belongs to the router — synthesize the outcome so the
  // rejections and answers reach the model as tool results instead of
  // the client handoff below.
  const rawOutcome = executableCalls.length === 0
    ? { loop: true, messages: [], executed: [] }
    : await state.lifetime.wait(async () => (executeOwnedToolCalls(executableCalls, { span: roundSpan, signal: master.signal, admin: isAdminContext(opts.c), clientNames: clientToolNames, runId: state.runId, caps: gateCaps, declaredTools: opts.declaredTools, researchQuality: (opts.body as Record<string, unknown>).kono_research_quality === "deep" ? "deep" : "standard" })));
  let outcome = gatedDecisions.size > 0 ? mergeGatedOutcome(rawOutcome, roundCalls.map((call) => ({ ...toolCallView(call), id: call.id })), gatedDecisions) : rawOutcome;
  // Suspend for the human AFTER the round's other tools ran: the
  // checkpointed prefix (assistant tool_calls + executed results, with
  // the ask_user call dangling) is exactly what a post-restart resume
  // needs to inject the answer against the same call id.
  if (heldQuestions.size > 0) {
    if (!assistantPushed) {
      opts.messages.push({ role: "assistant", content: opts.streamedText || null, tool_calls: roundCalls } as unknown as { role: string; content: unknown });
      assistantPushed = true;
    }
    for (const m of outcome.messages) opts.messages.push(m);
    outcomePushed = true;
    const saved = await opts.checkpointNow("running", { streamedText: "", force: true });
    if (saved.ok) yield opts.checkpointFrame("checkpoint", saved.seq, "");
    const resolved = new Map<string, QuestionRecord>();
    for (const call of roundCalls.map((call) => ({ ...toolCallView(call), id: call.id }))) {
      const opened = heldQuestions.get(call.id);
      if (!opened) continue;
      let record = opened;
      if (record.status === "pending") {
        state.runPhase = "awaiting_answer";
        yield opts.status({
          type: "question",
          run_id: state.runId,
          round: toolRound + 1,
          trace_id: root.traceId,
          question: {
            call_id: record.callId,
            question: record.question,
            options: record.options,
            kind: record.kind,
            expires_at: record.expiresAt,
            timeout_ms: record.expiresAt > 0 ? Math.max(0, record.expiresAt - Date.now()) : 0,
          },
        });
        record = await state.lifetime.wait(async () =>
          waitForAnswer(state.runId, call.id, { signal: master.signal }));
        state.runPhase = "running_tools";
      }
      resolved.set(call.id, record);
      root.event("question_resolved", { call_id: call.id, status: record.status });
      yield opts.status({
        type: "question_result",
        run_id: state.runId,
        round: toolRound + 1,
        trace_id: root.traceId,
        call_id: call.id,
        status: record.status,
        ...(record.status === "answered" ? { answer: record.answer ?? "" } : {}),
      });
    }
    outcome = mergeQuestionOutcome({ ...outcome, loop: true }, roundCalls.map((call) => ({ ...toolCallView(call), id: call.id })), resolved);
    // The other results are already in messages[] (checkpoint prefix);
    // append only the question results, in call order.
    for (const m of outcome.messages) {
      const id = String((m as Record<string, unknown>).tool_call_id ?? "");
      if (resolved.has(id)) opts.messages.push(m);
    }
  }
  if (outcome.loop) {
    for (const call of roundCalls) opts.seenCalls.add(call.id);
    roundSpan.end("ok", { executed: outcome.executed.length, failures: outcome.executed.filter((e) => !e.ok).length });
    if (!assistantPushed) {
      opts.messages.push({ role: "assistant", content: opts.streamedText || null, tool_calls: roundCalls } as unknown as { role: string; content: unknown });
    }
    if (!outcomePushed) {
      for (const m of outcome.messages) opts.messages.push(m);
    }
    toolRound += 1;
    if (opts.workspaceToolRequired && toolRound === 1) completionOptions.tool_choice = opts.baseToolChoice;
    if (toolRound >= setup.agentRoundsNow() && clientToolNames.length === 0) completionOptions.tool_choice = "none";
    if (outcome.readLoop) {
      readLoopStopped = true;
      completionOptions.tool_choice = "none";
      opts.messages.push({ role: "system", content: outcome.loopNote ?? "[router] Repeated identical file reads made no progress. The file contents are already in tool messages. Stop reading and answer now using those results; state any remaining blocker honestly." });
      root.event("read_loop_stopped", { round: toolRound });
    }
    // Error streak: every executed call in the round failed. Feeding the
    // raw errors back for another round is how small provider/tool hiccups
    // turn into a tail of retries and fresh board tasks. Force the final
    // answer instead: no tools, no retries, no new tasks.
    const executedAll = outcome.executed ?? [];
    if (executedAll.length >= 2 && executedAll.every((entry) => !entry.ok)) {
      completionOptions.tool_choice = "none";
      const firstError = String(executedAll.find((entry) => !entry.ok)?.error ?? "unknown error").replace(/\s+/g, " ").slice(0, 200);
      opts.messages.push({ role: "system", content: `[router] All ${executedAll.length} tool calls in the last round failed (first error: ${firstError}). Do not retry them unchanged and do not create new tasks or board entries to work around the failures; take a materially different approach once, or answer now and state the blocker honestly.` });
      root.event("tool_error_streak_stopped", { round: toolRound, failures: executedAll.length });
    }
    opts.tried.delete(cand.tupleId);
    yield opts.status({
      type: "tool_round",
      round: toolRound,
      tuple: cand.tupleId,
      trace_id: root.traceId,
      tools: toolRoundDisplay(outcome, roundCalls, "", opts.reasoning ?? ""),
    });
    // Checkpoint after every tool round, unthrottled: executed
    // results are in messages[] verbatim and are never replayed.
    const saved = await opts.checkpointNow("running", { streamedText: "", force: true });
    if (saved.ok) yield opts.checkpointFrame("checkpoint", saved.seq, "");
    return { looped: true, toolRound, pendingCalls, readLoopStopped, first };
  }
  roundSpan.end("ok", { executed: 0, reason: "tool calls belong to the client" });
  const handoff: Record<string, unknown> = { tool_calls: opts.late };
  if (first) handoff.role = "assistant";
  first = false;
  yield opts.chunk(handoff, null);
  return { looped: false, toolRound, pendingCalls, readLoopStopped, first };
}
