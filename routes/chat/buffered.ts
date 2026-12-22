/** Buffered (stream=false) chat execution: dispatch, build gate, tool rounds,
 *  anti-pause continuations, verification, graded learning and idle-bounded response. */
import { collectUpstream, sanitizeUpstreamError } from "../../engine/dispatch.ts";
import { recordTupleFailure, recordTupleSuccess, writeLesson } from "../../engine/learning.ts";
import { detectStall, nextStallTurn } from "../../engine/stall.ts";
import { shouldExposeReasoning } from "../../engine/dispatch/reasoning.ts";
import { compressHistoryInPlace } from "../../engine/history-compress.ts";
import { failureSignature } from "../../learning.ts";
import type { RewardSignal } from "../../learning.ts";
import type { CompletionResult, ScoredCandidate } from "../../types.ts";
import { errText, logErr, strictErrors, toolNamespace } from "../../util.ts";
import { degradedCompletion, gradeToolCalls, learnToolVerdict, toolVerdictLessons } from "../chat-dispatch.ts";import type { ToolCallVerdict } from "../chat-dispatch.ts";
import { localFallbackCompletion } from "./local-fallback.ts";
import { finalizeLearning, verifyJsonAnswer, verifyMathAnswer } from "../chat-learning.ts";
import type { Context } from "hono";
import { idleBuffered, enrichChatError } from "./idle.ts";
import { isUpstreamSilenceTimeout } from "../../engine/deadline.ts";
import { isLengthFinish, shouldContinueAsNewTurn } from "./checkpoint.ts";
import { checkpointTurn } from "./checkpoint-resume.ts";
import { registerActiveRun } from "./resume-guard.ts";
import type { PendingToolCall, RunStatus } from "./checkpoint.ts";
import { gatewayCutoffDisposition } from "../../engine/dispatch/failure.ts";
import { isProvidersExhausted, isRetryableElsewhere } from "../../engine/dispatch/exhaustion.ts";
import type { ChatSetup } from "./setup.ts";
import type { ChatRequestState } from "./state.ts";
import { TurnUsageTracker } from "./usage.ts";
import { runBufferedToolRound, type BufferedToolLogEntry } from "./buffered-tools.ts";

