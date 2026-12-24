import { operationalNumber } from "../operational-settings.ts";
import { PROVIDER_BREAKER, PROVIDER_FATAL, PROVIDER_RATELIMIT_BENCH, TUPLE_SHAPE_QUARANTINE } from "../../constants.ts";
import { ensureCatalogSynced } from "../../catalog-sync.ts";
import { hydrateL1Cache, hydrateLearning } from "../../hydrate.ts";
import { loadServiceJsonRegistry, providerModelHints } from "../registry.ts";
import type { MeshModelRecord, ProviderSpec, RankOptions, RoutingMode, ScoredCandidate } from "../../types.ts";
import { clamp as clampNum } from "../../math.ts";
import { UNIVERSAL_MODEL_ALIAS } from "../../state.ts";
import { analyzeModelCapabilities } from "../capabilities.ts";
import { atomicUpdateModel } from "../core.ts";
import { collectUpstream } from "../dispatch.ts";
import { recordTupleFailure, recordTupleSuccess } from "../learning.ts";
import { interleaveByProvider, preferKeyAccess, scoreRecord, totalCatalogPulls } from "../ranking.ts";
import { keyAccessProviderIds } from "../key-pool.ts";
import { buildProviderIdFromEndpointName } from "../registry.ts";
import { PROVIDERS, activeProviderList, resolveProviderById } from "./catalog.ts";
import { orderByIntel, probeBudget, probeGate, probeStaleMs } from "../provider-intel.ts";
import { arenaLookup, arenaPriorPeek } from "../arena-prior.ts";
import { activeChatRunCount, lastChatRunEndedAt } from "../../toolbox/chat-activity.ts";

/** Live intel + arena-prior ordering. Peek-only: arena refresh runs in
 *  the background, ranking never waits on the leaderboard. */
function intelOrder(cands: ScoredCandidate[], catalog: Map<string, MeshModelRecord>, fast: boolean): ScoredCandidate[] {
  const prior = arenaPriorPeek();
  return orderByIntel(cands, catalog, {
    fast,
    arenaFor: prior ? (modelId) => arenaLookup(prior, modelId) : undefined,
  });
}

export async function getRankedCandidates(
  mode: RoutingMode,
  deterministic = false,
  requireVision = false,
  opts: RankOptions = {},
): Promise<ScoredCandidate[]> {
  // Hydrate first: a cold isolate whose catalog already lives in KV must not await a full provider sweep.
  const catalog = await hydrateL1Cache(false);
  await ensureCatalogSynced(false);
  const now = Date.now();

  const activeProviderIds = new Set((await activeProviderList()).map((p) => p.id));

  if (!opts.includeCoolingDown && !opts.unrestricted) {
    for (const [pid, state] of PROVIDER_BREAKER) {
      if (state.openUntil > now) activeProviderIds.delete(pid);
    }
    // Auth/credits/WAF-benched providers: every model behind the dead
    // credential fails identically, so keep them out of the ranked pools.
    for (const [pid, until] of PROVIDER_FATAL) {
      if (until > now) activeProviderIds.delete(pid);
      else PROVIDER_FATAL.delete(pid);
    }
    // 429-quota-benched providers: sibling tuples share one quota bucket, so
    // ranked pools skip them until the Retry-After window elapses. The
    // exhaustive sweep re-admits them only when nothing else remains.
    for (const [pid, until] of PROVIDER_RATELIMIT_BENCH) {
      if (until > now) activeProviderIds.delete(pid);
      else PROVIDER_RATELIMIT_BENCH.delete(pid);
    }
    // Shape-quarantined tuples: N consecutive empty/wrong-shape completions
    // are deterministic properties of the tuple — drop them from the ranked
    // pools (lazy expiry). The exhaustive sweep still reaches them.
    for (const [tid, until] of TUPLE_SHAPE_QUARANTINE) {
      if (until <= now) TUPLE_SHAPE_QUARANTINE.delete(tid);
    }
  }
  const totalPulls = totalCatalogPulls(catalog);
  if (opts.taskClass) await hydrateLearning().catch((e) => console.error("learning hydrate:", e));
  const learning = opts.taskClass ? { taskClass: opts.taskClass, tenant: opts.tenant ?? "global" } : undefined;

  const candidates: ScoredCandidate[] = [];
  for (const r of catalog.values()) {
    if (!activeProviderIds.has(r.provider_id)) continue;
    if (!opts.includeCoolingDown && !opts.unrestricted && r.cooldown_until > now) continue;
    if (opts.verifiedOnly && !opts.unrestricted && r.success_count <= 0) continue;
    if (requireVision && !opts.unrestricted && !r.supports_vision) continue;
    if (!opts.unrestricted) {
      const until = TUPLE_SHAPE_QUARANTINE.get(r.tuple_id);
      if (until !== undefined && until > now) continue;
    }
    candidates.push(scoreRecord(r, mode, deterministic, totalPulls, now, opts.toolAware ?? false, learning));
  }

  const keyAccess = keyAccessProviderIds();
  if (mode === "fast" && !opts.unrestricted && !opts.toolAware) {
    return preferKeyAccess(
      intelOrder(candidates.filter((c) => c.iqEffective >= 0.50), catalog, true),
      keyAccess,
    );
  }

  return preferKeyAccess(intelOrder(candidates, catalog, false), keyAccess);
}





