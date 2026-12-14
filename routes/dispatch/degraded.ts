import { classifyFailure, failureAdvice, sanitizeUpstreamError } from "../../engine/dispatch.ts";
import { SSE_HEADERS } from "../../state.ts";
import type { Context } from "hono";
import { summarizeAttempts, type ProviderAttempt } from "../../engine/dispatch/exhaustion.ts";

export function degradationMessage(
  attempts: number,
  endpoints: number,
  lastErr: string,
  providerAttempts?: ProviderAttempt[],
): string {
  const f = classifyFailure(lastErr);
  const cleanErr = sanitizeUpstreamError(lastErr, 200);
  const tail = cleanErr ? ` Cause: ${cleanErr}.` : "";
  const tried = providerAttempts?.length
    ? ` Providers tried: ${summarizeAttempts(providerAttempts)}.`
    : "";
  return `[kono-router] Every provider was tried and none returned a valid completion for this request ` +
    `(${attempts} dispatch attempts across ${endpoints} configured endpoints).${tail}${tried} ` +
    `${failureAdvice(f)} Live coverage: GET /health.`;
}



export interface DegradedOpts {
  id: string;
  created: number;
  requestedModel: string;
  attempts: number;
  endpoints: number;
  lastErr: string;
  stream: boolean;
  traceId: string;
  /** Every provider attempted before this error surfaced, when known. */
  providerAttempts?: ProviderAttempt[];
  deadlineHit?: boolean;
}



export function degradedMeta(o: DegradedOpts) {
  const f = classifyFailure(o.lastErr);
  return {
    degraded: true,
    endpoints_available: o.endpoints,
    endpoints_attempted: o.attempts,
    attempts: o.attempts,
    requested_model: o.requestedModel,
    reason: "all_upstreams_failed",
    exhausted: true,
    ...(o.providerAttempts?.length
      ? {
        providers_tried: [...new Set(o.providerAttempts.map((a) => a.providerId))],
        provider_attempts: o.providerAttempts,
      }
      : {}),
    ...(o.deadlineHit ? { deadline_hit: true } : {}),
    failure_kind: f.kind,
    ...(f.retryAfterSec !== undefined ? { retry_after_sec: f.retryAfterSec } : {}),
    trace_id: o.traceId,
  };
}



/** The degraded answer as SSE frames; also emitted in-band once a stream's headers are out. */
export function degradedSse(o: DegradedOpts): string {
  const meta = degradedMeta(o);
  const frame = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({
      id: o.id,
      object: "chat.completion.chunk",
      created: o.created,
      model: o.requestedModel,
      provider: "kono-router",
      kono: meta,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return frame({ role: "assistant" }, null) +
    frame({ content: degradationMessage(o.attempts, o.endpoints, o.lastErr, o.providerAttempts) }, null) +
    frame({}, "stop") +
    "data: [DONE]\n\n";
}



export function degradedCompletion(c: Context, o: DegradedOpts, headers: Record<string, string>): Response {
  if (o.stream) return new Response(degradedSse(o), { status: 200, headers: { ...SSE_HEADERS, ...headers, "X-Kono-Degraded": "1" } });
  return c.json({
    id: o.id,
    object: "chat.completion",
    created: o.created,
    model: o.requestedModel,
    provider: "kono-router",
    kono: degradedMeta(o),
    choices: [{
      index: 0,
      message: { role: "assistant", content: degradationMessage(o.attempts, o.endpoints, o.lastErr, o.providerAttempts) },
      finish_reason: "stop",
    }],
  }, 200, { ...headers, "X-Kono-Degraded": "1" });
}
