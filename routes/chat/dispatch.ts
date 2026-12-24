/** First-token phase dispatch and bounded bench-reset retry policy.
 *
 * Routing model: one first-token SLO clock with three admission phases
 * (admit → widen → sweep) and a degrade terminal — no staircase.
 * Deadlines are per-attempt bounds and the run is bounded solely by the
 * shared wall budget (KONO_RUN_WALL_BUDGET_MS). All knobs live in
 * engine/deadline.ts and engine/operational-settings.ts, the single
 * deadline authority + settings registry. */
import { benchResetWaitsMs, hedgeMaxMs, hedgeMinMs, phaseAdmitMs, phaseWidenMs, phaseWidenWidth, phaseWindowAt, sweepWindow, ttftSloMs } from "../../engine/deadline.ts";
import type { RoutingPhase } from "../../engine/deadline.ts";
import { hedgeTopK } from "../../engine/provider-intel.ts";
import { dedupeWarn } from "../../engine/log-dedupe.ts";
import { classifyFailure } from "../../engine/dispatch/failure.ts";
import { logUnexpectedError } from "../../engine/error-diag.ts";
import {
  attemptsFromError,
  isRetryableElsewhere,
  ProvidersExhaustedError,
  type ProviderAttempt,
} from "../../engine/dispatch/exhaustion.ts";
import { resetBenchedEndpoints } from "../../engine/learning.ts";
import { allSweepCandidates } from "../../engine/providers.ts";
import { errText } from "../../util.ts";
import type { CompletionOptions, RankOptions, RoutingMode, ScoredCandidate } from "../../types.ts";
import type { Span } from "../../trace.ts";
import type { ChatRequestState } from "./state.ts";
import { checkpointDue, saveRunCheckpoint } from "./checkpoint.ts";
import { hedgeAttemptPayload, nextAttemptId } from "./stream-attempt.ts";
import type { StallHandler } from "../../engine/dispatch/read-idle.ts";
import { HEDGE, hedgedDispatch } from "../chat-dispatch.ts";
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
let stickyTupleId: string | null = null;
/** Same-run failure causes, tracked per tuple from each dispatch's
 * aggregated error. The aggregate error is the dominant kind across its
 * attempts, so this is an approximation, not per-attempt truth — but it is
 * enough to separate "may work after a bench reset" from "will fail
 * identically": transient kinds (rate limit / timeout / upstream / provider
 * refusal) may be re-attempted once the benches lift; non-transient kinds
 * (auth, safety, bad request, context length, credits, WAF, not found)
 * never are. In particular the bench-reset retry below re-allows ONLY the
 * transient set — a wholesale tried.clear() would re-pick same-run
 * failures and re-attempt non-transient failures. */
const transientFailed = new Set<string>();
/** Every provider attempt this dispatch made, across phases and waves —
 *  the exhaustion error names them all; no bare upstream error surfaces. */
