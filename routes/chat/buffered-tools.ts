// Buffered tool-round execution, extracted from routes/chat/buffered.ts
// (which sat 159 B under the 24 KB cohesive ceiling at base): cap the batch,
// synthesize missing call ids, execute the router-owned calls, and either
// loop the turn (tool results back to the model) or leave the calls for the
// client. The buffered path never runs the patch hold gate — proposals need
// live SSE, so this path executes directly (documented in patch-gate.ts).
//
// The block `continue`s the outer loop, so it returns the mutated loop state
// instead; the caller `continue`s on looped.
import { isAdminContext, toolCaps } from "../../engine/dispatch.ts";
import type { CompletionResult, Json, ScoredCandidate } from "../../types.ts";
import type { Span } from "../../trace.ts";
import type { Context } from "hono";
import { executeOwnedToolCalls } from "../chat-dispatch.ts";
import { MAX_TOOL_CALLS_PER_ROUND, capToolBatch, synthesizeCallId } from "./checkpoint.ts";
import type { PendingToolCall, RunStatus } from "./checkpoint.ts";
import { toolRoundDisplay } from "./tool-display.ts";
import { toolCallView } from "../../tool-plane/call-parser.ts";
import type { ChatSetup } from "./setup.ts";
import type { ChatRequestState } from "./state.ts";

/** One row of the buffered path's per-round tool log (tools_executed). */
export interface BufferedToolLogEntry {
  round: number;
  tool: string;
  arguments?: string;
  ok: boolean;
  ms: number;
  repaired: boolean;
  code?: string;
  error?: string;
  id?: string;
  result?: string;
  result_truncated?: boolean;
  assistant_content?: string;
  assistant_truncated?: boolean;
  thinking?: string;
  thinking_truncated?: boolean;
  name?: string;
}

export interface BufferedToolRoundResult {
  /** True when the round looped: messages carry the tool results and the caller must `continue` its outer loop. */
  looped: boolean;
  toolRound: number;
  pendingCalls: PendingToolCall[];
  readLoopStopped: boolean;
  a2aTaskDone: boolean;
}

export async function runBufferedToolRound(opts: {
  res: CompletionResult & { finish?: string };
  toolRound: number;
  readLoopStopped: boolean;
  cand: ScoredCandidate;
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
  toolLog: BufferedToolLogEntry[];
  tried: Set<string>;
  a2aTaskDone: boolean;
  completionOptions: ChatSetup["completionOptions"];
  workspaceToolRequired: boolean;
  baseToolChoice: unknown;
  checkpointNow: (status: RunStatus, snap: { streamedText: string; finishReason?: string; force?: boolean }) => Promise<{ ok: boolean; seq: number; reason?: string }>;
}): Promise<BufferedToolRoundResult> {
  const { cand, clientToolNames, completionOptions, master, res, root, state, setup } = opts;
  let { a2aTaskDone, pendingCalls, toolRound } = opts;
  let readLoopStopped = opts.readLoopStopped;
  const roundSpan = root.child("tool_round", { round: toolRound + 1, calls: res.toolCalls!.length, tuple: cand.tupleId });
  // Tool-call batches stay <=32/round. The remainder is recorded
  // as pending in the checkpoint so the model re-decides it on
  // the next round (fresh call ids), never silently lost.
  // Upstream may omit call ids (ToolCallDelta.id is optional):
  // synthesize deterministic ones here so the ids in messages[],
  // the tool results and the checkpoint all agree on resume.
  const { batch: batchRaw, deferred: deferredRaw } = capToolBatch(res.toolCalls!);
  const roundCalls = batchRaw.map((call, i) => ({ ...call, id: call.id ?? synthesizeCallId(toolRound + 1, i) }));
  const deferred = deferredRaw.map((call, i) => ({
    ...call,
    id: call.id ?? synthesizeCallId(toolRound + 1, MAX_TOOL_CALLS_PER_ROUND + i),
  }));
  pendingCalls = deferred.map((call) => ({
    ...toolCallView(call), id: call.id, round: toolRound + 1, state: "pending" as const,
    note: "deferred: batch exceeded 32 calls per round",
  }));
  const outcome = await state.lifetime.wait(async () => (executeOwnedToolCalls(roundCalls, { span: roundSpan, signal: master.signal, admin: isAdminContext(opts.c), clientNames: clientToolNames, runId: state.runId, caps: toolCaps(opts.c, state.reqModel, (opts.body as Record<string, unknown>).kono_runner === true), declaredTools: opts.declaredTools, researchQuality: (opts.body as Record<string, unknown>).kono_research_quality === "deep" ? "deep" : "standard" })));
  if (outcome.loop) {
    for (const call of roundCalls) opts.seenCalls.add(call.id);
    opts.toolLog.push(...toolRoundDisplay(outcome, res.toolCalls ?? [], res.content, res.reasoningContent ?? "").map((entry) => ({ ...entry, round: toolRound + 1 })));
    roundSpan.end("ok", {
      executed: outcome.executed.length,
      failures: outcome.executed.filter((e) => !e.ok).length,
      tools: outcome.executed.map((e) => e.name).join(",").slice(0, 200),
    });
    if (outcome.messages.some((m) => m.name === "task" && /"status"\s*:\s*"done"/.test(String(m.content)))) a2aTaskDone = true;
    // The conversation continues: assistant call, then one tool
    // message per call, in order, exactly as the protocol requires.
    opts.messages.push({
      role: "assistant",
      content: res.content ? res.content : null,
      tool_calls: roundCalls,
    } as unknown as { role: string; content: unknown });
    for (const m of outcome.messages) opts.messages.push(m);
    toolRound += 1;
    if (opts.workspaceToolRequired && toolRound === 1) completionOptions.tool_choice = opts.baseToolChoice;
    // Budget spent and every tool is the router's: the last turn answers instead of handing calls to the user.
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
    // Keep the winner available for its own continuation; tuples that
    // already failed this request stay excluded.
    opts.tried.delete(cand.tupleId);
    root.event("tool_round_done", { round: toolRound, messages: opts.messages.length });
    // Checkpoint after every tool round, unthrottled: executed
    // results are in messages[] verbatim and are never replayed.
    await opts.checkpointNow("running", { streamedText: "", force: true });
    return { looped: true, toolRound, pendingCalls, readLoopStopped, a2aTaskDone };
  }
  roundSpan.end("ok", { executed: 0, reason: "tool calls belong to the client" });
  return { looped: false, toolRound, pendingCalls, readLoopStopped, a2aTaskDone };
}
