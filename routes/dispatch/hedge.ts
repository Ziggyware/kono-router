import { registerOperational } from "../../engine/operational-settings.ts";
import { hedgeDelayMs, killCeilMs, killFloorMs } from "../../engine/deadline.ts";
import { registerUpstreamSilenceBudget, registerUpstreamStallHook } from "../../engine/dispatch/upstream.ts";
import type { StallHandler } from "../../engine/dispatch/read-idle.ts";
/** Chat hedged dispatch, tool-call guard/grading and degraded responses — see routes/dispatch/*.ts. */

import { recordHedgeLoss, recordTupleFailure } from "../../engine/learning.ts";
import { hedgeTopK } from "../../engine/provider-intel.ts";
import { governedTopK, memoryLevel } from "../../engine/memory-governor.ts";
import { shapeFromDeltas, type ShapeVerdict } from "../../engine/dispatch/shape.ts";
import { resolveProviderById } from "../../engine/providers.ts";
import type { CompletionOptions, RoutingMode, ScoredCandidate, UpstreamStream } from "../../types.ts";
import { hedgePlan } from "../../math.ts";
import type { Span } from "../../trace.ts";
import { errText, logErr } from "../../util.ts";
import { classifyFailure, preferFailure } from "../../engine/dispatch/failure.ts";

// ============================================================================
// 7b. ADAPTIVE HEDGED FIRST-TOKEN DISPATCH (ASCK v1 / TAIL-AT-SCALE)
// ============================================================================

// TTFT is modelled log-normal with a Kalman posterior mean/variance. hedgePlan()
// solves the survival-based stopping rule: with k spare endpoints, hedge at the
// (1 - θ0^(1/(1+η·ln(1+k)))) quantile; kill at the p99.9 predictive quantile.
// Tiers 1-3 are staggered hedges; tier 4 (exhaustive sweep) bursts every
// configured endpoint at once with a short, bounded first-token deadline.
export interface HedgePolicy {
  maxInflight: number;
  tailProbability: number;
  hedgeMinMs: number;
  hedgeMaxMs: number;
  killFloorMs: number;
  killCeilMs: number;
  burst: boolean;
}



// Paced fan-out (429 reduction): narrower inflight caps and longer
// minimum stagger between launches. Try-all is unchanged — every
// candidate is still attempted across waves/tiers before any error;
// only how many provider requests are in flight at once shrank.
export const HEDGE: Record<RoutingMode, HedgePolicy> = {
  fast: { maxInflight: 3, tailProbability: 0.20, hedgeMinMs: 400, hedgeMaxMs: 8_000, killFloorMs: 4_000, killCeilMs: 300_000, burst: false },
  code: { maxInflight: 2, tailProbability: 0.10, hedgeMinMs: 750, hedgeMaxMs: 8_000, killFloorMs: 25_000, killCeilMs: 300_000, burst: false },
  smart: { maxInflight: 2, tailProbability: 0.10, hedgeMinMs: 750, hedgeMaxMs: 8_000, killFloorMs: 25_000, killCeilMs: 300_000, burst: false },
  reasoning: { maxInflight: 2, tailProbability: 0.05, hedgeMinMs: 1_000, hedgeMaxMs: 8_000, killFloorMs: 90_000, killCeilMs: 300_000, burst: false },
};



// Tier 2: widen across lanes with more concurrency and a tighter deadline.
export const ESCALATION_POLICY: HedgePolicy = {
  maxInflight: 3,
  tailProbability: 0.25,
  hedgeMinMs: 600,
  hedgeMaxMs: 3_000,
  killFloorMs: 10_000,
  killCeilMs: 30_000,
  burst: false,
};



// Tier 3: burst the whole catalog with a hard, short first-token deadline.
export const WIDE_POLICY: HedgePolicy = {
  maxInflight: 4,
  tailProbability: 0.35,
  hedgeMinMs: 500,
  hedgeMaxMs: 1_500,
  killFloorMs: 8_000,
  killCeilMs: 20_000,
  burst: true,
};



// Tier 4: every configured endpoint at once; bounded so an outage resolves
// into a graceful degraded answer in seconds, not minutes.
export const SWEEP_POLICY: HedgePolicy = {
  maxInflight: 4,
  tailProbability: 0.45,
  hedgeMinMs: 400,
  hedgeMaxMs: 1_000,
  killFloorMs: 6_000,
  killCeilMs: 30_000,
  burst: true,
};