const attemptLedger: ProviderAttempt[] = [];
const nonTransientFailed = new Set<string>();
const TRANSIENT_KINDS = new Set(["rate_limit", "timeout", "upstream", "provider_block"]);
const notePhaseFailures = (attempted: Set<string>, before: Set<string>, e: unknown) => {
  const note = (tupleId: string, kind: string) => {
    if (kind === "aborted") return;
    const target = TRANSIENT_KINDS.has(kind) ? transientFailed : nonTransientFailed;
    const other = TRANSIENT_KINDS.has(kind) ? nonTransientFailed : transientFailed;
    target.add(tupleId);
    other.delete(tupleId);
  };
  // Per-tuple kinds from the hedge race (routes/dispatch/hedge.ts): a tuple
  // that 429'd stays transient even when the aggregate's dominant kind was
  // auth — aggregate-only classification would bench it as non-transient,
  // so the sweep and bench-reset retry never gave it a chance.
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
// Live provider stream rows: queue attempt lifecycle events; the SSE
// generator drains them into stream_attempt frames.
const onAttempt = (e: { tupleId: string; providerId: string; modelId: string; state: "running" | "failed" | "won" | "lost"; kind?: string }) => {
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
};
const onStall: StallHandler = async () => {
  if (!checkpointDue(state.lastCheckpointSavedAt)) return;
  const result = await saveRunCheckpoint({ ...state, claim: state.runClaim, budgetRemainingMs: Math.round(state.lifetime.remainingMs) });
  if (result.ok) state.lastCheckpointSavedAt = Date.now();
};
// One first-token SLO clock, three admission phases, no staircase:
//   admit  (t < KONO_CHAT_PHASE_ADMIT_MS,  default 1.5s): pin + top-K only
//   widen  (t < KONO_CHAT_PHASE_WIDEN_MS,  default 6s): bounded window (8)
//   sweep  (t < KONO_CHAT_TTFT_SLO_MS,     default 60s): deep window (12)
//   degrade(t >= SLO): no new admissions; live attempts settle or win.
// The SLO stops ADMISSION only — in-flight attempts are never killed by
// phase changes (a slow-but-healthy provider about to answer is not
// sacrificed to the clock). Intelligence is preserved at every phase:
// the pin launches first, ranks are intel-scored, verified lanes lead,
// and reasoning mode keeps its long kill bounds. All knobs live in
// engine/deadline.ts (deadline authority), and are surfaced in Settings.
const dispatchOnce = async (): Promise<Dispatched> => {
      const t0 = performance.now();
      const sloMs = ttftSloMs();
      const cfg = {
        admitMs: phaseAdmitMs(),
        widenMs: phaseWidenMs(),
        sloMs,
        topK: hedgeTopK(),
        widenWidth: phaseWidenWidth(),
        sweepWindow: sweepWindow(),
      };
      // One merged walk: pin first, then the ranked pool, then the full
      // catalog (unrestricted) deduped in score order.
      const order: ScoredCandidate[] = [];
      const pin = stickyTupleId ?? processLastGoodTupleId;
      try {
        const rankedList = ranked.length ? [...ranked] : await state.lifetime.wait(() => safeRanked(mode));
        if (pin) {
          const si = rankedList.findIndex((x) => x.tupleId === pin);
          if (si > 0) rankedList.unshift(rankedList.splice(si, 1)[0]);
        }
        let catalog: ScoredCandidate[] = [];
        try {
          catalog = await state.lifetime.wait(() => safeRanked(mode, { unrestricted: true }));
        } catch (e) {
          logUnexpectedError("v2 sweep pool", e, { mode });
          dedupeWarn("v2-sweep-pool", `[race] v2 sweep pool failed: ${errText(e)}`);
        }
        // The exhaustive sweep tail: synthetic per-endpoint tuples, so the
        // try-all guarantee holds even with an empty model catalog (the
        // registry fixture has no models). Excludes tuples already tried
        // this run.
        let sweep: ScoredCandidate[] = [];
        try {
          sweep = await allSweepCandidates(mode).catch(() => [] as ScoredCandidate[]);
        } catch (e) {
          logUnexpectedError("v2 sweep candidates", e, { mode });
        }
        const seen = new Set<string>();
        for (const c of rankedList) if (!seen.has(c.tupleId)) { seen.add(c.tupleId); order.push(c); }
        for (const c of catalog) {
          if (tried.has(c.tupleId) || seen.has(c.tupleId)) continue;
          seen.add(c.tupleId); order.push(c);
        }
        for (const c of sweep) {
          if (tried.has(c.tupleId) || seen.has(c.tupleId)) continue;
          seen.add(c.tupleId); order.push(c);
        }
      } catch (e) {
        logUnexpectedError("v2 pool", e, { mode });
        dedupeWarn("v2-pool", `[race] v2 pool build failed: ${errText(e)}`);
      }
      let sloTripped = false;
      let lastPhase: RoutingPhase | null = null;
      const sloRemaining = () => sloMs > 0 ? Math.max(0, Math.round(sloMs - (performance.now() - t0))) : null;
      const admissionWindow = () => {
        const { phase, width } = phaseWindowAt(performance.now() - t0, cfg);
        if (phase !== lastPhase) {
          lastPhase = phase;
          if (state.routing) state.routing = { ...state.routing, phaseV2: phase, sloMs, sloRemainingMs: sloRemaining() };
          root.event("routing_phase", { phase, elapsed_ms: Math.round(performance.now() - t0), slo_ms: sloMs });
        }
        if (phase === "degrade") sloTripped = true;
        return width;
      };
      state.routing = {
        ...state.routing, phase: "routing", mode, phaseV2: "admit", sloMs,
        sloRemainingMs: sloRemaining(), candidates: order.length, phaseStartedAt: t0,
      };
      const phaseSpan = root.child("phase_dispatch", { slo_ms: sloMs, admit_ms: cfg.admitMs, widen_ms: cfg.widenMs, top_k: cfg.topK, sweep_window: cfg.sweepWindow, candidates: order.length, mode });
      // Burst is about the DYNAMIC window: admissionWindow() decides how
      // many may be live; the policy only bounds hedges and per-attempt kills.
      const phasePolicy: HedgePolicy = {
        ...HEDGE[mode],
        maxInflight: cfg.sweepWindow,
        window: cfg.sweepWindow,
        burst: true,
        hedgeMinMs: hedgeMinMs(),
        hedgeMaxMs: hedgeMaxMs(),
        killFloorMs: mode === "reasoning" ? 15_000 : 4_000,
      };
      const hooks = {
        onStall,
        preferTuple: pin ? order.find((c) => c.tupleId === pin) ?? null : null,
        admissionWindow,
        silenceBudgetMs: state.lifetime.silenceBudgetMs,
        onAttempt,
      };
      try {
        const won = await hedgedDispatch(
          order, mode, messages, completionOptions, master.signal, tried,
          10_000, phaseSpan, phasePolicy, hooks,
        );
        phaseSpan.end("ok", { winner: won.cand.tupleId, attempted: tried.size });
        if (state.routing) state.routing = { ...state.routing, phase: "streaming", winner: won.cand.tupleId, winnerProvider: won.cand.providerId, sloRemainingMs: sloRemaining() };
        stickyTupleId = won.cand.tupleId;
        processLastGoodTupleId = won.cand.tupleId;
        return won;
      } catch (e) {
        attemptLedger.push(...attemptsFromError(e, 0));
        notePhaseFailures(tried, new Set(), e);
        const untriedProviders = sloTripped
          ? [...new Set(order.filter((c) => !tried.has(c.tupleId)).map((c) => c.providerId))]
          : [];
        // The pinned tuple let us down (or never launched): stop preferring
        // it anywhere, including later runs in this process.
        if (stickyTupleId && attemptLedger.some((a) => a.tupleId === stickyTupleId)) {
          if (processLastGoodTupleId === stickyTupleId) processLastGoodTupleId = null;
          stickyTupleId = null;
        }
        phaseSpan.end("error", { attempted: tried.size, slo_exhausted: sloTripped, error: errText(e).slice(0, 200) });
        dedupeWarn(`v2-exhausted-${classifyFailure(e).kind}`, `[race] v2 dispatch exhausted (${tried.size} attempted${sloTripped ? ", SLO expired" : ""}): ${errText(e)}`);
        const terminal = new ProvidersExhaustedError(attemptLedger, { deadlineHit: sloTripped, untriedProviders });
        if (sloTripped) {
          try { Object.defineProperty(terminal, "sloExhausted", { value: true, enumerable: false }); } catch { /* marker only */ }
        }
        throw terminal;
      }
};
const BENCH_RESET_WAITS_MS = benchResetWaitsMs();
const dispatch = async (): Promise<Dispatched> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await dispatchOnce();
        } catch (e) {
          // The v2 SLO terminal is the answer (local fallback / structured
          // exhaustion naming unattempted providers) — never re-walked by
          // the bench-reset retry, which would double the wait it exists
          // to bound.
          if ((e as { sloExhausted?: boolean } | null)?.sloExhausted) throw e;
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
          // Never tried.clear(): wholesale clearing would re-pick
          // same-run transient failures and re-attempt non-transient
          // ones (auth / safety / bad request) that fail identically.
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