export function syntheticRecord(providerId: string, modelId: string): MeshModelRecord {
  const profile = analyzeModelCapabilities(modelId);
  const now = Date.now();
  return {
    tuple_id: `${providerId}::${modelId}`,
    provider_id: providerId,
    model_id: modelId,
    iq_prior: Math.max(0.35, profile.iqPrior),
    iq_verified: 0.55,
    supports_reasoning: profile.supportsReasoning,
    supports_vision: profile.supportsVision,
    is_coding_specialist: profile.isCodingSpecialist,
    context_window: 128000,
    ewma_ttft_ms: 2500,
    ewma_tps: 42,
    ewma_log_ttft: Math.log(2500),
    ewmv_log_ttft: 0.25,
    log_ttft_updated_at: now,
    last_success_at: 0,
    alpha_success: 2,
    beta_failure: 1,
    success_count: 0,
    failure_streak: 0,
    cooldown_until: 0,
    last_probed: 0,
    last_error: null,
  };
}





/** Every configured endpoint, round-robined so each provider is attempted
 *  before any provider's second model. Never returns empty when at least one
 *  provider is configured. */
export async function allSweepCandidates(mode: RoutingMode): Promise<ScoredCandidate[]> {
  const now = Date.now();
  let catalog = new Map<string, MeshModelRecord>();
  try {
    catalog = await hydrateL1Cache(false);
  } catch (err) {
    console.error("sweep catalog hydrate failed:", err);
  }
  let providers: ProviderSpec[];
  try {
    providers = await activeProviderList();
  } catch (err) {
    console.error("sweep provider list failed:", err);
    providers = PROVIDERS.filter((p) => p.isConfigured());
  }
  const ids = new Set(providers.map((p) => p.id));
  const hints = await providerModelHints();
  const perProvider = Math.round(clampNum(
    Number(Deno.env.get("MESH_SWEEP_MODELS_PER_ENDPOINT")) || 3, 1, 12,
  ));
  const totalPulls = Math.max(1, totalCatalogPulls(catalog));
  const buckets = new Map<string, ScoredCandidate[]>();
  // 429 benches gate the sweep too — but only while at least one provider is
  // NOT benched: when everything is rate-limited the sweep must still try ALL
  // providers (try-all-before-error).
  const rateBenched = new Set<string>();
  for (const [pid, until] of PROVIDER_RATELIMIT_BENCH) {
    if (until > now) rateBenched.add(pid);
    else PROVIDER_RATELIMIT_BENCH.delete(pid);
  }

  for (const r of catalog.values()) {
    if (!ids.has(r.provider_id)) continue;
    const bucket = buckets.get(r.provider_id) ?? [];
    bucket.push(scoreRecord(r, mode, true, totalPulls, now));
    buckets.set(r.provider_id, bucket);
  }
  for (const p of providers) {
    const bucket = buckets.get(p.id) ?? [];
    for (const model of hints.get(p.id) ?? [UNIVERSAL_MODEL_ALIAS]) {
      const tupleId = `${p.id}::${model}`;
      if (bucket.some((c) => c.tupleId === tupleId)) continue;
      bucket.push(scoreRecord(syntheticRecord(p.id, model), mode, true, totalPulls, now));
    }
    buckets.set(p.id, intelOrder(bucket, catalog, false).slice(0, perProvider));
  }
  // Globally ranked first: bucket concatenation led with whichever
  // provider inserted first, regardless of score.
  const hasUnbenched = [...buckets.keys()].some((pid) => !rateBenched.has(pid));
  const flat = (hasUnbenched ? [...buckets.entries()].filter(([pid]) => !rateBenched.has(pid)).map(([, b]) => b).flat() : [...buckets.values()].flat())
    .sort((a, b) => b.smartScore - a.smartScore);
  return preferKeyAccess(flat, keyAccessProviderIds());
}





