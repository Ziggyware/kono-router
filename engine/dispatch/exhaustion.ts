/**
 * Provider exhaustion: try ALL providers before returning any error.
 *
 * User directive (2026-12-13): "most importantly the system needs to try
 * ALL providers before returning any form of error". Every upstream
 * failure class is retryable somewhere else — a 429 is one host's quota,
 * an auth error is one dead key, a content-policy block is one provider's
 * filter, a context-length error is one model's window, a bad-request is
 * one wire dialect. None of them proves the next provider will fail.
 * The only truly terminal upstream-adjacent outcome is the client going
 * away (aborted). An error may surface only after the candidate list is
 * exhausted (every provider attempted) or the overall exhaustion
 * deadline is hit, and then it is ONE structured error naming every
 * provider tried and its failure class — never a bare upstream error.
 */
import { classifyFailure, type UpstreamFailureKind } from "./failure.ts";

export interface ProviderAttempt {
  providerId: string;
  tupleId: string;
  modelId?: string;
  kind: UpstreamFailureKind;
  status: number;
  /** ISO date/time this provider attempt was tested (failed). */
  tested_at: string;
  detail: string;
  tier?: number;
}

/** Overall bound on provider exhaustion for one dispatch. Generous by
 *  default (15 min, inside the 30 min run wall budget); env-tunable.
 *  Attempts are hedged/burst in parallel, so real exhaustion of ~100
 *  endpoints normally resolves in seconds — this only bounds the
 *  pathological all-hanging case. */
export const PROVIDER_EXHAUSTION_DEADLINE_MS = 900_000;
export function providerExhaustionDeadlineMs(
  readEnv: (name: string) => string | undefined = (n) => Deno.env.get(n),
): number {
  const raw = readEnv("KONO_PROVIDER_EXHAUSTION_MS");
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0
    ? Math.max(1_000, Math.min(1_800_000, Math.round(n)))
    : PROVIDER_EXHAUSTION_DEADLINE_MS;
}

/** True when another provider/model could plausibly succeed after this
 *  failure. Everything except a client abort qualifies: auth, credits,
 *  WAF, content policy, context length, bad request and not-found are
 *  all properties of the ONE provider/model/key that just failed. */
export function isRetryableElsewhere(e: unknown): boolean {
  return classifyFailure(e).kind !== "aborted";
}

export function attemptRecord(
  cand: { providerId: string; tupleId: string; modelId?: string },
  cause: unknown,
  tier?: number,
  testedAt?: string,
): ProviderAttempt {
  const f = classifyFailure(cause);
  return {
    providerId: cand.providerId,
    tupleId: cand.tupleId,
    ...(cand.modelId ? { modelId: cand.modelId } : {}),
    kind: f.kind,
    status: f.status,
    tested_at: testedAt && !Number.isNaN(Date.parse(testedAt)) ? testedAt : new Date().toISOString(),
    detail: (typeof f.detail === "string" ? f.detail : "").slice(0, 120),
    ...(tier !== undefined ? { tier } : {}),
  };
}

/** Per-tuple failures a hedged race attaches to its aggregate error. */
export function attemptsFromError(e: unknown, tier?: number): ProviderAttempt[] {
  const list = (e as { tupleFailures?: unknown } | null)?.tupleFailures;
  if (!Array.isArray(list)) return [];
  const out: ProviderAttempt[] = [];
  for (const item of list) {
    const t = item as { tupleId?: unknown; providerId?: unknown; modelId?: unknown; cause?: unknown; tested_at?: unknown };
    if (typeof t?.tupleId !== "string") continue;
    const providerId = typeof t.providerId === "string" && t.providerId
      ? t.providerId
      : t.tupleId.split("::")[0] || "unknown";
    out.push(attemptRecord(
      { providerId, tupleId: t.tupleId, modelId: typeof t.modelId === "string" ? t.modelId : undefined },
      t.cause,
      tier,
      typeof t.tested_at === "string" ? t.tested_at : undefined,
    ));
  }
  return out;
}

export function providersTried(attempts: ProviderAttempt[]): string[] {
  return [...new Set(attempts.map((a) => a.providerId))];
}

/** Compact per-provider failure summary: `provA (rate_limit), provB (auth ×3)`. */
export function summarizeAttempts(attempts: ProviderAttempt[]): string {
  const byProvider = new Map<string, Map<string, number>>();
  for (const a of attempts) {
    const kinds = byProvider.get(a.providerId) ?? new Map<string, number>();
    kinds.set(a.kind, (kinds.get(a.kind) ?? 0) + 1);
    byProvider.set(a.providerId, kinds);
  }
  return [...byProvider.entries()]
    .map(([provider, kinds]) =>
      `${provider} (${[...kinds.entries()].map(([k, n]) => n > 1 ? `${k} ×${n}` : k).join(", ")})`
    )
    .join("; ");
}