// Keep tier/mode dependencies together; ceilings remain bounded by existing caps.
for (const mode of ["fast", "smart", "code", "reasoning"] as const) {
  for (const [tier, base] of [[1,HEDGE[mode]],[2,ESCALATION_POLICY],[3,WIDE_POLICY],[4,SWEEP_POLICY]] as const) {
    for (const bound of ["MIN", "MAX"] as const) registerOperational({
      name: `KONO_CHAT_HEDGE_TIER${tier}_${mode.toUpperCase()}_${bound}_MS`,
      label: `Tier ${tier} hedge ${bound === "MIN" ? "minimum" : "maximum"} delay`, group: mode.toUpperCase(),
      description: `Bound on adaptive delay before launching another parallel candidate in tier ${tier}. Smaller values spend more provider requests to reduce tail latency. Minimum must not exceed maximum; tier/global budgets and concurrency limits remain authoritative.`,
      default: bound === "MIN" ? base.hedgeMinMs : base.hedgeMaxMs, min: 1, max: 8000, unit: "ms",
      dependsOn: [`KONO_CHAT_HEDGE_TIER${tier}_${mode.toUpperCase()}_${bound === "MIN" ? "MAX" : "MIN"}_MS`, `KONO_CHAT_TIER${tier}_${mode.toUpperCase()}_MS`],
    });
  }
}

/** Portable AbortSignal.any: a tier can be cut without killing the request. */
export function combineSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  return AbortSignal.any([a, b]);
}



export interface Dispatched {
  cand: ScoredCandidate;
  up: UpstreamStream;
  /** Shape verdict of the winner's first tokens (scoreboard evidence). */
  shape?: ShapeVerdict;
}



/** Per-request hooks forwarded to each attempt's upstream open:
 *  the stall checkpoint hook and the lifetime's silence budget
 *  (both keyed by attempt signal in engine/dispatch/upstream.ts). */
export interface HedgeAttemptEvent {
  tupleId: string;
  providerId: string;
  modelId: string;
  state: "running" | "failed" | "won" | "lost";
  kind?: string;
}

export interface HedgeHooks {
  onStall?: StallHandler;
  silenceBudgetMs?: number;
  /** Per-attempt lifecycle for the live provider stream rows. */
  onAttempt?: (event: HedgeAttemptEvent) => void;
  /** Test seam: replace provider resolution/execution. */
  execute?: (cand: ScoredCandidate, signal: AbortSignal) => Promise<UpstreamStream>;
  /** Test seam: observe hedge losers (default: scoreboard write). */
  onHedgeLoss?: (cand: ScoredCandidate) => void;
}