// Compact coverage report for /health and internal diagnostics.
export async function endpointCoverage(): Promise<{
  configured_endpoints: number;
  registry_endpoints: number;
  catalog_tuples: number;
  sweep_candidates: number;
  providers_rate_limited: number;
  endpoints: Array<{ id: string; name: string; url: string; catalog_tuples: number; models: string[] }>;
}> {
  // Warm the catalog first so coverage reflects live tuples, not an empty
  // isolate. With a warm cache this is a no-op (60 s memory gate).
  await ensureCatalogSynced(false).catch((err) => console.error("coverage sync:", err));
  let providers: ProviderSpec[] = [];
  try {
    providers = await activeProviderList();
  } catch (err) {
    console.error("coverage provider list failed:", err);
  }
  const hints = await providerModelHints();
  const registry = await loadServiceJsonRegistry();
  const urlById = new Map<string, string>();
  for (const e of registry?.endpoints ?? []) {
    urlById.set(buildProviderIdFromEndpointName(e.name), e.url);
  }
  let catalog = new Map<string, MeshModelRecord>();
  try {
    catalog = await hydrateL1Cache(false);
  } catch { /* coverage must never throw */ }
  const counts = new Map<string, number>();
  for (const r of catalog.values()) counts.set(r.provider_id, (counts.get(r.provider_id) ?? 0) + 1);
  const sweep = await allSweepCandidates("smart").catch(() => [] as ScoredCandidate[]);
  const nowTs = Date.now();
  const providersRateLimited = [...PROVIDER_RATELIMIT_BENCH.values()].filter((u) => u > nowTs).length;
  return {
    configured_endpoints: providers.length,
    registry_endpoints: registry?.endpoints.length ?? 0,
    catalog_tuples: catalog.size,
    sweep_candidates: sweep.length,
    providers_rate_limited: providersRateLimited,
    endpoints: providers.map((p) => ({
      id: p.id,
      name: p.name,
      url: p.chatUrl ?? urlById.get(p.id) ?? "",
      catalog_tuples: counts.get(p.id) ?? 0,
      models: hints.get(p.id) ?? [UNIVERSAL_MODEL_ALIAS],
    })),
  };
}





