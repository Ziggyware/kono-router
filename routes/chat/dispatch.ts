/** First-token tier escalation and bounded bench-reset retry policy. */
import { timeoutSetting } from "../../engine/dispatch/timeouts.ts";
import { classifyFailure, preferFailure } from "../../engine/dispatch/failure.ts";
import { resetBenchedEndpoints } from "../../engine/learning.ts";
import { allSweepCandidates } from "../../engine/providers.ts";
import { clamp as clampNum } from "../../math.ts";
import { errText } from "../../util.ts";
import type { CompletionOptions, RankOptions, RoutingMode, ScoredCandidate } from "../../types.ts";
import type { Span } from "../../trace.ts";
import type { ChatRequestState } from "./state.ts";
import { checkpointDue, saveRunCheckpoint } from "./checkpoint.ts";
import type { StallHandler } from "../../engine/dispatch/read-idle.ts";
import { ESCALATION_POLICY, SWEEP_POLICY, WIDE_POLICY, combineSignals, hedgedDispatch } from "../chat-dispatch.ts";
import type { Dispatched, HedgePolicy } from "../chat-dispatch.ts";

export function createChatDispatch({ mode, ranked, safeRanked, builder, messages, completionOptions, master, tried, root, state }: {
  mode: RoutingMode; ranked: ScoredCandidate[];
  safeRanked: (mode: RoutingMode, options?: RankOptions) => Promise<ScoredCandidate[]>;
  builder: boolean; messages: Array<{ role: string; content: unknown }>;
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
        budgetMs: timeoutSetting(`KONO_CHAT_TIER1_${mode.toUpperCase()}_MS`, mode === "reasoning" ? 30_000 : mode === "fast" ? 10_000 : 30_000),
      },
      {
        label: "cross-lane-proven",
        cap: 32,
        policy: ESCALATION_POLICY,
        budgetMs: timeoutSetting(`KONO_CHAT_TIER2_${mode.toUpperCase()}_MS`, mode === "reasoning" ? 20_000 : 10_000),
        pool: async () => {
          const proven: RankOptions = { includeCoolingDown: true, verifiedOnly: true };
          const lanes: RoutingMode[] = ["fast", "smart", "code", "reasoning"];
          const ordered = [mode, ...lanes.filter((m) => m !== mode)];
          const parts: ScoredCandidate[] = [];
          for (const lane of ordered) parts.push(...await safeRanked(lane, proven));
          return dedupe(parts);
        },
      },
      {
        label: "full-catalog",
        cap: 256,
        policy: WIDE_POLICY,
        budgetMs: timeoutSetting(`KONO_CHAT_TIER3_${mode.toUpperCase()}_MS`, mode === "reasoning" ? 20_000 : 10_000),
        pool: async () => untried(await safeRanked(mode, { unrestricted: true })),
      },
      {
        label: "exhaustive-endpoint-sweep",
        cap: 10_000,
        allowRetried: true,
        policy: SWEEP_POLICY,
        budgetMs: timeoutSetting(`KONO_CHAT_TIER4_${mode.toUpperCase()}_MS`, mode === "reasoning" ? 20_000 : 10_000),
        pool: async () => {
          try {
            return await allSweepCandidates(mode);
          } catch (err) {
            console.error("[sweep] candidate build failed:", err);
            return [];
          }
        },
      },
    ];
