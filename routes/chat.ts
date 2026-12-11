/** POST /v1/chat/completions — thin orchestrator over routes/chat/{setup,buffered,stream,idle}.ts. */
import { ChatLifetime } from "./chat/lifetime.ts";
import { chatEventBody, requestError } from "./chat/idle.ts";
import { DEFAULT_MODEL_ID } from "../constants.ts";
import { startTrace } from "../trace.ts";
import { errText, strictErrors } from "../util.ts";
import { sanitizeUpstreamError } from "../engine/dispatch.ts";
import { SSE_HEADERS, honoApp } from "../state.ts";
import { degradedCompletion } from "./chat-dispatch.ts";
import type { DegradedOpts } from "./chat-dispatch.ts";
import { idleBuffered, idleMs, keepalive, HEARTBEAT_MS } from "./chat/idle.ts";
import { prepareChatSetup } from "./chat/setup.ts";
import { runBufferedChat } from "./chat/buffered.ts";
import { streamChatSse } from "./chat/stream.ts";
import type { ChatRequestState } from "./chat/state.ts";

export type { ToolRoundOutcome, ToolCallVerdict } from "./chat-dispatch.ts";
export { HEARTBEAT_MS, idleMs, keepalive, idleBuffered };

export function registerChat() {
honoApp.post("/v1/chat/completions", async (c) => {
  const lifetime = new ChatLifetime(c.req.raw.signal);
  const completionId = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const tried = new Set<string>();
  const root = startTrace("chat.completions", {}, c.req.header("traceparent"));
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
  });
  const endDegraded = (err: unknown) => {
    console.error(`[chat] exhausted all tiers (${tried.size} attempts across ${state.endpointsAvailable} endpoints):`, errText(err));
    root.end("error", { degraded: true, attempts: tried.size, error: errText(err).slice(0, 300) });
  };
  const state: ChatRequestState = {
    completionId, created, tried, root, traceHeaders,
    reqModel: DEFAULT_MODEL_ID, wantsStream: false, endpointsAvailable: 0, lastErr: null, lifetime,
    degradedOpts, endDegraded,
  };

  try {
    const setup = await lifetime.wait(() => prepareChatSetup(c, root, state));
    if (!state.wantsStream) return await runBufferedChat(setup, state, c);
    const routingSnapshot = () => {
      const r = state.routing;
      if (!r) return null;
      const now = performance.now();
      return {
        phase: r.phase, mode: r.mode ?? null, tier: r.tier ?? null, tier_label: r.tierLabel ?? null,
        tier_budget_ms: r.tierBudgetMs ?? null,
        tier_elapsed_ms: r.tierStartedAt !== undefined ? Math.round(now - r.tierStartedAt) : null,
        tier_remaining_ms: r.tierStartedAt !== undefined && r.tierBudgetMs !== undefined ? Math.max(0, Math.round(r.tierBudgetMs - (now - r.tierStartedAt))) : null,
        candidates: r.candidates ?? null, winner: r.winner ?? null,
        last_failure: r.lastFailure ? { kind: r.lastFailure.kind, message: sanitizeUpstreamError(r.lastFailure.message, 200), elapsed_ago_ms: Math.round(now - r.lastFailure.at) } : null,
        bench_retry: r.benchRetry ? { attempt: r.benchRetry.attempt, lifted: r.benchRetry.lifted, wait_ms: r.benchRetry.waitMs, elapsed_ago_ms: Math.round(now - r.benchRetry.at) } : null,
      };
    };
    return new Response(chatEventBody(keepalive(streamChatSse(setup, state, c), idleMs(), lifetime, () => `data: ${JSON.stringify({ choices: [], kono: { type: "deadlines", global_remaining_ms: Math.round(lifetime.remainingMs), attempts: tried.size, routing: routingSnapshot(), read_idle: state.readStatus?.() ?? null } })}\n\n`), lifetime), {
      headers: { ...SSE_HEADERS, ...traceHeaders, "X-Kono-Endpoints": String(state.endpointsAvailable) },
    });
  } catch (err: unknown) {
    const interrupted = lifetime.signal.aborted;
    lifetime.abort(err);
    lifetime.dispose();
    endDegraded(err);
    if (interrupted) return c.json(requestError(lifetime.signal), String(lifetime.signal.reason).includes("TIMEOUT") ? 504 : 408, traceHeaders);
    // Opt-out for operators who prefer the legacy hard failure while debugging.
    if (strictErrors()) {
      return c.json({ error: { message: sanitizeUpstreamError(errText(err), 500) } }, 502, traceHeaders);
    }
    return degradedCompletion(c, degradedOpts(err), traceHeaders);
  }
});
}