export async function runCanaryProbeOnTopCandidates(limit: number = 4, mode: RoutingMode = "smart") {
  // Probe budget + chat yield: synthetic probes never compete with
  // active chat (same rule as the RAG backfill).
  const gate = probeGate({ activeChatRuns: activeChatRunCount(), lastChatEndedAt: lastChatRunEndedAt(), now: Date.now() });
  if (!gate.allowed) return [];
  const topSmart = (await getRankedCandidates(mode, true)).slice(0, Math.min(limit, probeBudget()));
  const probePrompt = [
    {
      role: "user",
      content: "Compute (23 * 19) + 14. Reply ONLY with the exact integer and nothing else.",
    },
  ];

  return await Promise.allSettled(
    topSmart.map(async (cand) => {
      const provider = await resolveProviderById(cand.providerId);
      if (!provider || !provider.isConfigured()) return null;

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), operationalNumber("KONO_CANDIDATE_PROBE_MS"));
      try {
        const res = await collectUpstream(await provider.executeCompletion(cand.modelId, probePrompt, ctrl.signal));
        const passed = /\b451\b/.test(res.content.trim());
        const verifiedMultiplier = passed ? 1.0 : 0.55;

        await recordTupleSuccess(cand.tupleId, res.ttftMs, res.totalMs, res.estTokens);
        await atomicUpdateModel(cand.tupleId, (r) => ({
          ...r,
          iq_verified: verifiedMultiplier,
          last_probed: Date.now(),
        }));

        return {
          tupleId: cand.tupleId,
          passed,
          ttftMs: res.ttftMs,
          hasReasoning: Boolean(res.reasoningContent),
          answer: res.content.trim().slice(0, 80),
        };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : "Probe failed";
        await recordTupleFailure(cand.tupleId, msg);
        if (e && typeof e === "object") (e as { tupleId?: string }).tupleId = cand.tupleId;
        throw e;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
}





// Long-tail resurrection: most of the catalog sits at success_count == 0
// (never proven) or has been unprobed for a day or more, and the head
// canary only ever re-tests the top 4. This prober walks the tail --
// least-recently-probed first -- and promotes anything that answers, so
// the pool of proven choices keeps growing instead of the same head
// failing forever.
export async function runResurrectionProbe(
  limit: number = 6,
): Promise<Array<{ tupleId: string; ok: boolean; passed?: boolean; error?: string }>> {
  const gate = probeGate({ activeChatRuns: activeChatRunCount(), lastChatEndedAt: lastChatRunEndedAt(), now: Date.now() });
  if (!gate.allowed) return [];
  const catalog = await hydrateL1Cache(false);
  await ensureCatalogSynced(false);
  const now = Date.now();
  // Only stale/no-data endpoints are probed, least-recently-probed
  // first, within the per-run probe budget.
  const tail = [...catalog.values()]
    .filter((r) => (r.intel_samples ?? r.success_count) === 0 || (r.last_probed ?? 0) < now - probeStaleMs())
    .sort((a, b) => (a.last_probed ?? 0) - (b.last_probed ?? 0))
    .slice(0, Math.max(0, Math.min(16, limit, probeBudget())));

  const probePrompt = [
    {
      role: "user",
      content: "Compute (23 * 19) + 14. Reply ONLY with the exact integer and nothing else.",
    },
  ];
  const results: Array<{ tupleId: string; ok: boolean; passed?: boolean; error?: string }> = [];

  for (const r of tail) {
    const provider = await resolveProviderById(r.provider_id);
    if (!provider || !provider.isConfigured()) {
      results.push({ tupleId: r.tuple_id, ok: false, error: "provider unavailable" });
      continue;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), operationalNumber("KONO_CANDIDATE_AUDIT_MS"));
    try {
      const res = await collectUpstream(await provider.executeCompletion(r.model_id, probePrompt, ctrl.signal));
      const passed = /\b451\b/.test(res.content.trim());
      await recordTupleSuccess(r.tuple_id, res.ttftMs, res.totalMs, res.estTokens);
      await atomicUpdateModel(r.tuple_id, (rec) => ({
        ...rec,
        iq_verified: passed ? 1.0 : 0.55,
        last_probed: Date.now(),
      }));
      results.push({ tupleId: r.tuple_id, ok: true, passed });
      console.log(`[resurrect] ${r.tuple_id} answered (canary ${passed ? "PASS" : "wrong answer"}) -- promoted`);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "Probe failed";
      await recordTupleFailure(r.tuple_id, msg).catch(() => {});
      await atomicUpdateModel(r.tuple_id, (rec) => ({ ...rec, last_probed: Date.now() })).catch(() => {});
      results.push({ tupleId: r.tuple_id, ok: false, error: msg.slice(0, 120) });
    } finally {
      clearTimeout(timer);
    }
  }
  return results;
}