export async function hedgedDispatch(
  order: ScoredCandidate[],
  mode: RoutingMode,
  messages: Array<{ role: string; content: unknown }>,
  options: CompletionOptions,
  master: AbortSignal,
  tried: Set<string>,
  maxAttempts: number,
  span: Span,
  policyOverride?: HedgePolicy,
  hooks?: HedgeHooks,
): Promise<Dispatched> {
  const base = policyOverride ?? HEDGE[mode];
  const floor = killFloorMs(mode, base.killFloorMs);
  const tier = policyOverride === ESCALATION_POLICY ? 2 : policyOverride === WIDE_POLICY ? 3 : policyOverride === SWEEP_POLICY ? 4 : 1;
  const customPolicy = policyOverride && ![ESCALATION_POLICY, WIDE_POLICY, SWEEP_POLICY, HEDGE[mode]].includes(policyOverride);
  const hedgeMinMs = customPolicy ? base.hedgeMinMs : hedgeDelayMs(tier, mode, "MIN");
  const policy = { ...base, hedgeMinMs, hedgeMaxMs: Math.max(hedgeMinMs, customPolicy ? base.hedgeMaxMs : hedgeDelayMs(tier, mode, "MAX")), killFloorMs: floor, killCeilMs: killCeilMs(mode, floor) };

  const pending = order.filter((c) => !tried.has(c.tupleId)).slice(0, maxAttempts);
  // One in-flight attempt per provider: forces provider diversity and avoids self-inflicted 429s.
  const busy = new Set<string>();
  const live = new Map<AbortController, ScoredCandidate>();
  const emitAttempt = (cand: ScoredCandidate, state: HedgeAttemptEvent["state"], kind?: string) => {
    try { hooks?.onAttempt?.({ tupleId: cand.tupleId, providerId: cand.providerId, modelId: cand.modelId, state, kind }); } catch { /* display only */ }
  };
  // Fast locate: race the top-K intel-scored candidates in parallel
  // (KONO_HEDGE_TOP_K, default 2); first correct-shape token wins.
  // Later waves keep the staggered hedge; exhaustion is unchanged —
  // hedging reorders launches, it never truncates the candidate list.
  const lvl = memoryLevel();
  const effectiveMaxInflight = lvl === "critical" ? 1 : lvl === "shed" ? Math.min(policy.maxInflight, 2) : policy.maxInflight;
  const topK = governedTopK(policy.burst ? effectiveMaxInflight : Math.min(hedgeTopK(), effectiveMaxInflight));
  let launched = 0;
  const attemptErrs: Array<{ tupleId: string; providerId: string; modelId: string; cause: unknown; tested_at: string }> = [];
  let settled = false;
  let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
  let hedgeDelay = policy.hedgeMinMs;

  return await new Promise<Dispatched>((resolve, reject) => {
    const onAbort = () => fail(master.reason);
    const fail = (e: unknown) => {
      if (settled) return;
      settled = true;
      // Exhaustion bookkeeping rides every failure (incl. tier-budget
      // aborts): which providers were attempted, and which candidates
      // were never launched, so the caller can run another wave instead
      // of surfacing an error while untried providers remain.
      try {
        const err = e as { tupleFailures?: unknown; untriedTuples?: unknown };
        if (err && typeof err === "object") {
          if (!Array.isArray(err.tupleFailures)) Object.defineProperty(err, "tupleFailures", { value: attemptErrs, enumerable: false });
          Object.defineProperty(err, "untriedTuples", { value: pending.map((c) => c.tupleId), enumerable: false });
        }
      } catch { /* aggregate error still usable without it */ }
      master.removeEventListener("abort", onAbort);
      clearTimeout(hedgeTimer);
      for (const [ctrl, c] of live) {
        emitAttempt(c, "lost", "aborted");
        ctrl.abort(new Error("HEDGE_LOST"));
      }
      live.clear();
      reject(e);
    };
    master.addEventListener("abort", onAbort, { once: true });
    if (master.aborted) { fail(master.reason); return; }

    const start = (cand: ScoredCandidate) => {
      tried.add(cand.tupleId);
      const ctrl = new AbortController();
      const onMaster = () => ctrl.abort(master.reason);
      master.addEventListener("abort", onMaster, { once: true });
      live.set(ctrl, cand);
      launched++;
      busy.add(cand.providerId);
      emitAttempt(cand, "running");

      const plan = hedgePlan({
        mu: cand.logTtftMu,
        sigma: cand.logTtftSigma,
        tailProbability: policy.tailProbability,
        alternatives: pending.length,
        minMs: policy.hedgeMinMs,
        maxMs: policy.hedgeMaxMs,
        killFloorMs: policy.killFloorMs,
        killCeilMs: policy.killCeilMs,
      });
      // Waiting past the best pending alternative's median TTFT is dominated: hedge then.
      let altMedianMs = Number.POSITIVE_INFINITY;
      for (const p of pending) {
        const median = Math.exp(p.logTtftMu);
        if (median < altMedianMs) altMedianMs = median;
      }
      hedgeDelay = Math.max(policy.hedgeMinMs, Math.min(plan.hedgeMs, altMedianMs));
      const killMs = plan.killMs;
      // Per-attempt budget only: this killer bounds ONE provider's
      // first-token wait, never the run. The run is bounded solely by the
      // shared wall budget (KONO_RUN_WALL_BUDGET_MS); a slow provider is
      // replaced by the next candidate, not by killing the run.
      const killer = setTimeout(() => ctrl.abort(new Error(`TIMEOUT_FIRST_TOKEN: ${killMs}ms`)), killMs);
      // The stall hook is keyed by this attempt's signal identity: it is
      // the only object that flows untouched into openUpstream, so the
      // chat layer's checkpoint hook reaches the read loop without any
      // provider file changing. Unregistered when the attempt settles.
      const unregisterStallHook = hooks?.onStall ? registerUpstreamStallHook(ctrl.signal, hooks.onStall) : undefined;
      const unregisterSilenceBudget = hooks?.silenceBudgetMs !== undefined
        ? registerUpstreamSilenceBudget(ctrl.signal, hooks.silenceBudgetMs) : undefined;
      ctrl.signal.addEventListener("abort", () => {
        clearTimeout(killer);
        unregisterStallHook?.();
        unregisterSilenceBudget?.();
        master.removeEventListener("abort", onMaster);
      }, { once: true });
      const attempt = span.child("attempt", {
        tuple: cand.tupleId,
        provider: cand.providerId,
        model: cand.modelId,
        hedge_ms: Math.round(hedgeDelay),
        kill_ms: Math.round(killMs),
        p50_ms: Math.round(Math.exp(cand.logTtftMu)),
        reliability: cand.reliabilityDraw,
      });

      attempt.run(() =>
        hooks?.execute
          ? hooks.execute(cand, ctrl.signal)
          : resolveProviderById(cand.providerId).then((p) => {
            if (!p || !p.isConfigured()) throw new Error(`Provider missing or unconfigured: ${cand.providerId}`);
            return p.executeCompletion(cand.modelId, messages, ctrl.signal, options);
          })
      )
        .then((up) => {
          clearTimeout(killer);
          busy.delete(cand.providerId);
          if (settled) {
            attempt.end("unset", { outcome: "late", ttft_ms: up.ttftMs });
            emitAttempt(cand, "lost", "aborted");
            ctrl.abort(new Error("HEDGE_LOST"));
            // Free the loser's buffers now: close its tail generator so
            // the upstream body reader is cancelled, not left draining.
            void up.tail.return(undefined as never).catch(() => {});
            up.head.length = 0;
            live.delete(ctrl);
            master.removeEventListener("abort", onMaster);
            return;
          }
          settled = true;
          master.removeEventListener("abort", onAbort);
          const shape = shapeFromDeltas(up.head);
          attempt.end("ok", { outcome: "won", ttft_ms: up.ttftMs, shape: shape.shape });
          emitAttempt(cand, "won");
          clearTimeout(hedgeTimer);
          for (const [other, loser] of live) {
            if (other === ctrl) continue;
            emitAttempt(loser, "lost", "aborted");
            other.abort(new Error("HEDGE_LOST"));
            // Losers are scored (latency evidence), not failed.
            if (hooks?.onHedgeLoss) hooks.onHedgeLoss(loser);
            else recordHedgeLoss(loser.tupleId).catch(logErr);
          }
          live.clear();
          resolve({ cand, up, shape });
        }, (err) => {
          clearTimeout(killer);
          master.removeEventListener("abort", onMaster);
          live.delete(ctrl);
          busy.delete(cand.providerId);
          if (settled || master.aborted) {
            attempt.end("unset", { outcome: "cancelled" });
            emitAttempt(cand, "lost", "aborted");
            return;
          }
          try {
            const rawCause = ctrl.signal.aborted ? (ctrl.signal.reason ?? err) : err;
            const cause = rawCause instanceof Error ? rawCause : new Error(errText(rawCause) || "UPSTREAM_FAILED");
            const classified = classifyFailure(cause);
            const isClientAbort = classified.kind === "aborted" || /CLIENT_DISCONNECTED|HEDGE_LOST/i.test(cause.message);
            const detail = typeof classified.detail === "string" ? classified.detail : cause.message;
            const compactCause = Object.assign(new Error((detail || "UPSTREAM_FAILED").slice(0, 240)), { status: classified.status, kind: isClientAbort ? "aborted" : classified.kind });
            emitAttempt(cand, "failed", isClientAbort ? "aborted" : classified.kind);
            attemptErrs.push({ tupleId: cand.tupleId, providerId: cand.providerId, modelId: cand.modelId, cause: compactCause, tested_at: new Date().toISOString() });
            attempt.end("error", {
              outcome: isClientAbort ? "cancelled" : /TIMEOUT/.test(errText(cause)) ? "timeout" : "failed",
              error: errText(cause).slice(0, 200),
            });
            if (!isClientAbort) {
              recordTupleFailure(cand.tupleId, errText(cause)).catch(logErr);
            }
            launch();
          } catch (innerErr) {
            fail(innerErr);
          }
        });
    };

    const launch = () => {
      clearTimeout(hedgeTimer);
      if (settled) return;
      // Burst mode fills the whole pipeline immediately: every configured
      // endpoint is attempted rather than only the head of the ranking.
      const target = policy.burst
        ? policy.maxInflight
        : launched === 0
          ? Math.min(topK, pending.length)
          : (live.size < policy.maxInflight ? live.size + 1 : live.size);
      while (live.size < target) {
        const i = pending.findIndex((c) => !busy.has(c.providerId));
        if (i < 0) break;
        start(pending.splice(i, 1)[0]);
      }
      if (live.size === 0) {
        const failure = preferFailure(attemptErrs.map((a) => a.cause), new Error("No candidate produced a valid first token"));
        // Per-tuple failure kinds ride the aggregated error so tier logic
        // can tell a rate-limited tuple (retryable on another server/model)
        // from one that failed auth/not_found in the same tier — classifying
        // the whole tier by its dominant kind mis-benched 429'd tuples as
        // non-transient and they were never re-tried.
        try {
          Object.defineProperty(failure, "tupleFailures", { value: attemptErrs, enumerable: false });
        } catch { /* aggregate error still usable without it */ }
        return fail(failure);
      }
      if (pending.length > 0) hedgeTimer = setTimeout(launch, hedgeDelay);
    };

    launch();
  });
}
