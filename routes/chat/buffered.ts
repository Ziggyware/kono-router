import { toolRoundDisplay } from "./tool-display.ts";
/** Buffered (stream=false) chat execution: dispatch, build gate, tool rounds,
 *  anti-pause continuations, verification, graded learning and idle-bounded response. */
import { collectUpstream, isAdminContext, sanitizeUpstreamError, toolCaps } from "../../engine/dispatch.ts";
import { recordTupleFailure, recordTupleSuccess, writeLesson } from "../../engine/learning.ts";
import { detectStall, nextStallTurn } from "../../engine/stall.ts";
import { shouldExposeReasoning } from "../../engine/dispatch/reasoning.ts";
import { failureSignature } from "../../learning.ts";
import type { RewardSignal } from "../../learning.ts";
import type { CompletionResult, ScoredCandidate } from "../../types.ts";
import { errText, logErr, strictErrors, toolNamespace } from "../../util.ts";
import { degradedCompletion, executeOwnedToolCalls, gradeToolCalls, learnToolVerdict, toolVerdictLessons } from "../chat-dispatch.ts";
import type { ToolCallVerdict } from "../chat-dispatch.ts";
import { finalizeLearning, verifyJsonAnswer, verifyMathAnswer } from "../chat-learning.ts";
import type { Context } from "hono";
import { idleBuffered, enrichChatError } from "./idle.ts";
import { isUpstreamSilenceTimeout } from "../../engine/deadline.ts";
import { MAX_TOOL_CALLS_PER_ROUND, capToolBatch, isLengthFinish, shouldContinueAsNewTurn, synthesizeCallId } from "./checkpoint.ts";
import { checkpointTurn } from "./checkpoint-resume.ts";
import type { PendingToolCall, RunStatus } from "./checkpoint.ts";
import { gatewayCutoffDisposition } from "../../engine/dispatch/failure.ts";
import type { ChatSetup } from "./setup.ts";
import type { ChatRequestState } from "./state.ts";

