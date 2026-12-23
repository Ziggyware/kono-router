import { providerCoolMs } from "../../engine/deadline.ts";
import { killCeilMs, killFloorMs } from "../../engine/deadline.ts";
import { registerUpstreamSilenceBudget, registerUpstreamStallHook } from "../../engine/dispatch/upstream.ts";
import type { StallHandler } from "../../engine/dispatch/read-idle.ts";
/** Chat hedged dispatch, tool-call guard/grading and degraded responses — see routes/dispatch/*.ts. */

import { recordHedgeLoss, recordTupleFailure } from "../../engine/learning.ts";
import { hedgeTopK } from "../../engine/provider-intel.ts";
import { governedTopK } from "../../engine/memory-governor.ts";
import { shapeFromDeltas, type ShapeVerdict } from "../../engine/dispatch/shape.ts";
import { resolveProviderById } from "../../engine/providers.ts";
import type { CompletionOptions, RoutingMode, ScoredCandidate, UpstreamStream } from "../../types.ts";
import { hedgePlan } from "../../math.ts";
import type { Span } from "../../trace.ts";
import { errText, logErr } from "../../util.ts";
import { classifyFailure, preferFailure } from "../../engine/dispatch/failure.ts";
import { logUnexpectedError } from "../../engine/error-diag.ts";

// ============================================================================
// 7b. ADAPTIVE HEDGED FIRST-TOKEN DISPATCH (ASCK v1 / TAIL-AT-SCALE)
// ============================================================================

// TTFT is modelled log-normal with a Kalman posterior mean/variance. hedgePlan()
// solves the survival-based stopping rule: with k spare endpoints, hedge at the
// (1 - θ0^(1/(1+η·ln(1+k)))) quantile; kill at the p99.9 predictive quantile.
// Attempts are hedged in parallel under the phase window (admit → widen →
// sweep); the policy bounds hedge delays and per-attempt kills. The phase
// machine (routes/chat/dispatch.ts) decides how many may be live.
export interface HedgePolicy {
  maxInflight: number;
  /** Launch window: the pipeline is filled to this many live attempts at
   *  once and refilled back to it on failure — never wider. The old burst
   *  flag filled maxInflight instantly ("every configured endpoint at
   *  once"); the window keeps the pipe full with only the top candidates
   *  while the conn gate bounds real sockets. Unset = maxInflight. */
  window?: number;
  tailProbability: number;
  hedgeMinMs: number;
  hedgeMaxMs: number;
  killFloorMs: number;
  killCeilMs: number;
  burst: boolean;
}



// Base per-mode hedge policy. The phase dispatch (routes/chat/dispatch.ts)
// always passes an explicit policy built from the Routing · Phases
// settings (SLO, sweep window, hedge bounds); this record is the fallback
// for direct hedgedDispatch callers (tests, tools).
export const HEDGE: Record<RoutingMode, HedgePolicy> = {
  fast: { maxInflight: 3, tailProbability: 0.20, hedgeMinMs: 400, hedgeMaxMs: 8_000, killFloorMs: 4_000, killCeilMs: 300_000, burst: false },
  code: { maxInflight: 2, tailProbability: 0.10, hedgeMinMs: 500, hedgeMaxMs: 8_000, killFloorMs: 25_000, killCeilMs: 300_000, burst: false },
  smart: { maxInflight: 2, tailProbability: 0.10, hedgeMinMs: 500, hedgeMaxMs: 8_000, killFloorMs: 25_000, killCeilMs: 300_000, burst: false },
  reasoning: { maxInflight: 2, tailProbability: 0.05, hedgeMinMs: 750, hedgeMaxMs: 8_000, killFloorMs: 90_000, killCeilMs: 300_000, burst: false },
};






// Endpoint-level cool-down: a provider whose endpoint just hard-failed
// (connection refused / timeout — not a per-model 401/404) is skipped in
// the pick while any un-cooled candidate remains, so one dead host cannot
// serialise its whole model list ahead of live providers. Expiry is
// short: the sweep guarantee still reaches cooled providers when nothing
// fresher is left. 0 disables cooling. The rule itself is registered in
// engine/operational-settings.ts; the value is read via the deadline
// authority (engine/deadline.ts providerCoolMs).




/** Portable AbortSignal.any: a phase window can be cut without killing the request. */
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
  /** One tuple pinned by the run layer (the model that just completed a
   *  tool round, or the last proven-good tuple from an earlier run in
   *  this process): attempted even if `tried` names it, and ordered
   *  before everything else. Tool rounds in one run pin the winner so
   *  round N+1 launches it immediately instead of re-walking the catalog. */
  preferTuple?: ScoredCandidate | null;
  /** Dynamic admission window (routing v2): the max number of attempts
   *  allowed live at once. Consulted fresh on every fill; lowering it
   *  only stops NEW launches — live attempts still settle or win. A
   *  0 return suspends admission entirely (the SLO-degrade phase). */
  admissionWindow?: () => number;
  onStall?: StallHandler;
  silenceBudgetMs?: number;
  /** Per-attempt lifecycle for the live provider stream rows. */
  onAttempt?: (event: HedgeAttemptEvent) => void;
  /** Test seam: replace provider resolution/execution. */
  execute?: (cand: ScoredCandidate, signal: AbortSignal) => Promise<UpstreamStream>;
  /** Test seam: observe hedge losers (default: scoreboard write). */
  onHedgeLoss?: (cand: ScoredCandidate) => void;
}

