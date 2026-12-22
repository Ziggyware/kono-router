/** First-token tier escalation and bounded bench-reset retry policy. */
import { benchResetWaitsMs, tierBudgetMs } from "../../engine/deadline.ts";
import { dedupeWarn } from "../../engine/log-dedupe.ts";
import { classifyFailure, preferFailure } from "../../engine/dispatch/failure.ts";
import { logUnexpectedError } from "../../engine/error-diag.ts";
import {
  attemptsFromError,
  isRetryableElsewhere,
  ProvidersExhaustedError,
  providerExhaustionDeadlineMs,
  type ProviderAttempt,
} from "../../engine/dispatch/exhaustion.ts";
import { resetBenchedEndpoints } from "../../engine/learning.ts";
import { allSweepCandidates } from "../../engine/providers.ts";
import { preferKeyAccess } from "../../engine/ranking.ts";
import { keyAccessProviderIds } from "../../engine/key-pool.ts";
import { clamp as clampNum } from "../../math.ts";
import { errText } from "../../util.ts";
import type { CompletionOptions, RankOptions, RoutingMode, ScoredCandidate } from "../../types.ts";
import type { Span } from "../../trace.ts";
import type { ChatRequestState } from "./state.ts";
import { checkpointDue, saveRunCheckpoint } from "./checkpoint.ts";
import { hedgeAttemptPayload, nextAttemptId } from "./stream-attempt.ts";
import type { StallHandler } from "../../engine/dispatch/read-idle.ts";
import { ESCALATION_POLICY, SWEEP_POLICY, WIDE_POLICY, combineSignals, hedgedDispatch } from "../chat-dispatch.ts";
import type { Dispatched, HedgePolicy } from "../chat-dispatch.ts";

// Module-scope so it survives across REQUESTS in this process, not just
// rounds within one dispatch factory: the last tuple proven good anywhere
// in this process is launched first in later runs. The pin is dropped the
// moment that tuple fails again.
let processLastGoodTupleId: string | null = null;
export function lastGoodDispatchTupleId(): string | null { return processLastGoodTupleId; }

