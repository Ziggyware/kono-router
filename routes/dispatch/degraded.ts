import { classifyFailure, failureAdvice, sanitizeUpstreamError } from "../../engine/dispatch.ts";
import { SSE_HEADERS } from "../../state.ts";
import type { Context } from "hono";
import { formatAttempts, type ProviderAttempt } from "../../engine/dispatch/exhaustion.ts";

/** Dominant failure class across every provider attempted — the
 *  aggregate exhaustion message itself classifies as generic upstream,
 *  which would mislabel a moderation/rate-limit/wrong-shape wall. */
function dominantKind(lastErr: string, providerAttempts?: ProviderAttempt[]): string {
  if (providerAttempts?.length) {
    const counts = new Map<string, number>();
    for (const a of providerAttempts) counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
    return [...counts.entries()].sort((x, y) => y[1] - x[1])[0][0];
  }
  return classifyFailure(lastErr).kind;
}

export function degradationMessage(
  attempts: number,
  endpoints: number,
  lastErr: string,
  providerAttempts?: ProviderAttempt[],
): string {
  const f = { ...classifyFailure(lastErr), kind: dominantKind(lastErr, providerAttempts) as ReturnType<typeof classifyFailure>["kind"] };
  const cleanErr = sanitizeUpstreamError(lastErr, 200);
  const tail = cleanErr ? ` Cause: ${cleanErr}.` : "";
  const tried = providerAttempts?.length
    ? `\nProviders tested (${providerAttempts.length}):\n${formatAttempts(providerAttempts)}`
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
  const kind = dominantKind(o.lastErr, o.providerAttempts);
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
    failure_kind: kind,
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
