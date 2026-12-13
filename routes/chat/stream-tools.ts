// Streaming tool-round execution, extracted from routes/chat/stream.ts
// (which sat 91 B under the 24 KB cohesive ceiling at base): cap the batch,
// run the patch hold gate, execute the router-owned calls, and either loop
// the turn (tool results back to the model) or hand the calls to the client.
//
// The block yields SSE frames and `continue`s the outer loop, so it returns
// the frames it emitted plus the mutated loop state instead of yielding
// directly; the caller yields the frames in order and `continue`s on looped.
import { isAdminContext, toolCaps } from "../../engine/dispatch.ts";
import { patchDecisionMs } from "../../engine/deadline.ts";
import type { Json, ScoredCandidate } from "../../types.ts";
import type { Span } from "../../trace.ts";
import type { Context } from "hono";
import { executeOwnedToolCalls } from "../chat-dispatch.ts";
import { partitionToolCalls } from "../../tools.ts";
import { capToolBatch } from "./checkpoint.ts";
import type { PendingToolCall, RunStatus } from "./checkpoint.ts";
import { toolRoundDisplay } from "./tool-display.ts";
import {
  mergeGatedOutcome,
  partitionPatchCalls,
  patchGateEnabled,
  previewPatchCalls,
  waitPatchDecision,
  type PatchDecision,
  type PatchProposal,
} from "./patch-gate.ts";
import type { ChatSetup } from "./setup.ts";
import type { ChatRequestState } from "./state.ts";

export interface StreamToolRoundResult {
  /** SSE frames to yield, in order (status + checkpoint frames). */
  frames: string[];
  /** True when the round looped: messages carry the tool results and the caller must `continue` its outer loop. */
  looped: boolean;
  toolRound: number;
  pendingCalls: PendingToolCall[];
  readLoopStopped: boolean;
  first: boolean;
}