export async function runBufferedChat(setup: ChatSetup, state: ChatRequestState, c: Context): Promise<Response> {
  const { artifactBudget, baseToolChoice, body, clientToolNames, completionId, completionOptions, created, declaredTools, degradedOpts, dispatch, endDegraded, learnCtx, master, messages, meta, mode, originalUserText, planeActive, workspaceToolRequired, root, runGate, stallArtifact, stallMax, taskCtx, traceHeaders, tried } = { ...setup, ...state };
const exposeReasoning = shouldExposeReasoning(planeActive, stallArtifact);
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
          /** Tool call ids already executed this run (call-guard seen map). */
          const seenCalls = new Set<string>();
          /** Deferred (>32/round) calls: recorded as pending, never executed. */
          let pendingCalls: PendingToolCall[] = [];
          // The one checkpoint save path for this loop (checkpoint.ts owns
          // the shape, the 5s streaming throttle and the claim fencing).
          const checkpointNow = async (
            status: RunStatus,
            snap: { streamedText: string; finishReason?: string; force?: boolean },
          ): Promise<{ ok: boolean; seq: number }> => {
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
            return { ok: result.ok, seq: result.seq };
          };
          let lastToolVerdict: ToolCallVerdict | null = null;
          const toolLog: Array<{ round: number; tool: string; arguments?: string; ok: boolean; ms: number; repaired: boolean; code?: string; error?: string; id?: string; result?: string; result_truncated?: boolean; assistant_content?: string; assistant_truncated?: boolean }> = [];
          for (;;) {
            let produced: { cand: ScoredCandidate; res: CompletionResult & { finish?: string } } | null = null;
            let lastCand: ScoredCandidate | null = null;
            for (let round = 0; round < 2; round++) {
              const { cand, up } = await state.lifetime.wait(async () => (dispatch()));
              lastCand = cand;
              const generation = root.child("generation", { tuple: cand.tupleId, round: toolRound, mode: "buffered" });
              try {
                const res = await state.lifetime.wait(async () => (collectUpstream(up)));
                generation.end("ok", { finish: res.finish });
                recordTupleSuccess(cand.tupleId, res.ttftMs, res.totalMs, res.estTokens).catch(logErr);
                produced = { cand, res };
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
                  await checkpointNow("checkpointed", { streamedText: "", finishReason: "gateway_cutoff", force: true });
                  throw new Error(`Gateway cutoff after tool work committed; run ${state.runId} checkpointed — resume it via POST /v1/chat/runs/${state.runId}/resume`);
                }
              }
            }
            if (!produced) {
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
                id: call.id, name: call.function?.name ?? "tool",
                arguments: call.function?.arguments ?? "", round: toolRound + 1, state: "pending" as const,
                note: "deferred: batch exceeded 32 calls per round",
              }));
              const outcome = await state.lifetime.wait(async () => (executeOwnedToolCalls(roundCalls, { span: roundSpan, signal: master.signal, admin: isAdminContext(c), clientNames: clientToolNames, runId: state.runId, caps: toolCaps(c, state.reqModel, body.kono_runner === true), declaredTools })));
              if (outcome.loop) {
                for (const call of roundCalls) seenCalls.add(call.id);
                toolLog.push(...toolRoundDisplay(outcome, res.toolCalls ?? [], res.content).map((entry) => ({ ...entry, round: toolRound + 1 })));
                roundSpan.end("ok", {
                  executed: outcome.executed.length,
                  failures: outcome.executed.filter((e) => !e.ok).length,
                  tools: outcome.executed.map((e) => e.name).join(",").slice(0, 200),
                });
                if (outcome.messages.some((m) => m.name === "task" && /"status"\s*:\s*"done"/.test(String(m.content)))) a2aTaskDone = true;
                // The conversation continues: assistant call, then one tool
                // message per call, in order, exactly as the protocol requires.
                messages.push({
                  role: "assistant",
                  content: res.content ? res.content : null,
                  tool_calls: roundCalls,
                } as unknown as { role: string; content: unknown });
                for (const m of outcome.messages) messages.push(m);
                toolRound += 1;
                if (workspaceToolRequired && toolRound === 1) completionOptions.tool_choice = baseToolChoice;
                // Budget spent and every tool is the router's: the last turn answers instead of handing calls to the user.
                if (toolRound >= setup.agentRoundsNow() && clientToolNames.length === 0) completionOptions.tool_choice = "none";
                if (outcome.readLoop) {
                  readLoopStopped = true;
                  completionOptions.tool_choice = "none";
                  messages.push({ role: "system", content: "[router] Repeated identical file reads made no progress. The file contents are already in tool messages. Stop reading and answer now using those results; state any remaining blocker honestly." });
                  root.event("read_loop_stopped", { round: toolRound });
                }
                // Keep the winner available for its own continuation; tuples that
                // already failed this request stay excluded.
                tried.delete(cand.tupleId);
                root.event("tool_round_done", { round: toolRound, messages: messages.length });
                // Checkpoint after every tool round, unthrottled: executed
                // results are in messages[] verbatim and are never replayed.
                await checkpointNow("running", { streamedText: "", force: true });
                continue;
              }
              roundSpan.end("ok", { executed: 0, reason: "tool calls belong to the client" });
            }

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
            return c.json({
              id: completionId,
              object: "chat.completion",
              created,
              model: cand.modelId,
              provider: cand.providerId,
              kono: {
                ...meta(cand),
                run_id: state.runId,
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
return await idleBuffered(buffered(), async (e) => {
        endDegraded(e);
        return strictErrors() ? c.json({ error: { message: sanitizeUpstreamError(errText(e), 500) } }, 502) : degradedCompletion(c, degradedOpts(e), {});
      }, { ...traceHeaders, "X-Kono-Endpoints": String(state.endpointsAvailable) }, state.lifetime);
}
