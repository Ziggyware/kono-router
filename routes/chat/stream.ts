/** SSE (stream=true) chat generator: trace frame, quiet tool-round draining,
 *  anti-pause continuations, verification, graded learning and [DONE]. */
import { collectUpstream, isAdminContext, sanitizeUpstreamError, toolCaps } from "../../engine/dispatch.ts";
import { recordTupleFailure, recordTupleSuccess } from "../../engine/learning.ts";
import { detectStall, nextStallTurn } from "../../engine/stall.ts";
import { shouldExposeReasoning, unusableCompletionMessage } from "../../engine/dispatch/reasoning.ts";
import type { RewardSignal } from "../../learning.ts";
import type { CompletionResult, Delta, Json, ToolCallDelta } from "../../types.ts";
import { errText, logErr, mergeToolCalls, strictErrors } from "../../util.ts";
import { degradedSse, executeOwnedToolCalls, gradeToolCalls, learnToolVerdict, toolVerdictLessons } from "../chat-dispatch.ts";
import type { Dispatched, ToolCallVerdict } from "../chat-dispatch.ts";
import { finalizeLearning } from "../chat-learning.ts";
import type { Context } from "hono";
import { HEARTBEAT_MS } from "./idle.ts";
import { partitionToolCalls } from "../../tools.ts";
import type { ChatSetup } from "./setup.ts";
import type { ChatRequestState } from "./state.ts";

