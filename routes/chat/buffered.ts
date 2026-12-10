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
import { errText, logErr, strictErrors } from "../../util.ts";
import { degradedCompletion, executeOwnedToolCalls, gradeToolCalls, learnToolVerdict, toolVerdictLessons } from "../chat-dispatch.ts";
import type { ToolCallVerdict } from "../chat-dispatch.ts";
import { finalizeLearning, verifyJsonAnswer, verifyMathAnswer } from "../chat-learning.ts";
import type { Context } from "hono";
import { idleBuffered } from "./idle.ts";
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
          let toolRound = 0;
          let readLoopStopped = false;
          let verifyRetries = 0;
          let extraTokens = 0;
          let stallRounds = 0;
          let stallForcedTools = false;
          let a2aTaskDone = false;
          let lastToolVerdict: ToolCallVerdict | null = null;
          const toolLog: Array<{ round: number; tool: string; arguments?: string; ok: boolean; ms: number; repaired: boolean; code?: string; error?: string; id?: string; result?: string; result_truncated?: boolean; assistant_content?: string; assistant_truncated?: boolean }> = [];
          for (;;) {
            let produced: { cand: ScoredCandidate; res: CompletionResult & { finish?: string } } | null = null;
            for (let round = 0; round < 2; round++) {
              const { cand, up } = await state.lifetime.wait(async () => (dispatch()));
              const generation = root.child("generation", { tuple: cand.tupleId, round: toolRound, mode: "buffered" });
              try {
                const res = await state.lifetime.wait(async () => (collectUpstream(up)));
                generation.end("ok", { finish: res.finish });
                recordTupleSuccess(cand.tupleId, res.ttftMs, res.totalMs, res.estTokens).catch(logErr);
                produced = { cand, res };
                break;
              } catch (e) {
                generation.end("error", { error: errText(e).slice(0, 200) });
                if (master.signal.aborted) break;
                state.lastErr = e;
                root.event("generation_failed", { tuple: cand.tupleId, error: errText(e).slice(0, 200) });
                recordTupleFailure(cand.tupleId, errText(e)).catch(logErr);
              }
            }
            if (!produced) throw state.lastErr ?? new Error("No endpoint completed a full generation");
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
              const outcome = await state.lifetime.wait(async () => (executeOwnedToolCalls(res.toolCalls!, { span: roundSpan, signal: master.signal, admin: isAdminContext(c), clientNames: clientToolNames, caps: toolCaps(c, state.reqModel, body.kono_runner === true) })));
              if (outcome.loop) {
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
                  tool_calls: res.toolCalls,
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
                ...(toolRound > 0 ? { tool_rounds: toolRound, tools_executed: toolLog } : {}),
                ...(stallRounds > 0 ? { continuations: stallRounds } : {}),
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
