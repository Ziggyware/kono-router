/**
 * Provider intelligence scoreboard (admin): per endpoint+model live
 * score, samples, shape verdict, last failure class and arena.ai rank,
 * with the arena source + fetched-at cited. Read-only; ranking itself
 * lives in engine/provider-intel.ts + engine/providers/candidates.ts.
 */
import { honoApp } from "../state.ts";
import { requireAdmin } from "../engine/core.ts";
import { hydrateL1Cache } from "../hydrate.ts";
import { intelScore } from "../engine/provider-intel.ts";
import { arenaLookup, arenaPriorPeek, arenaStatus } from "../engine/arena-prior.ts";
import { hedgeTopK } from "../engine/provider-intel.ts";

export function registerProviderScoreboard() {
  honoApp.get("/v1/providers/scoreboard", requireAdmin, async (c) => {
    const limitRaw = Number(c.req.query("limit"));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 200;
    const catalog = await hydrateL1Cache(false).catch(() => new Map());
    const prior = arenaPriorPeek();
    const now = Date.now();
    const rows = [...catalog.values()].map((r) => {
      const s = intelScore(r, now, prior ? arenaLookup(prior, r.model_id) : undefined);
      return {
        endpoint: r.provider_id,
        model: r.model_id,
        tuple: r.tuple_id,
        score: s.score,
        live_score: s.liveScore,
        samples: s.samples,
        success_count: r.success_count,
        success_rate: s.successRate,
        ttft_ewma_ms: Math.round(r.ewma_ttft_ms || 0),
        shape_verdict: r.last_shape ?? null,
        shape_ok: r.shape_ok_count ?? 0,
        shape_bad: r.shape_bad_count ?? 0,
        shape_rate: s.shapeRate,
        tool_reliability: s.toolRate,
        tool_pulls: r.tool_pulls ?? 0,
        last_failure_class: r.last_failure_kind ?? null,
        last_failure_at: r.last_failure_at ? new Date(r.last_failure_at).toISOString() : null,
        failure_classes: r.failure_class_counts ?? {},
        hedge_losses: r.hedge_losses ?? 0,
        arena_rank: s.arenaRank ?? null,
        arena_rating: s.arenaRating ?? null,
        cooldown_until: r.cooldown_until > now ? new Date(r.cooldown_until).toISOString() : null,
      };
    }).sort((a, b) => b.score - a.score || b.samples - a.samples).slice(0, limit);
    return c.json({
      generated_at: new Date(now).toISOString(),
      hedge_top_k: hedgeTopK(),
      arena: arenaStatus(now),
      total_tuples: catalog.size,
      rows,
    }, 200, { "Cache-Control": "private, max-age=30, must-revalidate" });
  });
}
