/** POST /v1/chat/completions — thin orchestrator over routes/chat/{setup,buffered,stream,idle}.ts. */
import { ChatLifetime } from "./chat/lifetime.ts";
import { chatEventBody, requestError } from "./chat/idle.ts";
import { DEFAULT_MODEL_ID } from "../constants.ts";
import { startTrace, sessionHash } from "../trace.ts";
import { errText, strictErrors } from "../util.ts";
import { sanitizeUpstreamError } from "../engine/dispatch.ts";
import { SSE_HEADERS, honoApp } from "../state.ts";
import { degradedCompletion } from "./chat-dispatch.ts";
import { localFallbackCompletion } from "./chat/local-fallback.ts";
import type { DegradedOpts } from "./chat-dispatch.ts";
import { idleBuffered, idleMs, keepalive, HEARTBEAT_MS } from "./chat/idle.ts";
import { prepareChatSetup } from "./chat/setup.ts";
import { runBufferedChat } from "./chat/buffered.ts";
import { streamChatSse } from "./chat/stream.ts";
import { ChatRequestError, deriveRunState } from "./chat/state.ts";
import { isProvidersExhausted } from "../engine/dispatch/exhaustion.ts";
import { resolveMaxTokens, turnOutputBudget } from "../engine/sampling.ts";
import { ownerKey } from "./protocols/shared.ts";
import type { ChatRequestState } from "./chat/state.ts";

export type { ToolRoundOutcome, ToolCallVerdict } from "./chat-dispatch.ts";
export { HEARTBEAT_MS, idleMs, keepalive, idleBuffered };