/** Every provider tested, one line each: provider/model, status
 *  (failure kind + HTTP status when known), and test date/time. */
export function formatAttempts(attempts: ProviderAttempt[]): string {
  return attempts.map((a) =>
    `- ${a.providerId}${a.modelId ? `/${a.modelId}` : ""}: ${a.kind}` +
    `${a.status ? ` (HTTP ${a.status})` : ""} — tested ${a.tested_at}`
  ).join("\n");
}

export class ProvidersExhaustedError extends Error {
  readonly code = "PROVIDERS_EXHAUSTED";
  readonly attempts: ProviderAttempt[];
  readonly deadlineHit: boolean;
  readonly untriedProviders: string[];
  constructor(attempts: ProviderAttempt[], opts: { deadlineHit?: boolean; untriedProviders?: string[] } = {}) {
    const bounded = attempts.length > 64 ? attempts.slice(0, 64) : attempts;
    const providers = providersTried(attempts);
    const untried = opts.untriedProviders ?? [];
    super(
      `PROVIDERS_EXHAUSTED: all ${providers.length} provider(s) tried (${attempts.length} attempt(s))` +
      `${opts.deadlineHit ? " before the exhaustion deadline" : ""} and every one failed — ` +
      `${bounded.length ? `Providers tested:\n${formatAttempts(bounded)}${attempts.length > bounded.length ? `\n... and ${attempts.length - bounded.length} more` : ""}` : "no attempt recorded"}` +
      `${untried.length ? `; not reached before deadline: ${untried.join(", ")}` : ""}`,
    );
    this.name = "ProvidersExhaustedError";
    this.attempts = bounded;
    this.deadlineHit = opts.deadlineHit ?? false;
    this.untriedProviders = untried;
  }
  get providers(): string[] {
    return providersTried(this.attempts);
  }
  toJSON() {
    return {
      code: this.code,
      message: this.message,
      attempts: this.attempts,
      providers_tried: this.providers,
      deadline_hit: this.deadlineHit,
      untried_providers: this.untriedProviders,
    };
  }
}

export function isProvidersExhausted(e: unknown): e is ProvidersExhaustedError {
  return e instanceof ProvidersExhaustedError ||
    (typeof e === "object" && e !== null && (e as { code?: unknown }).code === "PROVIDERS_EXHAUSTED" &&
      Array.isArray((e as { attempts?: unknown }).attempts));
}

/**
 * Generic exhaustion driver: attempt every candidate (in the given
 * health/latency/cost order) until one succeeds, the list is empty, or
 * the deadline passes. `tryOne` failures are recorded, never surfaced;
 * a client abort (kind aborted / signal aborted) stops immediately.
 * `skip` marks candidates a circuit breaker proved down this minute —
 * they are deferred to one final sweep if everything else failed,
 * never dropped.
 */
export async function runExhaustive<T, C extends { providerId: string; tupleId: string; modelId?: string }>(
  candidates: C[],
  tryOne: (cand: C) => Promise<T>,
  opts: {
    deadlineMs?: number;
    signal?: AbortSignal;
    skip?: (cand: C) => boolean;
    onAttempt?: (attempt: ProviderAttempt, cand: C) => void;
    now?: () => number;
  } = {},
): Promise<T> {
  const now = opts.now ?? (() => performance.now());
  const deadline = now() + (opts.deadlineMs ?? providerExhaustionDeadlineMs());
  const attempts: ProviderAttempt[] = [];
  const deferred: C[] = [];
  const queue: C[] = [];
  for (const cand of candidates) (opts.skip?.(cand) ? deferred : queue).push(cand);
  let finalSweep = false;
  for (;;) {
    while (queue.length) {
      if (opts.signal?.aborted) throw opts.signal.reason;
      if (now() >= deadline) {
        throw new ProvidersExhaustedError(attempts, {
          deadlineHit: true,
          untriedProviders: [...new Set([...queue, ...deferred].map((c) => c.providerId))],
        });
      }
      const cand = queue.shift()!;
      try {
        return await tryOne(cand);
      } catch (e) {
        if (opts.signal?.aborted) throw opts.signal.reason;
        if (!isRetryableElsewhere(e)) throw e;
        const record = attemptRecord(cand, e);
        attempts.push(record);
        opts.onAttempt?.(record, cand);
      }
    }
    if (!finalSweep && deferred.length) {
      // Circuit-breaker skips get their final sweep: proven-down this
      // minute is not proven-down forever, and no error may surface
      // while an untried provider remains.
      finalSweep = true;
      queue.push(...deferred.splice(0));
      continue;
    }
    break;
  }
  throw new ProvidersExhaustedError(attempts);
}