let stickyTupleId: string | null = null;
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
      for (const [i, tier] of tiers.entries()) {
        if (master.signal.aborted) throw master.signal.reason;
        let candidates: ScoredCandidate[] = [];
        try {
          const poolList = await state.lifetime.wait(() => tier.pool());
          master.signal.throwIfAborted();
          if (builder && stickyTupleId) {
            const si = poolList.findIndex((x) => x.tupleId === stickyTupleId);
            if (si > 0) poolList.unshift(poolList.splice(si, 1)[0]);
          }
          candidates = poolList.slice(0, tier.cap);
        } catch (e) {
          console.error(`[race] tier ${i + 1} pool failed:`, e);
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
        const tierCtrl = new AbortController();
        const tierSignal = combineSignals(master.signal, tierCtrl.signal);
        const tierDeadline = setTimeout(
          () => tierCtrl.abort(new Error(`TIER_BUDGET: ${tier.label} exceeded ${tier.budgetMs}ms`)),
          tier.budgetMs,
        );
        state.routing = { ...state.routing, phase: "routing", mode, tier: i + 1, tierLabel: tier.label, tierBudgetMs: tier.budgetMs, tierStartedAt: performance.now(), candidates: candidates.length };
        const tierSpan = root.child("tier", { tier: i + 1, label: tier.label, candidates: candidates.length, budget_ms: tier.budgetMs });
        try {
          const won = await hedgedDispatch(
            candidates, mode, messages, completionOptions, tierSignal,
            tierTried, tier.cap, tierSpan, tier.policy, { onStall },
          );
          clearTimeout(tierDeadline);
          if (tier.allowRetried) for (const id of tierTried) tried.add(id);
          tierSpan.end("ok", { winner: won.cand.tupleId, attempted: tierTried.size });
          if (state.routing) state.routing = { ...state.routing, phase: "streaming", winner: won.cand.tupleId };
          if (builder) stickyTupleId = won.cand.tupleId;
          return won;
        } catch (e) {
          clearTimeout(tierDeadline);
          if (tier.allowRetried) for (const id of tierTried) tried.add(id);
          err = err ? preferFailure([err, e]) : e;
          state.lastErr = err;
          tierSpan.end("error", { attempted: tierTried.size, error: errText(e).slice(0, 200) });
          { const f = classifyFailure(e); if (state.routing) state.routing = { ...state.routing, phase: "tier-exhausted", lastFailure: { kind: f.kind, message: f.message.slice(0, 200), at: performance.now() } }; }
          console.warn(`[race] tier ${i + 1} (${tier.label}) exhausted: ${errText(e)}`);
          if (master.signal.aborted) break;
        }
      }
      throw err ?? new Error("All configured endpoints exhausted");
    };
const BENCH_RESET_WAITS_MS = [timeoutSetting("KONO_CHAT_BENCH_WAIT_MS", 1_000, 10_000)];
const dispatch = async (): Promise<Dispatched> => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await dispatchOnce();
        } catch (e) {
          if (master.signal.aborted || attempt >= BENCH_RESET_WAITS_MS.length) throw e;
          const text = errText(e);
          const failure = classifyFailure(e);
          // Safety blocks / context overflow / bad auth will fail identically on every
          // retry of the same conversation — surface the real reason immediately.
          if (!failure.penalizesModel || ["auth", "bad_request", "waf_challenge"].includes(failure.kind)) throw e;
          const rateLimited = failure.kind === "rate_limit" || /429|rate.?limit|too many requests/i.test(text);
          const catalogBenched = /All configured endpoints exhausted/i.test(text);
          const lifted = rateLimited || catalogBenched
            ? await state.lifetime.wait(() => resetBenchedEndpoints().catch(() => 0))
            : 0;
          if (lifted === 0 && (!rateLimited || attempt >= 1)) throw e;
          const waitMs = BENCH_RESET_WAITS_MS[attempt];
          root.event("bench_reset_retry", { attempt: attempt + 1, lifted, wait_ms: waitMs, error: text.slice(0, 160) });
          if (state.routing) state.routing = { ...state.routing, phase: "bench-reset-retry", benchRetry: { attempt: attempt + 1, lifted, waitMs, at: performance.now() } };
          console.warn(`[race] ${rateLimited ? "rate-limit wall" : "benched catalog"}: lifted ${lifted} bench(es); retry ${attempt + 1}/${BENCH_RESET_WAITS_MS.length} in ${waitMs}ms`);
          tried.clear();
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