export function registerChat() {
honoApp.post("/v1/chat/completions", async (c) => {
  const lifetime = new ChatLifetime(c.req.raw.signal);
  // Persisted run id: a fresh UUID per new run, or the resumed run's id
  // (x-kono-run-id, set by POST /v1/chat/runs/:id/resume). completionId
  // derives from it so the checkpoint, SSE frames and the resumed turn
  // all name the same run instead of a random id per request.
  const headerRunId = (c.req.header("x-kono-run-id") ?? "").trim();
  const headerRunIdValid = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(headerRunId);
  const runId = headerRunIdValid ? headerRunId : crypto.randomUUID();
  const completionId = `chatcmpl-${runId}`;
  // Claim continuity: the resume endpoint claims the run and forwards its
  // claim here, so this turn's checkpoint saves pass the fence the resume
  // established instead of being refused as a rival holder. The claim is a
  // server-minted random UUID that is never exposed to clients (summaries
  // omit it), so only the resumer that just claimed the run can present it.
  const headerClaim = (c.req.header("x-kono-run-claim") ?? "").trim();
  const runClaim = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(headerClaim) ? headerClaim : crypto.randomUUID();
  // Resume seeding: the resume endpoint forwards the tool round the run had
  // already reached, so synthesized call ids cannot collide with ids the
  // previous holder issued. Ignored unless a run id was also forwarded.
  const headerToolRound = Number(c.req.header("x-kono-resumed-tool-round") ?? "");
  const resumedToolRound = headerRunIdValid && Number.isInteger(headerToolRound) && headerToolRound >= 0 && headerToolRound <= 1024
    ? headerToolRound
    : undefined;
  const created = Math.floor(Date.now() / 1000);
  const tried = new Set<string>();
  const session = await sessionHash(c);
  const root = startTrace("chat.completions", { "run.id": runId, ...(session ? { session } : {}) }, c.req.header("traceparent"));
  const traceHeaders = { traceparent: root.traceparent };
  const degradedOpts = (err: unknown): DegradedOpts => ({
    id: completionId,
    created,
    requestedModel: state.reqModel,
    attempts: tried.size,
    endpoints: state.endpointsAvailable,
    lastErr: errText(err),
    stream: state.wantsStream,
    traceId: root.traceId,
    ...(isProvidersExhausted(err)
      ? { providerAttempts: err.attempts, deadlineHit: err.deadlineHit }
      : {}),
  });
  const endDegraded = (err: unknown) => {
    console.error(`[chat] exhausted all tiers (${tried.size} attempts across ${state.endpointsAvailable} endpoints):`, errText(err));
    root.end("error", { degraded: true, attempts: tried.size, error: errText(err).slice(0, 300) });
  };
  const state: ChatRequestState = {
    completionId, runId, owner: "anon", checkpointSeq: 0, lastCheckpointSavedAt: undefined,
    turnBudgetTokens: turnOutputBudget(), runClaim, resumedToolRound,
    created, tried, root, traceHeaders,
    reqModel: DEFAULT_MODEL_ID, wantsStream: false, endpointsAvailable: 0, lastErr: null, lifetime,
    degradedOpts, endDegraded,
  };

  try {
    state.owner = await ownerKey(c);
    const setup = await lifetime.wait(() => prepareChatSetup(c, root, state));
    // Chunked turns: the per-turn output budget
    // (KONO_TURN_OUTPUT_BUDGET_TOKENS, default 8192) is the DEFAULT when
    // the caller did not request max_tokens. An explicit request is
    // already bounded to 1..32768 by sampling and must reach upstream
    // verbatim — clamping it to the turn budget would silently shrink
    // what the caller asked for. A "length" finish checkpoints and
    // continues as a NEW turn under the same run id; it never extends
    // one response.
    if (setup.completionOptions.max_tokens === undefined) {
      setup.completionOptions.max_tokens = resolveMaxTokens(undefined, turnOutputBudget());
    }
    state.turnBudgetTokens = setup.completionOptions.max_tokens ?? turnOutputBudget();
    if (!state.wantsStream) return await runBufferedChat(setup, state, c);
    // Quiet-wait coalescing signature: only fields the client cannot
    // interpolate locally are included (countdowns derive from at+budget).
    const telemetrySignature = () => {
      const r = state.routing;
      const read = state.readStatus?.();
      return JSON.stringify([
        state.runPhase, r?.phase ?? null, r?.phaseV2 ?? null, tried.size,
        r?.winner ?? null, r?.benchRetry?.attempt ?? 0, r?.benchRetry?.lifted ?? 0,
        r?.lastFailure?.kind ?? null,
        read?.budget_ms ?? null,
        read ? Math.floor((read.remaining_ms ?? -1) / 15000) : null,
      ]);
    };
    const routingSnapshot = () => {
      const r = state.routing;
      if (!r) return null;
      const now = performance.now();
      return {
        phase: r.phase, mode: r.mode ?? null,
        phase_v2: r.phaseV2 ?? null, slo_ms: r.sloMs ?? null, slo_remaining_ms: r.sloRemainingMs ?? null,
        phase_elapsed_ms: r.phaseStartedAt !== undefined ? Math.round(now - r.phaseStartedAt) : null,
        candidates: r.candidates ?? null, winner: r.winner ?? null,
        last_failure: r.lastFailure ? { kind: r.lastFailure.kind, message: sanitizeUpstreamError(r.lastFailure.message, 200), elapsed_ago_ms: Math.round(now - r.lastFailure.at) } : null,
        bench_retry: r.benchRetry ? { attempt: r.benchRetry.attempt, lifted: r.benchRetry.lifted, wait_ms: r.benchRetry.waitMs, elapsed_ago_ms: Math.round(now - r.benchRetry.at) } : null,
      };
    };
    return new Response(chatEventBody(keepalive(streamChatSse(setup, state, c), idleMs(), lifetime, () => `data: ${JSON.stringify({ choices: [], kono: { type: "deadlines", global_remaining_ms: Math.round(lifetime.remainingMs), attempts: tried.size, run_state: deriveRunState({ phase: state.runPhase, routing: state.routing, readIdleRemainingMs: state.readStatus?.().remaining_ms ?? null, silenceBudgetMs: lifetime.silenceBudgetMs, usableOutput: lifetime.usableOutputProduced, now: performance.now() }), routing: routingSnapshot(), read_idle: state.readStatus?.() ?? null } })}\n\n`, telemetrySignature), lifetime), {
      headers: { ...SSE_HEADERS, ...traceHeaders, "X-Kono-Endpoints": String(state.endpointsAvailable) },
    });
  } catch (err: unknown) {
    const interrupted = lifetime.signal.aborted;
    lifetime.abort(err);
    lifetime.dispose();
    if (err instanceof ChatRequestError) {
      root.end("error", { invalid_request: true, error: err.message.slice(0, 300) });
      return c.json({ error: { message: err.message, type: "invalid_request_error", code: err.code } }, 400, traceHeaders);
    }
    endDegraded(err);
    if (interrupted) return c.json(requestError(lifetime.signal), String(lifetime.signal.reason).includes("TIMEOUT") ? 504 : 408, traceHeaders);
    // Opt-out for operators who prefer the legacy hard failure while debugging.
    if (strictErrors()) {
      return c.json({ error: { message: sanitizeUpstreamError(errText(err), 2000), ...(isProvidersExhausted(err) ? { code: err.code, exhausted: true, provider_attempts: err.attempts, providers_tried: err.providers, deadline_hit: err.deadlineHit } : {}) } }, 502, traceHeaders);
    }
    // Last resort: when every provider failed, answer locally with the
    // ONNX fallback model instead of an error wall. setup stashes the
    // prepared transcript on the request state as soon as it is built, so
    // we can serve the fallback without re-parsing the consumed body.
    // (Buffered/stream loops pass their own messages through directly.)
    const bodyMessages = state.preparedMessages ?? await c.req.raw.clone().json().then((b: unknown) => {
      const body = b as { messages?: unknown; prompt?: unknown } | null;
      if (Array.isArray(body?.messages) && body.messages.length) return body.messages;
      if (typeof body?.prompt === "string" && body.prompt.trim()) return [{ role: "user", content: body.prompt }];
      return undefined;
    }).catch(() => undefined);
    return await localFallbackCompletion(c, degradedOpts(err), traceHeaders, bodyMessages);
  }
});
}