export async function* streamChatSse(setup: ChatSetup, state: ChatRequestState, c: Context): AsyncGenerator<string> {
  const { artifactBudget, baseToolChoice, body, clientToolNames, completionId, completionOptions, created, declaredTools, degradedOpts, dispatch, endDegraded, learnCtx, master, messages, meta, planeActive, workspaceToolRequired, root, runGate, stallArtifact, stallMax, taskCtx, tried } = { ...setup, ...state };
const exposeReasoning = shouldExposeReasoning(planeActive, stallArtifact);
let ok = false;
let toolRound = 0;
let stallRounds = 0;
let stallForcedTools = false;
let quietFails = 0;
let streamToolVerdict: ToolCallVerdict | null = null;
// Empty-choice bookkeeping frames are not assistant output.
const status = (payload: Json) =>
  `data: ${JSON.stringify({ id: completionId, object: "chat.completion.chunk", created,
    model: state.reqModel, provider: "kono-router", kono: payload, choices: [] })}\n\n`;
try {
        yield `: trace ${root.traceId}\n\n`;
        for (;;) {
          yield status({ type: "activity", stage: "routing", round: toolRound, trace_id: root.traceId });
          const settled = dispatch().then((v) => ({ v }), (e: unknown) => ({ e }));
          let r: { v: Dispatched } | { e: unknown } | undefined;
          while (true) {
            let hb: ReturnType<typeof setTimeout> | undefined;
            try {
              r = await state.lifetime.wait(() => Promise.race([settled, new Promise<undefined>((res) => hb = setTimeout(() => res(undefined), HEARTBEAT_MS))]));
            } finally { clearTimeout(hb); }
            if (r) break;
            yield `: routing attempts=${tried.size} round=${toolRound}\n\n`;
          }
          if ("e" in r) {
            endDegraded(r.e);
            ok = true;
            if (strictErrors()) {
              yield `data: ${JSON.stringify({ error: { message: sanitizeUpstreamError(errText(r.e), 500) } })}\n\ndata: [DONE]\n\n`;
            } else {
              yield degradedSse(degradedOpts(r.e));
            }
            return;
          }
          const { cand, up } = r.v;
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
          const headHasTools = up.head.some((d) => d.toolCalls);
          if (setup.agentRoundsNow() > 0 && headHasTools && toolRound < setup.agentRoundsNow() && !master.signal.aborted) {
            yield status({ type: "activity", stage: "collecting_tool_call", round: toolRound + 1, trace_id: root.traceId });
            let quiet: CompletionResult & { finish?: string };
            const generation = root.child("generation", { tuple: cand.tupleId, round: toolRound, mode: "collect_tool_call" });
            try {
              quiet = await state.lifetime.wait(async () => (collectUpstream(up)));
              generation.end("ok", { finish: quiet.finish });
            } catch (e) {
              generation.end("error", { error: errText(e).slice(0, 200) });
              if (!master.signal.aborted) recordTupleFailure(cand.tupleId, errText(e)).catch(logErr);
              root.event("tool_round_failed", { tuple: cand.tupleId, error: errText(e).slice(0, 200) });
              if (++quietFails >= 2) {
                root.end("error", { tuple: cand.tupleId, error: errText(e).slice(0, 300) });
                yield `data: ${JSON.stringify({ error: { message: sanitizeUpstreamError(errText(e), 500) } })}\n\n`;
                yield "data: [DONE]\n\n";
                ok = true;
                return;
              }
              continue;
            }
            const quietTotalMs = Math.max(quiet.ttftMs + 1, Math.round(performance.now() - up.t0));
            recordTupleSuccess(cand.tupleId, quiet.ttftMs, quietTotalMs, quiet.estTokens).catch(logErr);

            if (declaredTools.length > 0) {
              const verdict = gradeToolCalls(quiet.toolCalls ?? [], declaredTools, completionOptions.tool_choice);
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

            const roundSpan = root.child("tool_round", { round: toolRound + 1, calls: quiet.toolCalls?.length ?? 0, tuple: cand.tupleId });
            if (partitionToolCalls(quiet.toolCalls ?? [], { clientNames: clientToolNames }).mine.length) yield status({
              type: "tool_round",
              round: toolRound + 1,
              trace_id: root.traceId,
              stage: "running",
              tools: (quiet.toolCalls ?? []).map((call) => ({ id: call.id, name: call.function?.name ?? "tool", arguments: call.function?.arguments ?? "", status: "running" })),
            });
            const outcome = await state.lifetime.wait(async () => (executeOwnedToolCalls(quiet.toolCalls ?? [], { span: roundSpan, signal: master.signal, admin: isAdminContext(c), clientNames: clientToolNames, caps: toolCaps(c, state.reqModel, body.kono_runner === true) })));
            if (outcome.loop) {
              roundSpan.end("ok", {
                executed: outcome.executed.length,
                failures: outcome.executed.filter((e) => !e.ok).length,
                tools: outcome.executed.map((e) => e.name).join(",").slice(0, 200),
              });
              messages.push({
                role: "assistant",
                content: quiet.content ? quiet.content : null,
                tool_calls: quiet.toolCalls,
              } as unknown as { role: string; content: unknown });
              for (const m of outcome.messages) messages.push(m);
              toolRound += 1;
              if (workspaceToolRequired && toolRound === 1) completionOptions.tool_choice = baseToolChoice;
              if (toolRound >= setup.agentRoundsNow() && clientToolNames.length === 0) completionOptions.tool_choice = "none";
              tried.delete(cand.tupleId);
              yield status({
                type: "tool_round",
                round: toolRound,
                tuple: cand.tupleId,
                trace_id: root.traceId,
                ...(quiet.content ? { interim_content: quiet.content.slice(0, 500) } : {}),
                tools: outcome.executed.map((e) => ({ id: e.id, name: e.name, arguments: (quiet.toolCalls ?? []).find((call) => call.id === e.id)?.function?.arguments ?? "", status: e.ok ? "completed" : "failed", ok: e.ok, ms: e.ms, repaired: e.repaired, ...(e.error ? { error: e.error } : {}) })),
              });
              continue;
            }
            // The calls belong to the client: hand them over in one buffered delta,
            // which is a legal SSE shape for tool_calls.
            roundSpan.end("ok", { executed: 0, reason: "tool calls belong to the client" });
            const clientDelta: Record<string, unknown> = { role: "assistant", tool_calls: quiet.toolCalls };
            if (quiet.content) clientDelta.content = quiet.content;
            if (quiet.reasoningContent && exposeReasoning) clientDelta.reasoning_content = quiet.reasoningContent;
            yield chunk(clientDelta, null);
            ok = true;
            const clientFinish = quiet.finish ?? "tool_calls";
            root.io("response", { model: cand.modelId, provider: cand.providerId, finish: clientFinish, content: quiet.content, tool_calls: quiet.toolCalls });
            yield chunk({}, clientFinish, { kono: { ...meta(cand), ...(toolRound > 0 ? { tool_rounds: toolRound } : {}) } });
            root.end("ok", {
              tuple: cand.tupleId,
              provider: cand.providerId,
              ttft_ms: quiet.ttftMs,
              total_ms: quietTotalMs,
              attempts: tried.size,
              finish: clientFinish,
              tool_calls: quiet.toolCalls?.length ?? 0,
              tool_rounds: toolRound,
              content_chars: quiet.content.length,
              reasoning_chars: quiet.reasoningContent?.length ?? 0,
            });
            break;
          }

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
            if (d.toolCalls) {
              if (!holdCalls) out.tool_calls = d.toolCalls;
              mergeToolCalls(streamedCalls, d.toolCalls);
              for (const t of d.toolCalls) toolCalls.add(t.index);
            }
            contentChars += d.content?.trim() ? d.content.length : 0;
            streamedText += d.content ?? "";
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
              generation.end("unset", { outcome: "interrupted" });
            }
            if (holdCalls && streamedCalls.size > 0) {
              const late = [...streamedCalls.values()].sort((a, b) => a.index - b.index)
                .map((t) => ({ id: t.id ?? `call_${t.index}`, type: "function", function: { name: t.function?.name ?? "", arguments: t.function?.arguments ?? "" } }));
              const roundSpan = root.child("tool_round", { round: toolRound + 1, calls: late.length, tuple: cand.tupleId, late: true });
              if (partitionToolCalls(late, { clientNames: clientToolNames }).mine.length) yield status({
                type: "tool_round",
                round: toolRound + 1,
                trace_id: root.traceId,
                stage: "running",
                tools: late.map((call) => ({ id: call.id, name: call.function?.name ?? "tool", arguments: call.function?.arguments ?? "", status: "running" })),
              });
              const outcome = await state.lifetime.wait(async () => (executeOwnedToolCalls(late, { span: roundSpan, signal: master.signal, admin: isAdminContext(c), clientNames: clientToolNames, caps: toolCaps(c, state.reqModel, body.kono_runner === true) })));
              if (outcome.loop) {
                roundSpan.end("ok", { executed: outcome.executed.length, failures: outcome.executed.filter((e) => !e.ok).length });
                messages.push({ role: "assistant", content: streamedText || null, tool_calls: late } as unknown as { role: string; content: unknown });
                for (const m of outcome.messages) messages.push(m);
                toolRound += 1;
                if (workspaceToolRequired && toolRound === 1) completionOptions.tool_choice = baseToolChoice;
                if (toolRound >= setup.agentRoundsNow() && clientToolNames.length === 0) completionOptions.tool_choice = "none";
                tried.delete(cand.tupleId);
                yield status({
                  type: "tool_round",
                  round: toolRound,
                  tuple: cand.tupleId,
                  trace_id: root.traceId,
                  tools: outcome.executed.map((e) => ({ id: e.id, name: e.name, arguments: late.find((call) => call.id === e.id)?.function?.arguments ?? "", status: e.ok ? "completed" : "failed", ok: e.ok, ms: e.ms, repaired: e.repaired, ...(e.error ? { error: e.error } : {}) })),
                });
                continue;
              }
              roundSpan.end("ok", { executed: 0, reason: "tool calls belong to the client" });
              const handoff: Record<string, unknown> = { tool_calls: late };
              if (first) handoff.role = "assistant";
              first = false;
              yield chunk(handoff, null);
            }
            const unusable = unusableCompletionMessage(streamedText, [...streamedCalls.values()], reasoning);
            if (unusable && !master.signal.aborted) {
              recordTupleFailure(cand.tupleId, unusable).catch(logErr);
              root.event("empty_completion_rejected", { tuple: cand.tupleId, reasoning_chars: reasoning.length });
              continue;
            }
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
                allowToolForce: planeActive && toolRound < setup.agentRoundsNow(),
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
            root.io("response", { model: cand.modelId, provider: cand.providerId, finish: fin, content: streamedText, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(streamedCalls.size ? { tool_calls: [...streamedCalls.values()] } : {}) });
            yield chunk({}, fin, {
              kono: {
                ...meta(cand),
                ...(toolRound > 0 ? { tool_rounds: toolRound } : {}),
                ...(stallRounds > 0 ? { continuations: stallRounds } : {}),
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
            if (!master.signal.aborted) recordTupleFailure(cand.tupleId, errText(e)).catch(logErr);
            root.end("error", { tuple: cand.tupleId, error: errText(e).slice(0, 300), content_chars: contentChars });
            yield `data: ${JSON.stringify({ error: { message: sanitizeUpstreamError(errText(e), 500) } })}\n\n`;
        }
          break;
        }
          // Terminal error frames also complete the transport. Do not abort
          // while the interleaver is consuming this generator's final next().
          ok = true;
          yield "data: [DONE]\n\n";
      } finally {
        if (!ok) {
          master.abort(new Error("STREAM_CLOSED"));
          root.end("error", { error: "stream closed before completion" });
        }
      }
}
