/** SSE (stream=true) chat generator: trace frame, quiet tool-round draining,
 *  anti-pause continuations, verification, graded learning and [DONE]. */
import { recordTupleFailure, recordTupleSuccess } from "../../engine/learning.ts";
import { classifyFailure } from "../../engine/dispatch/failure.ts";
import { detectStall, nextStallTurn } from "../../engine/stall.ts";
import { shouldExposeReasoning, unusableCompletionMessage } from "../../engine/dispatch/reasoning.ts";
import { compressHistoryInPlace } from "../../engine/history-compress.ts";
import type { RewardSignal } from "../../learning.ts";
import type { Delta, Json, ToolCallDelta } from "../../types.ts";
import { errText, logErr, mergeToolCalls, strictErrors, toolNamespace } from "../../util.ts";
import { degradedSse, gradeToolCalls, learnToolVerdict, toolVerdictLessons } from "../chat-dispatch.ts";import type { Dispatched, ToolCallVerdict } from "../chat-dispatch.ts";
import { localFallbackSse } from "./local-fallback.ts";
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
import { registerActiveRun } from "./resume-guard.ts";
import type { PendingToolCall, RunStatus } from "./checkpoint.ts";
import { deriveRunState } from "./state.ts";
import { TurnUsageTracker } from "./usage.ts";
import { enrichedDispatchFailure, emptyCompletionTerminal, handleTailError, outerStreamErrorFrames } from "./idle.ts";
import { runStreamToolRound } from "./stream-tools.ts";
import { toolCallView } from "../../tool-plane/call-parser.ts";
import { drainStreamAttempts, startStreamAttempt } from "./stream-attempt.ts";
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
/** Tool call ids already executed this run (checkpointed). */
const seenCalls = new Set<string>();
/** Deferred (>32/round) calls: recorded as pending, never executed. */
let pendingCalls: PendingToolCall[] = [];
/** F10: in-flight tool calls, checkpointed as pending (never re-execute). */
let inFlightCalls: PendingToolCall[] = [];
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
  return { ok: result.ok, seq: result.seq, reason: result.reason };
};
// Deploy drain: SIGTERM checkpoints this run (resume-guard.ts).
const unregisterDrain = registerActiveRun(state.runId, () =>
  checkpointNow("checkpointed", { streamedText: lastStreamedText, finishReason: "deploy_drain", force: true }));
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
/** Per-turn token accounting (routes/chat/usage.ts). */
const usageTracker = new TurnUsageTracker();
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
const drainAttempts = () => drainStreamAttempts(state, status);
try {
        yield `: trace ${root.traceId}\n\n`;
        for (;;) {
          // Context budget: a long tool run re-sends the transcript every
          // round — compact in place before it is billed and dispatched.
          const compacted = compressHistoryInPlace(messages);
          if (compacted.changed) root.event("history_compact", { round: toolRound, ...compacted });
          state.readStatus = undefined;
          state.runPhase = "routing";
          state.streamRound = toolRound;
          usageTracker.addPrompt(messages);
          yield status({ type: "activity", stage: "routing", round: toolRound, trace_id: root.traceId });
          const settled = dispatch().then((v) => ({ v }), (e: unknown) => ({ e }));
          let r: { v: Dispatched } | { e: unknown } | undefined;
          let lastAttemptsComment = -1;
          while (true) {
            let hb: ReturnType<typeof setTimeout> | undefined;
            try {
              r = await state.lifetime.wait(() => Promise.race([settled, new Promise<undefined>((res) => hb = setTimeout(() => res(undefined), routingHeartbeatMs()))]));
            } finally { clearTimeout(hb); }
            yield* drainAttempts();
            if (r) break;
            // Only re-announce when the count actually moved; a stalled hunt
            // keeps its last known count instead of spamming identical comments.
            if (tried.size !== lastAttemptsComment) {
              lastAttemptsComment = tried.size;
              yield `: routing attempts=${tried.size} round=${toolRound}\n\n`;
            }
          }
          yield* drainAttempts();
          if ("e" in r) {
            const { error, frame } = enrichedDispatchFailure(r.e, {
              provider: state.routing?.winnerProvider,
              tuple: state.routing?.winner,
                            attempts: tried.size,
            });
            endDegraded(error);
            ok = true;
            yield strictErrors() || state.lifetime.signal.aborted ? `${frame}data: [DONE]\n\n` : await localFallbackSse(degradedOpts(error), messages);
            return;
          }
          const { cand, up, shape } = r.v;
          midstreamFailovers = 0;
          state.readStatus = up.readStatus;
          state.runPhase = "waiting_upstream";
          if (stallForcedTools) {
            completionOptions.tool_choice = baseToolChoice;
            stallForcedTools = false;
          }
          root.event("first_token", { tuple: cand.tupleId, ttft_ms: up.ttftMs, round: toolRound });
          const attempt = startStreamAttempt(state, cand, toolRound);
          yield status(attempt.payload("streaming"));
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
          const holdCalls = setup.agentRoundsNow() > 0 && toolRound < setup.agentRoundsNow();
          const wire = (d: Delta): string | null => {
            attempt.observe(d.content); attempt.observe(d.reasoning);
            for (const t of d.toolCalls ?? []) { attempt.observe(t.function?.name); attempt.observe(t.function?.arguments); }
            const out: Record<string, unknown> = {};
            if (d.reasoning && exposeReasoning) out.reasoning_content = d.reasoning;
            if (d.content) out.content = d.content;
            if (d.content?.trim() || d.toolCalls) state.lifetime.markUsableOutput();
            if (state.lifetime.usableOutputProduced && state.runPhase !== "streaming") state.runPhase = "streaming";
            // Token accounting: provider usage replaces the char estimate.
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
            // Attempt spans end at first usable token (incl. backpressure).
            const generation = root.child("generation", { tuple: cand.tupleId, round: toolRound, mode: "stream" });
            try {
              for (const d of up.head) {
                const f = wire(d);
                if (f) yield f;
                if (attempt.shouldEmit()) yield status(attempt.payload("streaming"));
              }
              for await (const d of up.tail) {
                const f = wire(d);
                if (f) yield f;
                if (attempt.shouldEmit()) yield status(attempt.payload("streaming"));
              }
              yield status(attempt.payload("complete"));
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
            // Tool-round execution in stream-tools.ts (frames stream live).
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
                { provider: cand.providerId, tuple: cand.tupleId, attempts: tried.size },
                () => root.end("error", { tuple: cand.tupleId, error: "empty_completion_exhausted", content_chars: contentChars }));
              if (terminal) {
                if (state.checkpointSeq > 0) {
                  await checkpointNow("failed", { streamedText, finishReason: "error", force: true }).catch(() => null);
                }
                yield terminal; ok = true; return;
              }
              continue;
            }
            emptyCompletions = 0;
            inFlightCalls = [];
            if (!toolCalls.size && !master.signal.aborted) {
              // ---- Anti-pause: continuation appends to the same response. ----
              const stall = detectStall(streamedText, {
                finish,
                hasTools: planeActive,
                wantsArtifact: stallArtifact,
              });
              const turn = nextStallTurn(stall, { continuations: stallRounds }, {
                hasTools: planeActive,
                wantsArtifact: stallArtifact,
                maxContinuations: stallMax,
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
            // Chunked turns: "length" checkpoints, continues as a NEW turn.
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
            // Streaming checkpoint (5s throttle) for mid-turn disconnects.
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
            yield status(attempt.payload("winner"));
            yield chunk({}, fin, {
              kono: {
                ...meta(cand),
                run_id: state.runId,
                run_state: "done",
                usage: usageTracker.final(),
                ...(toolRound > 0 ? { tool_rounds: toolRound } : {}),
                ...(stallRounds > 0 ? { continuations: stallRounds } : {}),
                ...(lengthTurns > 0 ? { length_turns: lengthTurns } : {}),
                ...(finalStall.stalled ? { stalled: finalStall.kind } : {}),
                ...(artifactBudget !== undefined ? { output_budget: artifactBudget } : {}),
              },
            });
            const totalMs = Math.max(up.ttftMs + 1, Math.round(performance.now() - up.t0));
            recordTupleSuccess(cand.tupleId, up.ttftMs, totalMs, Math.max(1, Math.ceil((contentChars + reasoning.length) / 4)), { shape: shape?.shape }).catch(logErr);
            if (declaredTools.length > 0 && streamedCalls.size > 0) {
              // Streaming traffic teaches the mesh (grade like buffered).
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
            const handled = await handleTailError(e,
              { streamedText, reasoning, streamedToolCalls: streamedCalls.size, toolRound, seenCalls: seenCalls.size },
              midstreamFailovers, master.signal.aborted, cand, tried.size,
              { span: root, tuple: cand.tupleId, contentChars, save: checkpointNow, frame: checkpointFrame, checkpointSeq: state.checkpointSeq, streamedText });
            if (handled === null) {
              midstreamFailovers += 1;
              // Honest failover progress: name the failed provider.
              yield status(attempt.payload("failed", classifyFailure(e).kind));
              yield status({
                type: "failover",
                provider: cand.providerId,
                model: cand.modelId,
                kind: classifyFailure(e).kind,
                message: `provider ${cand.providerId} failed (${classifyFailure(e).kind}), trying next provider`,
                failovers: midstreamFailovers,
                attempts: tried.size,
                trace_id: root.traceId,
              });
              continue;
            }
            yield handled.frames;
            if (handled.done) { ok = true; return; }
        }
          break;
        }
          ok = true;
          yield "data: [DONE]\n\n";
      } catch (e) {
        if (!master.signal.aborted) {
          root.end("error", { error: errText(e).slice(0, 300), tool_rounds: toolRound });
          yield await outerStreamErrorFrames(e, { span: root, tuple: "", contentChars: lastStreamedText.length, save: checkpointNow, frame: checkpointFrame, checkpointSeq: state.checkpointSeq, streamedText: lastStreamedText, runId: state.runId });
        }
        ok = true;
        yield "data: [DONE]\n\n";
      } finally {
        unregisterDrain();
        if (!ok) {
          master.abort(new Error("STREAM_CLOSED"));
          root.end("error", { error: "stream closed before completion" });
        }
      }
}