/** Intelligent next-candidate pick: the best-ranked candidate whose
 *  provider is free and not endpoint-cooled. A cooled provider (hard
 *  network failure moments ago) is only reached when no fresher
 *  candidate remains — the sweep guarantee is preserved because cooled
 *  candidates are deferred, never dropped. Exported for tests. */
export function pickNext(
  queue: readonly ScoredCandidate[],
  busy: ReadonlySet<string>,
  cooledUntil: ReadonlyMap<string, number>,
  now = Date.now(),
): number {
  let i = queue.findIndex((c) => !busy.has(c.providerId) && (cooledUntil.get(c.providerId) ?? 0) <= now);
  if (i < 0) i = queue.findIndex((c) => !busy.has(c.providerId));
  return i;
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
  // The caller (phase dispatch) always passes an explicit policy; HEDGE[mode]
  // is the fallback. Phase windows (not this policy) bound concurrency.
  const base = policyOverride ?? HEDGE[mode];
  const floor = killFloorMs(mode, base.killFloorMs);
  const policy = { ...base, killFloorMs: floor, killCeilMs: killCeilMs(mode, floor) };

  const preferId = hooks?.preferTuple?.tupleId;
  const pending = order
    .filter((c) => !tried.has(c.tupleId) || c.tupleId === preferId)
    .sort((a, b) => (a.tupleId === preferId ? -1 : b.tupleId === preferId ? 1 : 0))
    .slice(0, maxAttempts);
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
  const launchWindow = Math.min(policy.maxInflight, policy.window ?? policy.maxInflight);
  const topK = governedTopK(policy.burst ? launchWindow : Math.min(hedgeTopK(), policy.maxInflight));
  // Endpoint-level cool-down: providerId → cooled-until. A provider whose
  // endpoint hard-failed (refused/timeout) is deprioritised in the pick
  // while fresher candidates exist — one dead host must not serialise its
  // model list ahead of live providers.
  const providerCooledUntil = new Map<string, number>();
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
      // Exhaustion bookkeeping rides every failure (incl. phase-window
      // aborts): which providers were attempted, and which candidates
      // were never launched, so the caller knows whether a bench-reset
      // retry makes sense or an error must surface with the full list.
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
          const cause = ctrl.signal.aborted ? ctrl.signal.reason : err;
          // Programmer faults (e.g. undefined.replace) lose their stack
          // when flattened to errText below — dump it here, while the
          // original error, provider and model are all still known.
          logUnexpectedError("hedge attempt", cause, {
            mode, provider: cand.providerId, model: cand.modelId, tuple: cand.tupleId,
          });
          const kind = classifyFailure(cause).kind;
          emitAttempt(cand, "failed", kind);
          // Endpoint-level failures predict sibling failures on the same
          // host: cool the provider so the next pick prefers live ones.
          if ((kind === "upstream" || kind === "timeout") && providerCoolMs() > 0) {
            providerCooledUntil.set(cand.providerId, Date.now() + providerCoolMs());
          }
          attemptErrs.push({ tupleId: cand.tupleId, providerId: cand.providerId, modelId: cand.modelId, cause, tested_at: new Date().toISOString() });
          attempt.end("error", {
            outcome: /TIMEOUT/.test(errText(cause)) ? "timeout" : "failed",
            error: errText(cause).slice(0, 200),
          });
          recordTupleFailure(cand.tupleId, errText(cause)).catch(logErr);
          launch();
        });
    };

    const launch = () => {
      clearTimeout(hedgeTimer);
      if (settled) return;
      // Windowed fill: the pipeline opens launchWindow sockets at once (the
      // highest-ranked candidates) and refills back to the window as
      // attempts settle — the pipe stays full of the NEXT-BEST picks without
      // ever opening every configured endpoint at once. The full catalog is
      // still attempted: candidates not launched yet stay in `pending` and
      // are drained by the waves behind this call.
      const dynamicTarget = hooks?.admissionWindow?.();
      const target = dynamicTarget !== undefined
        ? Math.max(0, Math.round(dynamicTarget))
        : policy.burst
          ? launchWindow
          : launched === 0
            ? Math.min(topK, pending.length)
            : (live.size < policy.maxInflight ? live.size + 1 : live.size);
      while (live.size < target) {
        const i = pickNext(pending, busy, providerCooledUntil);
        if (i < 0) break;
        start(pending.splice(i, 1)[0]);
      }
      if (live.size === 0) {
        const failure = preferFailure(attemptErrs.map((a) => a.cause), new Error("No candidate produced a valid first token"));
        // Per-tuple failure kinds ride the aggregated error so the caller
        // can tell a rate-limited tuple (retryable on another server/model)
        // from one that failed auth/not_found — aggregate-only
        // classification mis-benched 429'd tuples as non-transient and
        // they were never re-tried.
        try {
          Object.defineProperty(failure, "tupleFailures", { value: attemptErrs, enumerable: false });
        } catch { /* aggregate error still usable without it */ }
        return fail(failure);
      }
      if (pending.length > 0) hedgeTimer = setTimeout(launch, hooks?.admissionWindow ? Math.min(hedgeDelay, 250) : hedgeDelay);
    };

    launch();
  });
}