export async function runStreamToolRound(opts: {
  late: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  toolRound: number;
  streamedText: string;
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
  checkpointNow: (status: RunStatus, snap: { streamedText: string; finishReason?: string; force?: boolean }) => Promise<{ ok: boolean; seq: number }>;
  checkpointFrame: (type: "checkpoint" | "resume", seq: number, streamedText: string, status?: RunStatus) => string;
}): Promise<StreamToolRoundResult> {
  const { cand, clientToolNames, completionOptions, master, root, state, setup } = opts;
  const frames: string[] = [];
  let { first, pendingCalls, toolRound } = opts;
  let readLoopStopped = opts.readLoopStopped;
  const roundSpan = root.child("tool_round", { round: toolRound + 1, calls: opts.late.length, tuple: cand.tupleId, late: true });
  // Tool-call batches stay <=32/round. The remainder is NOT
  // dropped: it is recorded as pending in the checkpoint so
  // the model re-decides it on the next round (fresh call
  // ids), instead of the router silently losing the call.
  const { batch: roundCalls, deferred } = capToolBatch(opts.late);
  pendingCalls = deferred.map((call) => ({
    id: call.id, name: call.function?.name ?? "tool",
    arguments: call.function?.arguments ?? "", round: toolRound + 1, state: "pending" as const,
    note: "deferred: batch exceeded 32 calls per round",
  }));
  // Patch hold gate (opt-in via kono_patch_approval): router-owned
  // fs_patch/fs_write calls are previewed (dry_run diff) and held
  // for the user's apply/reject decision over SSE. Client-owned
  // calls are never held — the router does not execute them.
  // A preview that errors is executed normally so the model sees
  // the real error; a decision timeout rejects safely.
  const gateCaps = toolCaps(opts.c, state.reqModel, (opts.body as Record<string, unknown>).kono_runner === true);
  const gatedDecisions = new Map<string, PatchDecision>();
  let executableCalls = roundCalls;
  if (patchGateEnabled(opts.body)) {
    const mineIds = new Set(partitionToolCalls(roundCalls, { clientNames: clientToolNames, toolRound }).mine.map((call) => call.id));
    // Flat {id, name, arguments} shape for the gate; roundCalls
    // stays OpenAI-shaped for executeOwnedToolCalls.
    const gateCalls = roundCalls.map((call) => ({ id: call.id, name: call.function?.name ?? "tool", arguments: call.function?.arguments ?? "" }));
    const { patch } = partitionPatchCalls(gateCalls.filter((call) => mineIds.has(call.id)));
    if (patch.length > 0) {
      state.runPhase = "awaiting_patch";
      const previews = await state.lifetime.wait(async () => (previewPatchCalls(patch, { caps: gateCaps, signal: master.signal })));
      for (const call of patch) {
        const proposal: PatchProposal | undefined = previews.get(call.id);
        if (!proposal) { gatedDecisions.set(call.id, "apply"); continue; }
        frames.push(opts.status({
          type: "patch_proposal",
          run_id: state.runId,
          round: toolRound + 1,
          trace_id: root.traceId,
          proposal,
          timeout_ms: patchDecisionMs(),
        }));
        const waited = await state.lifetime.wait(async () => (waitPatchDecision(state.runId, call.id, { signal: master.signal })));
        gatedDecisions.set(call.id, waited.decision);
        root.event("patch_decision", { call_id: call.id, name: call.name, path: proposal.path, decision: waited.decision, timed_out: waited.timedOut });
        frames.push(opts.status({
          type: "patch_decision",
          run_id: state.runId,
          round: toolRound + 1,
          trace_id: root.traceId,
          call_id: call.id,
          name: call.name,
          path: proposal.path,
          decision: waited.decision,
          timed_out: waited.timedOut,
        }));
      }
      state.runPhase = "running_tools";
      executableCalls = roundCalls.filter((call) => gatedDecisions.get(call.id) !== "reject");
    }
  }
  if (partitionToolCalls(executableCalls, { clientNames: clientToolNames, toolRound }).mine.length) {
    frames.push(opts.status({
      type: "tool_round",
      round: toolRound + 1,
      trace_id: root.traceId,
      stage: "running",
      tools: executableCalls.map((call) => ({ id: call.id, name: call.function?.name ?? "tool", arguments: call.function?.arguments ?? "", status: "running" })),
    }));
  }
  state.runPhase = "running_tools";
  // All calls rejected: nothing to execute, but the round still
  // belongs to the router — synthesize the outcome so the
  // rejections reach the model as tool results instead of the
  // client handoff below.
  const rawOutcome = executableCalls.length === 0
    ? { loop: true, messages: [], executed: [] }
    : await state.lifetime.wait(async () => (executeOwnedToolCalls(executableCalls, { span: roundSpan, signal: master.signal, admin: isAdminContext(opts.c), clientNames: clientToolNames, runId: state.runId, caps: gateCaps, declaredTools: opts.declaredTools })));
  const outcome = gatedDecisions.size > 0 ? mergeGatedOutcome(rawOutcome, roundCalls.map((call) => ({ id: call.id, name: call.function?.name ?? "tool", arguments: call.function?.arguments ?? "" })), gatedDecisions) : rawOutcome;
  if (outcome.loop) {
    for (const call of roundCalls) opts.seenCalls.add(call.id);
    roundSpan.end("ok", { executed: outcome.executed.length, failures: outcome.executed.filter((e) => !e.ok).length });
    opts.messages.push({ role: "assistant", content: opts.streamedText || null, tool_calls: roundCalls } as unknown as { role: string; content: unknown });
    for (const m of outcome.messages) opts.messages.push(m);
    toolRound += 1;
    if (opts.workspaceToolRequired && toolRound === 1) completionOptions.tool_choice = opts.baseToolChoice;
    if (toolRound >= setup.agentRoundsNow() && clientToolNames.length === 0) completionOptions.tool_choice = "none";
    if (outcome.readLoop) {
      readLoopStopped = true;
      completionOptions.tool_choice = "none";
      opts.messages.push({ role: "system", content: "[router] Repeated identical file reads made no progress. The file contents are already in tool messages. Stop reading and answer now using those results; state any remaining blocker honestly." });
      root.event("read_loop_stopped", { round: toolRound });
    }
    opts.tried.delete(cand.tupleId);
    frames.push(opts.status({
      type: "tool_round",
      round: toolRound,
      tuple: cand.tupleId,
      trace_id: root.traceId,
      tools: toolRoundDisplay(outcome, roundCalls),
    }));
    // Checkpoint after every tool round, unthrottled: executed
    // results are in messages[] verbatim and are never replayed.
    const saved = await opts.checkpointNow("running", { streamedText: "", force: true });
    if (saved.ok) frames.push(opts.checkpointFrame("checkpoint", saved.seq, ""));
    return { frames, looped: true, toolRound, pendingCalls, readLoopStopped, first };
  }
  roundSpan.end("ok", { executed: 0, reason: "tool calls belong to the client" });
  const handoff: Record<string, unknown> = { tool_calls: opts.late };
  if (first) handoff.role = "assistant";
  first = false;
  frames.push(opts.chunk(handoff, null));
  return { frames, looped: false, toolRound, pendingCalls, readLoopStopped, first };
}