export function createChatDispatch({ mode, ranked, safeRanked, messages, completionOptions, master, tried, root, state }: {
  mode: RoutingMode; ranked: ScoredCandidate[];
  safeRanked: (mode: RoutingMode, options?: RankOptions) => Promise<ScoredCandidate[]>;
  messages: Array<{ role: string; content: unknown }>;
  completionOptions: CompletionOptions; master: AbortController; tried: Set<string>;
  root: Span; state: ChatRequestState;
}) {
const untried = (xs: ScoredCandidate[]) => xs.filter((cand) => !tried.has(cand.tupleId));
const dedupe = (xs: ScoredCandidate[]): ScoredCandidate[] => {
      const seen = new Set<string>();
      const out: ScoredCandidate[] = [];
      for (const x of xs) {
        if (seen.has(x.tupleId) || tried.has(x.tupleId)) continue;
        seen.add(x.tupleId);
        out.push(x);
      }
      return out;
    };
const tiers: Array<{
      label: string;
      cap: number;
      pool: () => Promise<ScoredCandidate[]>;
      allowRetried?: boolean;
      policy?: HedgePolicy;
      budgetMs: number;
    }> = [
      {
        label: "mode-ranked",
        cap: Math.round(clampNum(Number(Deno.env.get("MESH_RACE_TIER1_ATTEMPTS")) || 12, 1, 500)),
        pool: () => ranked.length ? Promise.resolve(ranked) : safeRanked(mode),
        budgetMs: tierBudgetMs(1, mode),
      },
      {
        label: "cross-lane-proven",
        cap: 256,
        policy: ESCALATION_POLICY,
        budgetMs: tierBudgetMs(2, mode),
        pool: async () => {
          const proven: RankOptions = { includeCoolingDown: true, verifiedOnly: true };
          const lanes: RoutingMode[] = ["fast", "smart", "code", "reasoning"];
          const ordered = [mode, ...lanes.filter((m) => m !== mode)];
          const parts: ScoredCandidate[] = [];
          for (const lane of ordered) parts.push(...await safeRanked(lane, proven));
          // Lane concatenation can strand keyless ahead of keyed
          // candidates from later lanes; re-apply the paid tier.
          return preferKeyAccess(dedupe(parts), keyAccessProviderIds());
        },
      },
      {
        label: "full-catalog",
        cap: 10_000,
        policy: WIDE_POLICY,
        budgetMs: tierBudgetMs(3, mode),
        pool: async () => untried(await safeRanked(mode, { unrestricted: true })),
      },
      {
        label: "exhaustive-endpoint-sweep",
        cap: 10_000,
        allowRetried: true,
        policy: SWEEP_POLICY,
        budgetMs: tierBudgetMs(4, mode),
        pool: async () => {
          try {
            // The sweep re-attempts tuples tried in earlier tiers — but
            // only those whose same-run failure was transient. A tuple
            // that failed with auth / safety / bad-request / context
            // errors will fail identically and is excluded, not retried.
            const all = await allSweepCandidates(mode);
            return all.filter((c) => !nonTransientFailed.has(c.tupleId));
          } catch (err) {
            dedupeWarn("sweep-pool", `[sweep] candidate build failed: ${errText(err)}`);
            return [];
          }
        },
      },
    ];
let stickyTupleId: string | null = null;
/** Same-run failure causes, tracked per tuple from each tier's aggregated
 * error. The tier error is the dominant kind across that tier's attempts,
 * so this is an approximation, not per-attempt truth — but it is enough to
 * separate "may work after a bench reset" from "will fail identically":
 * transient kinds (rate limit / timeout / upstream / provider refusal)
 * may be re-attempted once the benches lift; non-transient kinds (auth,
 * safety, bad request, context length, credits, WAF, not found) never
 * are. In particular the bench-reset retry below re-allows ONLY the
 * transient set — a wholesale tried.clear() let tier 2 re-pick same-run
 * failures and tier 4 re-attempt non-transient failures. */
const transientFailed = new Set<string>();
/** Every provider attempt this dispatch made, across tiers and waves —
 *  the exhaustion error names them all; no bare upstream error surfaces. */
const attemptLedger: ProviderAttempt[] = [];
const nonTransientFailed = new Set<string>();
const TRANSIENT_KINDS = new Set(["rate_limit", "timeout", "upstream", "provider_block"]);
const noteTierFailures = (attempted: Set<string>, before: Set<string>, e: unknown) => {
  const note = (tupleId: string, kind: string) => {
    if (kind === "aborted") return;
    const target = TRANSIENT_KINDS.has(kind) ? transientFailed : nonTransientFailed;
    const other = TRANSIENT_KINDS.has(kind) ? nonTransientFailed : transientFailed;
    target.add(tupleId);
    other.delete(tupleId);
  };
  // Per-tuple kinds from the hedge race (routes/dispatch/hedge.ts): a tuple
  // that 429'd stays transient even when the tier's dominant kind was auth —
  // the aggregate-only classification benched it as non-transient, so the
  // sweep and bench-reset retry never gave it (or a different model) a chance.
  const perTuple = (e as { tupleFailures?: Array<{ tupleId: string; cause: unknown }> } | null)?.tupleFailures;
  if (Array.isArray(perTuple) && perTuple.length) {
    for (const f of perTuple) note(f.tupleId, classifyFailure(f.cause).kind);
    return;
  }
  const kind = classifyFailure(e).kind;
  for (const id of attempted) if (!before.has(id)) note(id, kind);
};
// Stall hook: upstream silence past KONO_UPSTREAM_STALL_CHECKPOINT_MS
// checkpoints the run instead of killing it. The save runs under the
// run's live claim (state.runClaim): a claimless save would mint a fresh
// claim and fence out the chat loops' later saves as ambiguous. It is
// throttled to the 5s checkpoint interval; the stall trace event still
// fires on every interval. saveRunCheckpoint never throws, and the read
// loop swallows hook errors regardless, so a failed save cannot break
// the stream.
const onStall: StallHandler = async () => {
  if (!checkpointDue(state.lastCheckpointSavedAt)) return;
  const result = await saveRunCheckpoint({ ...state, claim: state.runClaim, budgetRemainingMs: Math.round(state.lifetime.remainingMs) });
  if (result.ok) state.lastCheckpointSavedAt = Date.now();
};
const dispatchOnce = async (): Promise<Dispatched> => {
      let err: unknown = null;
      const exhaustionDeadline = performance.now() + providerExhaustionDeadlineMs();
      for (const [i, tier] of tiers.entries()) {
        if (master.signal.aborted) throw master.signal.reason;
        let candidates: ScoredCandidate[] = [];
        let preferTuple: ScoredCandidate | null = null;
        try {
          const poolList = await state.lifetime.wait(() => tier.pool());
          master.signal.throwIfAborted();
          // Pin the proven path first: the winner of the previous tool
          // round (this run) or of the last proven-good run in this
          // process. Works for every mode — a pinned tuple launches
          // immediately instead of re-walking the dead catalog.
          const stickyId = stickyTupleId ?? processLastGoodTupleId;
          if (stickyId) {
            const si = poolList.findIndex((x) => x.tupleId === stickyId);
            if (si > 0) poolList.unshift(poolList.splice(si, 1)[0]);
          }
          candidates = poolList.slice(0, tier.cap);
          preferTuple = stickyId ? candidates.find((x) => x.tupleId === stickyId) ?? null : null;
        } catch (e) {
          logUnexpectedError("tier pool", e, { tier: i + 1, label: tier.label, mode });
          dedupeWarn(`tier-pool:${i + 1}`, `[race] tier ${i + 1} pool failed: ${errText(e)}`);
          continue;
        }
        if (candidates.length === 0) continue;
        // The sweep intentionally re-attempts tuples tried in earlier tiers
        // (transient errors + fresh protocol negotiation), tracked separately.
        const tierTried = tier.allowRetried ? new Set<string>() : tried;
        // Anytime control: every tier has a hard budget. When it expires only
        // THIS tier is cut (not the request), so escalation always progresses.
        // Per-attempt budget only: a tier budget bounds one tier's
        // first-token race (~10-30s), never the run. The run is bounded
        // solely by the shared wall budget (KONO_RUN_WALL_BUDGET_MS).
        // Per-wave budget timers are created in the wave loop below.
        state.routing = { ...state.routing, phase: "routing", mode, tier: i + 1, tierLabel: tier.label, tierBudgetMs: tier.budgetMs, tierStartedAt: performance.now(), candidates: candidates.length };
        const tierSpan = root.child("tier", { tier: i + 1, label: tier.label, candidates: candidates.length, budget_ms: tier.budgetMs });
        let tierTriedBefore = new Set<string>();
        try {
          // Silence budget: the lifetime's per-request value (mode-aware,
          // F3) rides HedgeHooks.silenceBudgetMs; hedge.ts registers it
          // per attempt signal so openUpstream forwards it to
          // readIdleBody instead of falling back to the env default.
          const hooks = {
            onStall,
            preferTuple,
            silenceBudgetMs: state.lifetime.silenceBudgetMs,
            // Live provider stream rows: queue attempt lifecycle events;
            // the SSE generator drains them into stream_attempt frames.
            onAttempt: (e: { tupleId: string; providerId: string; modelId: string; state: "running" | "failed" | "won" | "lost"; kind?: string }) => {
              state.streamAttemptIds ??= {};
              if (e.state === "running" || !state.streamAttemptIds[e.tupleId]) {
                state.streamAttemptIds[e.tupleId] = nextAttemptId(e.tupleId);
              }
              (state.streamAttemptEvents ??= []).push(hedgeAttemptPayload({
                attemptId: state.streamAttemptIds[e.tupleId],
                provider: e.providerId,
                model: e.modelId,
                tuple: e.tupleId,
                state: e.state === "won" ? "streaming" : e.state,
                round: state.streamRound ?? 0,
                descriptor: state.streamDescriptor ?? "chat",
                kind: e.kind,
              }));
              // Bound the queue: rows are display state, not a ledger.
              if (state.streamAttemptEvents.length > 512) state.streamAttemptEvents.splice(0, state.streamAttemptEvents.length - 512);
            },
          };
          tierTriedBefore = new Set(tierTried);
          // Exhaustive sweep waves: a tier budget expiring (or a wave
          // failing) never ends the search while sweep candidates remain
          // unlaunched. Waves repeat over the unattempted remainder until
          // every candidate was attempted, the exhaustion deadline hits,
          // or the client goes away. Earlier tiers are single waves —
          // the sweep behind them is the guarantee.
          let won: Dispatched | undefined;
          let waveErr: unknown = null;
          for (;;) {
            const remaining = tier.allowRetried
              ? candidates.filter((cand) => !tierTried.has(cand.tupleId))
              : candidates;
            if (!remaining.length) break;
            const waveCtrl = new AbortController();
            const waveSignal = combineSignals(master.signal, waveCtrl.signal);
            const waveDeadline = setTimeout(
              () => waveCtrl.abort(new Error(`TIER_BUDGET: ${tier.label} exceeded ${tier.budgetMs}ms`)),
              tier.budgetMs,
            );
            try {
              won = await hedgedDispatch(
                remaining, mode, messages, completionOptions, waveSignal,
                tierTried, tier.cap, tierSpan, tier.policy, hooks,
              );
              clearTimeout(waveDeadline);
              break;
            } catch (e) {
              clearTimeout(waveDeadline);
              waveErr = e;
              attemptLedger.push(...attemptsFromError(e, i + 1));
              noteTierFailures(tierTried, tierTriedBefore, e);
              tierTriedBefore = new Set(tierTried);
              if (!tier.allowRetried || master.signal.aborted) throw e;
              const left = candidates.filter((cand) => !tierTried.has(cand.tupleId));
              if (!left.length) throw e;
              if (performance.now() >= exhaustionDeadline) {
                throw new ProvidersExhaustedError(attemptLedger, {
                  deadlineHit: true,
                  untriedProviders: [...new Set(left.map((cand) => cand.providerId))],
                });
              }
              root.event("provider_exhaustion_wave", {
                tier: i + 1, label: tier.label, attempted: tierTried.size,
                remaining: left.length, error: errText(e).slice(0, 160),
              });
              if (state.routing) state.routing = { ...state.routing, phase: "tier-exhausted", lastFailure: { kind: classifyFailure(e).kind, message: `trying remaining providers (${left.length} candidates left)`, at: performance.now() } };
            }
          }
          if (!won) throw waveErr ?? new Error("All configured endpoints exhausted");
          if (tier.allowRetried) for (const id of tierTried) tried.add(id);
          tierSpan.end("ok", { winner: won.cand.tupleId, attempted: tierTried.size });
          if (state.routing) state.routing = { ...state.routing, phase: "streaming", winner: won.cand.tupleId, winnerProvider: won.cand.providerId };
          stickyTupleId = won.cand.tupleId;
          processLastGoodTupleId = won.cand.tupleId;
          return won;
        } catch (e) {
          if (tier.allowRetried) for (const id of tierTried) tried.add(id);
          if (!tier.allowRetried) attemptLedger.push(...attemptsFromError(e, i + 1));
          noteTierFailures(tierTried, tierTriedBefore, e);
          err = err ? preferFailure([err, e]) : e;
          state.lastErr = err;
          tierSpan.end("error", { attempted: tierTried.size, error: errText(e).slice(0, 200) });
          { const f = classifyFailure(e); if (state.routing) state.routing = { ...state.routing, phase: "tier-exhausted", lastFailure: { kind: f.kind, message: f.message.slice(0, 200), at: performance.now() } }; }
          // If exhaustion was caused by a code fault (undefined.replace
          // etc.), dump stack + per-tuple causes; the one-line log below
          // alone cannot say which provider/model/path threw.
          logUnexpectedError("tier exhausted", e, {
            tier: i + 1, label: tier.label, mode,
            candidates: candidates.length, attempted: tierTried.size,
          });
          dedupeWarn(`tier-exhausted:${i + 1}:${classifyFailure(e).kind}`, `[race] tier ${i + 1} (${tier.label}) exhausted: ${errText(e)}`);
          if (master.signal.aborted) break;
        }
      }
      if (master.signal.aborted) throw err ?? master.signal.reason;
      // The pinned tuple let us down (or never launched): stop preferring
      // it anywhere, including later runs in this process.
      if (stickyTupleId && attemptLedger.some((a) => a.tupleId === stickyTupleId)) {
        if (processLastGoodTupleId === stickyTupleId) processLastGoodTupleId = null;
        stickyTupleId = null;
      }
      // Every tier and sweep wave ran: this is the ONLY point an upstream
      // error may surface, as one structured exhaustion error naming
      // every provider tried and its failure class.
      throw new ProvidersExhaustedError(attemptLedger);
    };
const BENCH_RESET_WAITS_MS = benchResetWaitsMs();
const dispatch = async (): Promise<Dispatched> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await dispatchOnce();
        } catch (e) {
          if (master.signal.aborted || attempt >= BENCH_RESET_WAITS_MS.length) throw e;
          const text = errText(e);
          const failure = classifyFailure(e);
          // No failure kind is terminal here: auth / safety / context /
          // bad-request are properties of the providers already tried,
          // not of the ones a bench reset may reopen. The retry below
          // still only re-allows transient failures and throws the
          // structured exhaustion error when nothing can be re-allowed.
          if (!isRetryableElsewhere(e)) throw e;
          const rateLimited = failure.kind === "rate_limit" || /429|rate.?limit|too many requests/i.test(text);
          const catalogBenched = /All configured endpoints exhausted/i.test(text);
          const lifted = rateLimited || catalogBenched
            ? await state.lifetime.wait(() => resetBenchedEndpoints().catch(() => 0))
            : 0;
          if (lifted === 0 && (!rateLimited || attempt >= 1)) throw e;
          const waitMs = BENCH_RESET_WAITS_MS[attempt];
          // Bench-reset retry re-allows ONLY tuples whose same-run failure
          // was transient (rate limit / timeout / upstream / provider
          // refusal) — the ones the reset could actually have unbenched.
          // Never tried.clear(): wholesale clearing let tier 2 re-pick
          // same-run failures and tier 4 re-attempt non-transient
          // failures (auth / safety / bad request) that fail identically.
          // Non-transient failures stay in `tried` and stay excluded.
          // With nothing re-allowed, a retry would exhaust identically.
          let reallowed = 0;
          for (const id of transientFailed) if (tried.delete(id)) reallowed++;
          transientFailed.clear();
          if (reallowed === 0) throw e;
          root.event("bench_reset_retry", { attempt: attempt + 1, lifted, reallowed, wait_ms: waitMs, error: text.slice(0, 160) });
          if (state.routing) state.routing = { ...state.routing, phase: "bench-reset-retry", benchRetry: { attempt: attempt + 1, lifted, waitMs, at: performance.now() } };
          dedupeWarn("bench-reset", `[race] ${rateLimited ? "rate-limit wall" : "benched catalog"}: lifted ${lifted} bench(es); re-allowed ${reallowed} transient failure(s); retry ${attempt + 1}/${BENCH_RESET_WAITS_MS.length} in ${waitMs}ms`);
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(t);
              master.signal.removeEventListener("abort", done);
              resolve();
            };
            const t = setTimeout(done, waitMs);
            if (master.signal.aborted) done();
            else master.signal.addEventListener("abort", done, { once: true });
          });
          if (master.signal.aborted) throw e;
        }
      }
    };
  return dispatch;
}
