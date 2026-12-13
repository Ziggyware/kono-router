/** SSE (stream=true) chat generator: trace frame, quiet tool-round draining,
 *  anti-pause continuations, verification, graded learning and [DONE]. */
import { recordTupleFailure, recordTupleSuccess } from "../../engine/learning.ts";
import { detectStall, nextStallTurn } from "../../engine/stall.ts";
import { shouldExposeReasoning, unusableCompletionMessage } from "../../engine/dispatch/reasoning.ts";
import type { RewardSignal } from "../../learning.ts";
import type { Delta, Json, ToolCallDelta } from "../../types.ts";
import { errText, logErr, mergeToolCalls, strictErrors, toolNamespace } from "../../util.ts";
import { degradedSse, gradeToolCalls, learnToolVerdict, toolVerdictLessons } from "../chat-dispatch.ts";import type { Dispatched, ToolCallVerdict } from "../chat-dispatch.ts";
import { finalizeLearning } from "../chat-learning.ts";
import type { Context } from "hono";
import { routingHeartbeatMs } from "./idle.ts";
import {
  checkpointSseFrame,
  streamedToolCallsToPending,
  isLengthFinish,
  shouldContinueAsNewTurn,
  utf8ByteLength,
} from "./checkpoint.ts";
import { checkpointTurn } from "./checkpoint-resume.ts";
import type { PendingToolCall, RunStatus } from "./checkpoint.ts";
import { deriveRunState } from "./state.ts";
import { TurnUsageTracker } from "./usage.ts";
import { enrichedDispatchFailure, emptyCompletionTerminal, handleTailError, outerStreamErrorFrames } from "./idle.ts";
import { runStreamToolRound } from "./stream-tools.ts";
import { toolCallView } from "../../tool-plane/call-parser.ts";
import type { ChatSetup } from "./setup.ts";
import type { ChatRequestState } from "./state.ts";