export async function runBufferedChat(setup: ChatSetup, state: ChatRequestState, c: Context): Promise<Response> {
  const { artifactBudget, baseToolChoice, body, clientToolNames, completionId, completionOptions, created, declaredTools, degradedOpts, dispatch, endDegraded, learnCtx, master, messages, meta, mode, originalUserText, planeActive, workspaceToolRequired, root, runGate, stallArtifact, stallMax, taskCtx, traceHeaders, tried } = { ...setup, ...state };
const exposeReasoning = shouldExposeReasoning(planeActive, stallArtifact);
let unregisterDrain: () => void = () => {};
const buffered = async (): Promise<Response> => {
          // Outer loop = server-side agent rounds (only when the plane supplied the
          // tools). Inner loop = the existing post-first-token failover: a
          // generation that dies after its first token re-dispatches once over the
          // untried pool.
          let toolRound = state.resumedToolRound ?? 0;
          let readLoopStopped = false;
          let verifyRetries = 0;
          let extraTokens = 0;
          let stallRounds = 0;
          let stallForcedTools = false;
          let lengthTurns = 0;
          let a2aTaskDone = false;
          /** Per-turn token accounting (routes/chat/usage.ts): each
           *  generation bills its prompt once; completion chars accumulate
           *  across rounds; provider usage replaces the estimate. */
          const usageTracker = new TurnUsageTracker();
          /** Tool call ids already executed this run (call-guard seen map). */
          const seenCalls = new Set<string>();
          /** Deferred (>32/round) calls: recorded as pending, never executed. */
          let pendingCalls: PendingToolCall[] = [];
          // The one checkpoint save path for this loop (checkpoint.ts owns
          // the shape, the 5s streaming throttle and the claim fencing).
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
              pendingToolCalls: pendingCalls,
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
            // F7: propagate the save-failure reason to callers.
            return { ok: result.ok, seq: result.seq, reason: result.reason };
          };
          // Deploy drain registration (see stream.ts / resume-guard.ts).
          unregisterDrain = registerActiveRun(state.runId, () =>
            checkpointNow("checkpointed", { streamedText: "", finishReason: "deploy_drain", force: true }));
          let lastToolVerdict: ToolCallVerdict | null = null;
          const toolLog: BufferedToolLogEntry[] = [];
          for (;;) {
            // Context budget: compact an over-budget transcript before this
            // generation bills and sends it (no-op under budget).
            const compacted = compressHistoryInPlace(messages);
            if (compacted.changed) root.event("history_compact", { round: toolRound, ...compacted });
            let produced: { cand: ScoredCandidate; res: CompletionResult & { finish?: string } } | null = null;
            let lastCand: ScoredCandidate | null = null;
            // Try ALL providers: generation failovers continue until a
            // generation completes or dispatch itself throws the
            // structured exhaustion error. The cap is a loop guard far
            // past the provider count (env-tunable), not a budget.
            const maxGenerationFailovers = (() => {
              const n = Number(Deno.env.get("KONO_MAX_GENERATION_FAILOVERS"));
              return Number.isFinite(n) && n >= 0 ? Math.min(100_000, Math.round(n)) : 512;
            })();
            for (let round = 0; round <= maxGenerationFailovers; round++) {
              const { cand, up, shape } = await state.lifetime.wait(async () => (dispatch()));
              lastCand = cand;
              const generation = root.child("generation", { tuple: cand.tupleId, round: toolRound, mode: "buffered" });
              try {
                const res = await state.lifetime.wait(async () => (collectUpstream(up)));
                generation.end("ok", { finish: res.finish });
                recordTupleSuccess(cand.tupleId, res.ttftMs, res.totalMs, res.estTokens, { shape: shape?.shape }).catch(logErr);
                produced = { cand, res };
                usageTracker.addPrompt(messages);
                usageTracker.addResult(res);
                // A completed generation is usable output: disarm the
                // no-usable-output hard bound for this run.
                state.lifetime.markUsableOutput();
                break;
              } catch (e) {
                generation.end("error", { error: errText(e).slice(0, 200) });
                if (master.signal.aborted) break;
                state.lastErr = e;
                root.event("generation_failed", { tuple: cand.tupleId, error: errText(e).slice(0, 200) });
                recordTupleFailure(cand.tupleId, errText(e)).catch(logErr);
                // Gateway cutoff routing (failure.ts): pre-commit it is
                // still failover-eligible (the retry loop above); post-commit
                // (a tool already executed this run) it checkpoints and the
                // client resumes via POST /v1/chat/runs/:id/resume — never
                // re-pay the full generation, never re-execute a tool.
                // TIMEOUT_UPSTREAM_SILENCE is routed the same way by
                // prefix even before the upstream classifier names it.
                const silence = isUpstreamSilenceTimeout(e);
                const disposition = silence
                  ? ((seenCalls.size > 0 || toolRound > 0) ? "resume" : "failover")
                  : gatewayCutoffDisposition(e, { streamedChars: 0, toolRounds: toolRound, toolsExecuted: seenCalls.size });
                if (disposition === "resume") {
                  const cutSave = await checkpointNow("checkpointed", { streamedText: "", finishReason: "gateway_cutoff", force: true });
                  throw new Error(cutSave.ok
                    ? `Gateway cutoff after tool work committed; run ${state.runId} checkpointed — resume it via POST /v1/chat/runs/${state.runId}/resume`
                    : `Gateway cutoff after tool work committed; checkpoint save failed for run ${state.runId}: ${cutSave.reason ?? "unknown save failure"}`);
                }
                // Every generation failure class gets fresh dispatches
                // over the untried pool — each round is a different
                // server/model. Auth, content policy, context length and
                // bad-request failures belong to the provider that just
                // failed, not to the next one; surfacing any of them
                // before the pool is exhausted violates try-all. Only a
                // client abort stops the loop.
                if (!isRetryableElsewhere(e)) break;
              }
            }
            if (!produced) {
              // Terminal failure: retire any checkpoint this run saved
              // (e.g. at a tool round) as "failed" before throwing, or
              // it lingers stale-but-resumable in the reattach banner
              // for the 7-day KV TTL. No save yet (seq 0) = no manifest
              // to retire; the gateway-cutoff branch above already
              // saved "checkpointed" and never reaches here.
              if (state.checkpointSeq > 0) {
                await checkpointNow("failed", { streamedText: "", finishReason: "error", force: true }).catch(() => null);
              }
              // Enrich the terminal error with provider/tuple/tier/
              // attempts/kind so the degraded response names the failure
              // instead of carrying a bare upstream message.
              const terminal = state.lastErr ?? new Error("No endpoint completed a full generation");
              throw new Error(enrichChatError(terminal, {
                provider: lastCand?.providerId,
                tuple: lastCand?.tupleId,
                tier: state.routing?.tier,
                attempts: tried.size,
              }).message);
            }
            const { cand, res } = produced;
            // A forced tool call applies to exactly one generation.
            if (stallForcedTools) {
              completionOptions.tool_choice = baseToolChoice;
              stallForcedTools = false;
            }

            // ---- Tool Plane: grade what the model emitted, then learn --------
            if (declaredTools.length > 0) {
              const verdict = gradeToolCalls(res.toolCalls ?? [], declaredTools, completionOptions.tool_choice);
              lastToolVerdict = verdict;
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

            // ---- Agent loop: execute the plane's own calls and continue ------
            if (readLoopStopped && res.toolCalls?.length) throw new Error("Repeated file-read loop stopped; model requested more tools despite the final-answer instruction.");
            const wantLoop = setup.agentRoundsNow() > 0 && toolRound < setup.agentRoundsNow() &&
              (res.toolCalls?.length ?? 0) > 0 && !master.signal.aborted;
            if (wantLoop) {
              // Tool-round execution lives in buffered-tools.ts (this file sat
              // 159 B under the 24 KB ceiling at base): it caps the batch,
              // executes the router-owned calls and either loops the turn or
              // leaves the calls for the client. Never gated — proposals need
              // live SSE (see patch-gate.ts).
              const roundOut = await runBufferedToolRound({
                res, toolRound, readLoopStopped, cand, state, setup, root, master, c, body,
                clientToolNames, declaredTools, messages, seenCalls, pendingCalls, toolLog,
                tried, a2aTaskDone, completionOptions, workspaceToolRequired,
                baseToolChoice, checkpointNow,
              });
              pendingCalls = roundOut.pendingCalls;
              toolRound = roundOut.toolRound;
              readLoopStopped = roundOut.readLoopStopped;
              a2aTaskDone = roundOut.a2aTaskDone;
              if (roundOut.looped) continue;            }

            if (!res.toolCalls?.length) {
              // ---- Anti-pause -------------------------------------------------
              // The build gate is about the workspace; a stalled answer never
              // touched it, so the stall check has to come first.
              const stall = detectStall(res.content ?? "", {
                finish: res.finish,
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
                extraTokens += res.estTokens;
                root.event("stall_continue", {
                  round: turn.round,
                  kind: stall.kind,
                  confidence: stall.confidence,
                  chars: res.content.length,
                  last_line: stall.lastLine.slice(0, 200),
                  tool_choice: turn.toolChoice ?? "auto",
                });
                messages.push({ role: "assistant", content: res.content || "(continuing)" });
                messages.push({ role: "user", content: turn.nudge });
                if (turn.toolChoice) {
                  completionOptions.tool_choice = turn.toolChoice;
                  stallForcedTools = true;
                }
                tried.delete(cand.tupleId);
                continue;
              }
              const gate = await state.lifetime.wait(async () => (runGate(toolRound, 8_000)));
              if (gate) {
                messages.push({ role: "assistant", content: res.content || "(continuing)" });
                messages.push({ role: "user", content: gate.message! });
                toolLog.push({ round: toolRound, tool: "build_gate", ok: false, ms: 0, repaired: false });
                tried.delete(cand.tupleId);
                continue;
              }
            }

            // Chunked turns: a turn ending on the per-turn output budget
            // (finish "length") checkpoints and continues as a NEW turn
            // under the same run id — it never extends the same response.
            if (!res.toolCalls?.length && isLengthFinish(res.finish) && shouldContinueAsNewTurn(res.finish, lengthTurns)) {
              lengthTurns += 1;
              await checkpointNow("running", { streamedText: res.content ?? "", finishReason: "length", force: true });
              messages.push({ role: "assistant", content: res.content || "(continuing)" });
              messages.push({ role: "user", content: "Continue from exactly where you stopped; do not repeat what you already wrote." });
              tried.delete(cand.tupleId);
              continue;
            }

            // ---- ASCK-L: independent verification + graded reward ----------
            {
              const signals: RewardSignal[] = [{
                kind: "completion",
                value: res.content || res.toolCalls ? 1 : 0.4,
                source: "router",
                weight: 1,
              }];
              if (lastToolVerdict && !lastToolVerdict.neutral) {
                signals.push({ kind: "verifier_tool", value: lastToolVerdict.valid ? 1 : 0, source: "verifier:tool_schema", weight: 1.2 });
              }
              if (a2aTaskDone) {
                signals.push({ kind: "verifier_a2a", value: 1, source: "verifier:a2a_task", weight: 0.8 });
              }
              let verifierFailed: { signature: string } | null = null;
              if (taskCtx.taskClass === "math") {
                const v = verifyMathAnswer(originalUserText, res.content ?? "");
                if (v) {
                  signals.push({ kind: "verifier_math", value: v.pass ? 1 : 0, source: "verifier:calculate", weight: 1.5 });
                  if (!v.pass) verifierFailed = { signature: failureSignature("verifier_math", "mismatch") };
                }
              }
              if (taskCtx.taskClass === "json" || body.response_format) {
                const v = verifyJsonAnswer(res.content ?? "", body.response_format);
                if (v) {
                  signals.push({ kind: "verifier_json", value: v.pass ? 1 : 0, source: "verifier:json_schema", weight: 1.5 });
                  if (!v.pass) verifierFailed = { signature: failureSignature("verifier_json", v.signature || "invalid") };
                }
              }
              if (verifierFailed && learnCtx.planeActive && (learnCtx.compute.mode === "verify_retry" || learnCtx.compute.mode === "best_of_n") && verifyRetries < 1 && !(res.toolCalls?.length)) {
                verifyRetries++;
                extraTokens += res.estTokens;
                writeLesson(taskCtx.taskClass, verifierFailed.signature).catch(logErr);
                messages.push({ role: "assistant", content: res.content });
                messages.push({
                  role: "user",
                  content: `Independent verification failed (${verifierFailed.signature}). Recompute carefully, verify the result, and answer again.`,
                });
                tried.delete(cand.tupleId);
                root.event("verify_retry", { tuple: cand.tupleId, signature: verifierFailed.signature });
                continue;
              }
              if (verifierFailed) writeLesson(taskCtx.taskClass, verifierFailed.signature).catch(logErr);
              finalizeLearning({
                ctx: learnCtx, cand, ranked: setup.ranked, signals,
                tokens: res.estTokens, extraTokens, now: Date.now(),
              }).catch(logErr);
            }

            const finalStall = detectStall(res.content ?? "", {
              finish: res.finish,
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
            root.io("response", { model: cand.modelId, provider: cand.providerId, finish: res.finish ?? (res.toolCalls ? "tool_calls" : "stop"), content: res.content, ...(res.reasoningContent ? { reasoning_content: res.reasoningContent } : {}), ...(res.toolCalls ? { tool_calls: res.toolCalls } : {}), ...(toolRound > 0 ? { tools_executed: toolLog } : {}) });
            await checkpointNow("completed", { streamedText: res.content ?? "", finishReason: res.finish ?? (res.toolCalls ? "tool_calls" : "stop"), force: true });
            root.end("ok", {
              tuple: cand.tupleId,
              provider: cand.providerId,
              ttft_ms: res.ttftMs,
              total_ms: res.totalMs,
              attempts: tried.size,
              finish: res.finish ?? (res.toolCalls ? "tool_calls" : "stop"),
              tool_calls: res.toolCalls?.length ?? 0,
              tool_rounds: toolRound,
              content_chars: res.content.length,
              reasoning_chars: res.reasoningContent?.length ?? 0,
            });
            // OpenAI-shaped usage: real provider numbers when an upstream
            // sent them, char estimates otherwise (see usage.estimated).
            const usage = usageTracker.final();
            return c.json({
              id: completionId,
              object: "chat.completion",
              created,
              model: cand.modelId,
              provider: cand.providerId,
              usage: { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, total_tokens: usage.total_tokens },
              kono: {
                ...meta(cand),
                run_id: state.runId,
                usage,
                ...(toolRound > 0 ? { tool_rounds: toolRound, tools_executed: toolLog } : {}),
                ...(stallRounds > 0 ? { continuations: stallRounds } : {}),
                ...(lengthTurns > 0 ? { length_turns: lengthTurns } : {}),
                ...(finalStall.stalled ? { stalled: finalStall.kind } : {}),
                ...(artifactBudget !== undefined ? { output_budget: artifactBudget } : {}),
              },
              telemetry: {
                mode_selected: mode,
                iq_effective: cand.iqEffective,
                supports_reasoning: cand.supportsReasoning,
                is_coding_specialist: cand.isCodingSpecialist,
                reliability_draw: cand.reliabilityDraw,
                tool_competence: cand.toolCompetence,
                tool_pulls: cand.toolPulls,
                tool_rounds: toolRound,
                observed_ttft_ms: res.ttftMs,
                observed_total_ms: res.totalMs,
                ewma_tps: cand.ewmaTps,
                attempts: tried.size,
              },
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: res.toolCalls && !res.content ? null : res.content,
                    ...(res.reasoningContent && exposeReasoning ? { reasoning_content: res.reasoningContent } : {}),
                    ...(res.toolCalls ? { tool_calls: res.toolCalls } : {}),
                  },
                  finish_reason: res.finish ?? (res.toolCalls ? "tool_calls" : "stop"),
                },
              ],
            }, 200, {
              ...traceHeaders,
              "Server-Timing": `ttft;dur=${res.ttftMs}, total;dur=${Math.round(root.ms)}`,
              "X-Kono-Attempts": String(tried.size),
              "X-Kono-Endpoints": String(state.endpointsAvailable),
              ...(toolRound > 0 ? { "X-Kono-Tool-Rounds": String(toolRound) } : {}),
            });
          }
      };
try {
return await idleBuffered(buffered(), async (e) => {
        endDegraded(e);
        return strictErrors()
          ? c.json({ error: { message: sanitizeUpstreamError(errText(e), 2000), ...(isProvidersExhausted(e) ? { code: e.code, exhausted: true, provider_attempts: e.attempts, providers_tried: e.providers, deadline_hit: e.deadlineHit } : {}) } }, 502)
          : await (state.lifetime.signal.aborted ? degradedCompletion(c, degradedOpts(e), {}) : localFallbackCompletion(c, degradedOpts(e), {}, messages));
      }, { ...traceHeaders, "X-Kono-Endpoints": String(state.endpointsAvailable) }, state.lifetime);
} finally {
  unregisterDrain();
}
}