export async function* streamChatSse(setup: ChatSetup, state: ChatRequestState, c: Context): AsyncGenerator<string> {
  const { artifactBudget, baseToolChoice, body, clientToolNames, completionId, completionOptions, created, declaredTools, degradedOpts, dispatch, endDegraded, learnCtx, master, messages, meta, planeActive, workspaceToolRequired, root, runGate, stallArtifact, stallMax, taskCtx, tried } = { ...setup, ...state };
const exposeReasoning = shouldExposeReasoning(planeActive, stallArtifact);
let ok = false;
let toolRound = state.resumedToolRound ?? 0;
let readLoopStopped = false;
let stallRounds = 0;
let stallForcedTools = false;
let lengthTurns = 0;
let lastStreamedText = ""; // outer-catch checkpoint text
/** Packet C per-run counters. */
let midstreamFailovers = 0;
let emptyCompletions = 0;
let streamToolVerdict: ToolCallVerdict | null = null;
/** Tool call ids already executed this run (call-guard seen map, serialized into the checkpoint). */
const seenCalls = new Set<string>();
/** Deferred (>32/round) calls: recorded as pending, never executed. */
let pendingCalls: PendingToolCall[] = [];
/** F10: tool calls streamed this generation but not yet executed/handed
 *  off. Checkpointed as pending (re-decide on resume, never re-execute)
 *  so a cutoff mid-tool-call does not lose them; cleared once the round
 *  executes/loops or the calls are handed to the client. */
let inFlightCalls: PendingToolCall[] = [];
// The one checkpoint save path for this loop (checkpoint.ts owns the
// shape, the 5s streaming throttle and the claim fencing).
const checkpointNow = async (
  status: RunStatus,
  snap: { streamedText: string; finishReason?: string; force?: boolean },
): Promise<{ ok: boolean; seq: number; reason?: string }> => {
  const { result, savedAtMs } = await checkpointTurn({
    runId: state.runId,
    owner: state.owner,
    claim: state.runClaim,
    model: state.reqModel,
    messages,
    toolRound,
    streamedText: snap.streamedText,
    tried,
    seenCalls,
    // F10: deferred + streamed-but-unexecuted calls, deduped by id
    // (in-flight wins: it carries the freshest streamed arguments).
    pendingToolCalls: [...new Map([...pendingCalls, ...inFlightCalls].map((p) => [p.id, p])).values()],
    stallRounds,
    gateRounds: setup.gateRoundsNow(),
    lengthTurns,
    budgetRemainingMs: Math.max(0, Math.round(state.lifetime.remainingMs)),
    lastEventSeq: state.checkpointSeq,
    status,
    finishReason: snap.finishReason,
    force: snap.force,
    lastSavedAtMs: state.lastCheckpointSavedAt,
    namespace: toolNamespace(c),
  });
  state.lastCheckpointSavedAt = savedAtMs;
  if (result.ok) state.checkpointSeq = result.seq;
  // F7: propagate the save-failure reason (handleTailError surfaces it).
  return { ok: result.ok, seq: result.seq, reason: result.reason };
};
const checkpointFrame = (type: "checkpoint" | "resume", seq: number, streamedText: string, status?: RunStatus) =>
  checkpointSseFrame({
    type,
    runId: state.runId,
    seq,
    completionId,
    created,
    model: state.reqModel,
    streamedTextByteOffset: utf8ByteLength(streamedText),
    status,
    pendingToolCalls: pendingCalls.length ? pendingCalls : undefined,
  });
/** Per-turn token accounting (routes/chat/usage.ts): each generation bills
 *  its prompt once; completion chars accumulate across rounds; provider
 *  usage, when an upstream sends it, replaces the estimate. */
const usageTracker = new TurnUsageTracker();
// Empty-choice bookkeeping frames are not assistant output.
const status = (payload: Json) =>
  `data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", created,
    model: state.reqModel, provider: "kono-router", kono: { ...payload, run_state: deriveRunState({
      phase: state.runPhase,
      routing: state.routing,
      readIdleRemainingMs: state.readStatus?.().remaining_ms ?? null,
      silenceBudgetMs: state.lifetime.silenceBudgetMs,
      usableOutput: state.lifetime.usableOutputProduced,
      now: performance.now(),
    }) }, choices: [] })}\n\n`;
try {
        yield `: trace ${root.traceId}\n\n`;
        for (;;) {
          state.readStatus = undefined;
          state.runPhase = "routing";
          // Each generation bills its prompt once: sum the prompt chars
          // per generation for the per-turn token estimate.
          usageTracker.addPrompt(messages);
          yield status({ type: "activity", stage: "routing", round: toolRound, trace_id: root.traceId });
          const settled = dispatch().then((v) => ({ v }), (e: unknown) => ({ e }));
          let r: { v: Dispatched } | { e: unknown } | undefined;
          while (true) {
            let hb: ReturnType<typeof setTimeout> | undefined;
            try {
              r = await state.lifetime.wait(() => Promise.race([settled, new Promise<undefined>((res) => hb = setTimeout(() => res(undefined), routingHeartbeatMs()))]));
            } finally { clearTimeout(hb); }
            if (r) break;
            yield `: routing attempts=${tried.size} round=${toolRound}\n\n`;
          }
          if ("e" in r) {
            // Enrich first so routing facts travel in the degraded 200 SSE.
            const { error, frame } = enrichedDispatchFailure(r.e, {
              // F8: winner is a tuple id; provider is its own field.
              provider: state.routing?.winnerProvider,
              tuple: state.routing?.winner,
              tier: state.routing?.tier,
              attempts: tried.size,
            });
            endDegraded(error);
            ok = true;
            yield strictErrors() ? `${frame}data: [DONE]\n\n` : degradedSse(degradedOpts(error));
            return;
          }
          const { cand, up } = r.v;
          midstreamFailovers = 0;
          state.readStatus = up.readStatus;
          state.runPhase = "waiting_upstream";
          if (stallForcedTools) {
            completionOptions.tool_choice = baseToolChoice;
            stallForcedTools = false;
          }
          root.event("first_token", { tuple: cand.tupleId, ttft_ms: up.ttftMs, round: toolRound });
          const chunk = (delta: Record<string, unknown>, finish: string | null, extra: Json = {}) =>
            `data: ${JSON.stringify({
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: cand.modelId,
              provider: cand.providerId,
              ...extra,
              choices: [{ index: 0, delta, finish_reason: finish }],
            })}\n\n`;
          if (up.head.some((d) => d.toolCalls)) yield status({ type: "activity", stage: "collecting_tool_call", round: toolRound + 1, trace_id: root.traceId });
          let first = true;
          const toolCalls = new Set<number>();
          const streamedCalls = new Map<number, ToolCallDelta>();
          let contentChars = 0;
          let streamedText = "";
          let reasoning = "";
          let finish: string | undefined;
          // Calls that surface after the head committed are held, not streamed: the plane may still own them.
          const holdCalls = setup.agentRoundsNow() > 0 && toolRound < setup.agentRoundsNow();
          const wire = (d: Delta): string | null => {
            const out: Record<string, unknown> = {};
            if (d.reasoning && exposeReasoning) out.reasoning_content = d.reasoning;
            if (d.content) out.content = d.content;
            // First usable output disarms the hard bound (reasoning alone is not usable).
            if (d.content?.trim() || d.toolCalls) state.lifetime.markUsableOutput();
            if (state.lifetime.usableOutputProduced && state.runPhase !== "streaming") state.runPhase = "streaming";
            // Token accounting: provider usage, when the upstream sends it,
            // replaces the char estimate for that side (routes/chat/usage.ts).
            usageTracker.addDelta(d);
            if (d.toolCalls) {
              if (readLoopStopped) throw new Error("Repeated file-read loop stopped; model requested more tools despite the final-answer instruction.");
              if (!holdCalls) out.tool_calls = d.toolCalls;
              mergeToolCalls(streamedCalls, d.toolCalls);
              for (const t of d.toolCalls) toolCalls.add(t.index);
              inFlightCalls = streamedToolCallsToPending(streamedCalls.values(), toolRound);
            }
            contentChars += d.content?.trim() ? d.content.length : 0;
            streamedText += d.content ?? "";
            lastStreamedText = streamedText;
            reasoning += d.reasoning ?? "";
            finish = d.finish ?? finish;
            if (Object.keys(out).length === 0) return null;
            if (first) out.role = "assistant";
            first = false;
            return chunk(out, null);
          };
          try {
            // Attempt spans end at the first usable token, not at stream completion.
            // Include downstream backpressure in this wall-clock interval; it is not
            // a measurement of provider compute time alone.
            const generation = root.child("generation", { tuple: cand.tupleId, round: toolRound, mode: "stream" });
            try {
              for (const d of up.head) {
                const f = wire(d);
                if (f) yield f;
              }
              for await (const d of up.tail) {
                const f = wire(d);
                if (f) yield f;
              }
              generation.end("ok", { finish });
            } catch (e) {
              generation.end("error", { error: errText(e).slice(0, 200) });
              throw e;
            } finally {
              state.readStatus = undefined;
              generation.end("unset", { outcome: "interrupted" });
            }
            if (holdCalls && streamedCalls.size > 0) {
              const late = [...streamedCalls.values()].sort((a, b) => a.index - b.index)
                .map((t) => {
                  const view = toolCallView(t, "");
                  return { id: t.id ?? `call_${t.index}`, type: "function", function: { name: view.name, arguments: view.arguments } };
                });
              if (declaredTools.length > 0) {
                const verdict = gradeToolCalls(late, declaredTools, completionOptions.tool_choice);
                streamToolVerdict = verdict;
                if (!verdict.neutral) {
                  learnToolVerdict(cand.tupleId, verdict).catch(logErr);
                  toolVerdictLessons(verdict, taskCtx.taskClass);
                }
              }
              // Tool-round execution lives in stream-tools.ts (this file sat
              // 91 B under the 24 KB ceiling at base): it caps the batch, runs
              // the patch hold gate, executes the router-owned calls and either
              // loops the turn or hands the calls to the client.
              // Frames stream out as produced: a held patch/question card
              // must reach the UI while the round waits for the human.
              const roundGen = runStreamToolRound({
                late, toolRound, streamedText, reasoning, first, readLoopStopped,
                state, setup, root, master, c, body, clientToolNames, declaredTools,
                messages, seenCalls, pendingCalls, tried,
                completionOptions, workspaceToolRequired, baseToolChoice, cand,
                status, chunk, checkpointNow, checkpointFrame,
              });
              let roundStep = await roundGen.next();
              while (!roundStep.done) { yield roundStep.value; roundStep = await roundGen.next(); }
              const roundOut = roundStep.value;
              pendingCalls = roundOut.pendingCalls;
              // Round executed (loop) or calls handed to client: no
              // longer streamed-but-unexecuted. Deferred stay pending.
              inFlightCalls = [];
              emptyCompletions = 0; // F4: a tool round is usable output.
              toolRound = roundOut.toolRound;
              readLoopStopped = roundOut.readLoopStopped;
              first = roundOut.first;
              if (roundOut.looped) continue;            }
            const unusable = unusableCompletionMessage(streamedText, [...streamedCalls.values()], reasoning);
            if (unusable && !master.signal.aborted) {
              recordTupleFailure(cand.tupleId, unusable).catch(logErr);
              root.event("empty_completion_rejected", { tuple: cand.tupleId, reasoning_chars: reasoning.length });
              emptyCompletions += 1;
              const terminal = emptyCompletionTerminal(emptyCompletions, unusable,
                { provider: cand.providerId, tuple: cand.tupleId, tier: state.routing?.tier, attempts: tried.size },
                () => root.end("error", { tuple: cand.tupleId, error: "empty_completion_exhausted", content_chars: contentChars }));
              if (terminal) { yield terminal; ok = true; return; }
              continue;
            }
            // F4: consecutive, not cumulative — usable output resets.
            emptyCompletions = 0;
            // Generation finished without a tool round: any streamed
            // calls are handed to the client in the final chunk.
            inFlightCalls = [];
            if (!toolCalls.size && !master.signal.aborted) {
              // ---- Anti-pause -------------------------------------------------
              // The answer is still streaming, so the continuation is appended
              // to the same response: a blank line, a status frame, then the
              // model's actual work. The client never sees a half-turn.
              const stall = detectStall(streamedText, {
                finish,
                hasTools: planeActive,
                wantsArtifact: stallArtifact,
              });
              const turn = nextStallTurn(stall, { continuations: stallRounds }, {
                hasTools: planeActive,
                wantsArtifact: stallArtifact,
                maxContinuations: stallMax,
                // Forcing a call is pointless with no rounds left to execute it.
                allowToolForce: planeActive && !readLoopStopped && toolRound < setup.agentRoundsNow(),
              });
              if (turn) {
                stallRounds += 1;
                root.event("stall_continue", {
                  round: turn.round,
                  kind: stall.kind,
                  confidence: stall.confidence,
                  chars: streamedText.length,
                  last_line: stall.lastLine.slice(0, 200),
                  tool_choice: turn.toolChoice ?? "auto",
                });
                messages.push({ role: "assistant", content: streamedText || "(continuing)" });
                messages.push({ role: "user", content: turn.nudge });
                if (turn.toolChoice) {
                  completionOptions.tool_choice = turn.toolChoice;
                  stallForcedTools = true;
                }
                tried.delete(cand.tupleId);
                yield chunk({ content: "\n\n" }, null);
                yield status({
                  type: "continuation",
                  round: turn.round,
                  kind: stall.kind,
                  confidence: stall.confidence,
                  last_line: stall.lastLine.slice(0, 200),
                  trace_id: root.traceId,
                });
                continue;
              }
              yield status({ type: "activity", stage: "checking", round: toolRound, trace_id: root.traceId });
              state.runPhase = "verifying";
              const gate = await state.lifetime.wait(async () => (runGate(toolRound, 8_000)));
              if (gate) {
                messages.push({ role: "assistant", content: streamedText || "(continuing)" });
                messages.push({ role: "user", content: gate.message! });
                tried.delete(cand.tupleId);
                yield chunk({ content: "\n\n" }, null);
                yield status({ type: "build_gate", gate_round: setup.gateRoundsNow(), trace_id: root.traceId, ...gate.summary, message: gate.message!.slice(0, 2000) });
                continue;
              }
            }
            // Chunked turns: a turn ending on the per-turn output budget
            // (finish "length") checkpoints and continues as a NEW turn
            // under the same run id — it never extends the same response.
            if (!toolCalls.size && isLengthFinish(finish) && shouldContinueAsNewTurn(finish, lengthTurns)) {
              lengthTurns += 1;
              const saved = await checkpointNow("running", { streamedText, finishReason: "length", force: true });
              if (saved.ok) yield checkpointFrame("checkpoint", saved.seq, streamedText);
              messages.push({ role: "assistant", content: streamedText || "(continuing)" });
              messages.push({ role: "user", content: "Continue from exactly where you stopped; do not repeat what you already wrote." });
              tried.delete(cand.tupleId);
              yield status({
                type: "continuation",
                round: toolRound,
                kind: "length",
                confidence: 1,
                last_line: streamedText.slice(-200),
                trace_id: root.traceId,
              });
              continue;
            }
            // Streaming checkpoint (throttled to one per 5s) so a
            // disconnect mid-turn still resumes at the exact byte offset.
            const streamed = await checkpointNow("running", { streamedText });
            if (streamed.ok) yield checkpointFrame("checkpoint", streamed.seq, streamedText);
            const finalStall = detectStall(streamedText, {
              finish,
              hasTools: planeActive,
              wantsArtifact: stallArtifact,
            });
            if (finalStall.stalled) {
              root.event("stall_accepted", {
                kind: finalStall.kind,
                confidence: finalStall.confidence,
                rounds: stallRounds,
              });
            }
            ok = true;
            const fin = finish ?? (toolCalls.size ? "tool_calls" : "stop");
            const completed = await checkpointNow("completed", { streamedText, finishReason: fin, force: true });
            if (completed.ok) state.checkpointSeq = completed.seq;
            state.runPhase = "done";
            root.io("response", { model: cand.modelId, provider: cand.providerId, finish: fin, content: streamedText, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(streamedCalls.size ? { tool_calls: [...streamedCalls.values()] } : {}) });
            yield chunk({}, fin, {
              kono: {
                ...meta(cand),
                run_id: state.runId,
                run_state: "done",
                // Per-turn token estimate from real measured characters
                // (provider usage when an upstream sent it); cost is
                // unknown — no price source exists in-repo.
                usage: usageTracker.final(),
                ...(toolRound > 0 ? { tool_rounds: toolRound } : {}),
                ...(stallRounds > 0 ? { continuations: stallRounds } : {}),
                ...(lengthTurns > 0 ? { length_turns: lengthTurns } : {}),
                ...(finalStall.stalled ? { stalled: finalStall.kind } : {}),
                ...(artifactBudget !== undefined ? { output_budget: artifactBudget } : {}),
              },
            });
            const totalMs = Math.max(up.ttftMs + 1, Math.round(performance.now() - up.t0));
            recordTupleSuccess(cand.tupleId, up.ttftMs, totalMs, Math.max(1, Math.ceil((contentChars + reasoning.length) / 4))).catch(logErr);
            if (declaredTools.length > 0 && streamedCalls.size > 0) {
              // Streaming traffic teaches the mesh too: grade the reassembled
              // calls exactly as the buffered path does.
              const calls = [...streamedCalls.values()].sort((a, b) => a.index - b.index);
              const verdict = gradeToolCalls(calls, declaredTools, completionOptions.tool_choice);
              streamToolVerdict = verdict;
              if (!verdict.neutral) {
                learnToolVerdict(cand.tupleId, verdict).catch(logErr);
                toolVerdictLessons(verdict, taskCtx.taskClass);
                root.event("tool_verdict", {
                  tuple: cand.tupleId,
                  valid: verdict.valid,
                  repaired: verdict.repaired,
                  calls: verdict.calls,
                  problems: verdict.problems.slice(0, 2).join(" | ").slice(0, 200),
                });
              }
            }
            {
              const signals: RewardSignal[] = [{
                kind: "completion",
                value: contentChars > 0 || toolCalls.size > 0 ? 1 : 0.4,
                source: "router",
                weight: 1,
              }];
              if (streamToolVerdict && !streamToolVerdict.neutral) {
                signals.push({ kind: "verifier_tool", value: streamToolVerdict.valid ? 1 : 0, source: "verifier:tool_schema", weight: 1.2 });
              }
              finalizeLearning({
                ctx: learnCtx, cand, ranked: setup.ranked, signals,
                tokens: Math.max(1, Math.ceil((contentChars + reasoning.length) / 4)),
                extraTokens: 0, now: Date.now(),
              }).catch(logErr);
            }
            root.end("ok", {
              tuple: cand.tupleId,
              provider: cand.providerId,
              ttft_ms: up.ttftMs,
              total_ms: totalMs,
              attempts: tried.size,
              finish: fin,
              tool_calls: toolCalls.size,
              tool_rounds: toolRound,
              content_chars: contentChars,
              reasoning_chars: reasoning.length,
            });
          } catch (e) {
            // Tail-error handling lives in idle.ts (handleTailError).
            const handled = await handleTailError(e,
              { streamedText, reasoning, streamedToolCalls: streamedCalls.size, toolRound, seenCalls: seenCalls.size },
              midstreamFailovers, master.signal.aborted, cand, state.routing?.tier, tried.size,
              { span: root, tuple: cand.tupleId, contentChars, save: checkpointNow, frame: checkpointFrame, checkpointSeq: state.checkpointSeq, streamedText });
            if (handled === null) { midstreamFailovers += 1; continue; }
            yield handled.frames;
            if (handled.done) { ok = true; return; }
        }
          break;
        }
          // Terminal error frames also complete the transport. Do not abort
          // while the interleaver is consuming this generator's final next().
          ok = true;
          yield "data: [DONE]\n\n";
      } catch (e) {
        // Outer safety net (idle.ts): checkpoint + resume/error frames.
        if (!master.signal.aborted) {
          root.end("error", { error: errText(e).slice(0, 300), tool_rounds: toolRound });
          yield await outerStreamErrorFrames(e, { span: root, tuple: "", contentChars: lastStreamedText.length, save: checkpointNow, frame: checkpointFrame, checkpointSeq: state.checkpointSeq, streamedText: lastStreamedText, runId: state.runId });
        }
        ok = true;
        yield "data: [DONE]\n\n";
      } finally {
        if (!ok) {
          master.abort(new Error("STREAM_CLOSED"));
          root.end("error", { error: "stream closed before completion" });
        }
      }
}
