import { IMAGE_CATALOG, IMAGE_STATS, VIRTUAL_MODEL_IDS } from "../../constants.ts";
import { hydrateImageBlocks } from "../../hydrate.ts";
import { serviceJsonLoadError } from "../registry.ts";
import type { Json, RoutingMode, ScoredCandidate } from "../../types.ts";
import { IMAGE_BLOCKED, IMAGE_MODELS, L1_CACHE } from "../../state.ts";
import { defaultAutoToolNames } from "../../tools.ts";
import { logErr, maxToolRounds, strictErrors, toolPlaneTotals } from "../../util.ts";
import { pickOpenRouterKey } from "../core.ts";
import { governorStatus, maybeUnloadEmbedder } from "../memory-governor.ts";
import { unloadNeuralEmbed } from "../../toolbox/neural-embed.ts";
import { embedEndpointStatus } from "../../toolbox/embed-client.ts";
import { adminConfigured, warmAdminPassword } from "../admin-password.ts";
import { activeProviderList, endpointCoverage, getRankedCandidates, hydrateImageCatalog } from "../providers.ts";
import { responseCacheStatus } from "../response-cache.ts";
import { keyAccessProviderIds } from "../key-pool.ts";

/**
 * Lite /health for the UI's 60s connection ping: ~200 B instead of the
 * full ~20 KB rankings document. Carries exactly what the ping reads
 * (endpoint count, admin-guard state); full payload stays at /health.
 */
/** Process boot identity: changes on every deploy/restart, so the
 *  client can tell "system updated, reload" from a transient blip. */
export const BOOT_ID = `${new Date().toISOString()}#${Math.random().toString(36).slice(2, 10)}`;

export async function buildHealthLite(): Promise<Json> {
  maybeUnloadEmbedder(unloadNeuralEmbed); // shed ONNX resident under pressure
  await warmAdminPassword();
  const coverage = await endpointCoverage().catch(() => ({
    configured_endpoints: 0,
    catalog_tuples: L1_CACHE.size,
  }));
  return {
    ok: true,
    boot_id: BOOT_ID,
    engine: "kono-sovereign-v6-asck2-toolbox",
    security: {
      auth_enabled: Boolean(Deno.env.get("ROUTER_API_KEY")),
      admin_guard_enabled: adminConfigured(),
    },
    coverage: {
      configured_endpoints: coverage.configured_endpoints,
      catalog_tuples: coverage.catalog_tuples,
    },
    cache: responseCacheStatus(),
    embeddings: embedEndpointStatus(),
    memory: governorStatus(),
    memory_mb: Math.round(Deno.memoryUsage().rss / 1048576),
    heap_mb: Math.round(Deno.memoryUsage().heapUsed / 1048576),
    uptime_s: Math.round(performance.now() / 1000),
    telemetry: {
      tool_calls: toolPlaneTotals().calls,
      tool_errors: toolPlaneTotals().errors,
      tool_repairs: toolPlaneTotals().repairs,
      providers_active: (await activeProviderList().catch(() => [])).length,
    },
  };
}

/** The whole /health document, also served to models through `router_health`. */
export async function buildHealthPayload(): Promise<Json> {
  await warmAdminPassword();
  const rankedProviders = new Set<string>();
  const safeRank = async (m: RoutingMode) => {
    try {
      const all = await getRankedCandidates(m, true);
      for (const c of all) rankedProviders.add(c.providerId);
      return all.slice(0, 8);
    } catch (err) {
      console.error(`health rank ${m}:`, err);
      return [];
    }
  };
  // Rank first (this hydrates the catalog on a cold isolate), then report
  // coverage so /health never shows an artificially empty catalog.
  const fastRank = await safeRank("fast");
  const smartRank = await safeRank("smart");
  const codeRank = await safeRank("code");
  const reasoningRank = await safeRank("reasoning");
  // The tools lane is the smart lane ranked by learned tool-call competence.
  const toolsRank = await getRankedCandidates("smart", true, false, { toolAware: true })
    .then((r) => r.slice(0, 8))
    .catch((err) => {
      console.error("health rank tools:", err);
      return [] as ScoredCandidate[];
    });
  const coverage = await endpointCoverage().catch((err) => {
    console.error("health coverage:", err);
    return { configured_endpoints: 0, registry_endpoints: 0, catalog_tuples: L1_CACHE.size, sweep_candidates: 0 };
  });
  return {
    engine: "kono-sovereign-v6-asck2-toolbox",
    memory_mb: Math.round(Deno.memoryUsage().rss / 1048576),
    runtime: "deno-deploy-kv-cas-l1",
    control_kernel: {
      name: "ASCK v1",
      ttft_model: "log-normal + scalar Kalman filter",
      reliability: "discounted Thompson sampling (6h half-life)",
      exploration: "UCB + Wilson lower bound + Gumbel/Plackett-Luce",
      hedging: "survival-quantile optimal stopping (tail-at-scale)",
      dispatch_tiers: ["mode-ranked", "cross-lane-proven", "full-catalog", "exhaustive-endpoint-sweep"],
      request_guarantee: "always 200; graceful degraded completion after full sweep",
      strict_errors: strictErrors(),
    },
    tool_plane: {
      name: "ASCK-T v2",
      builtin_tools: toolPlaneTotals().tools,
      instrumented_tools: toolPlaneTotals().instrumented,
      executions: toolPlaneTotals().calls,
      errors: toolPlaneTotals().errors,
      repaired_calls: toolPlaneTotals().repairs,
      auto_tools: defaultAutoToolNames().length,
      agent_rounds: maxToolRounds(),
      learning: "ASCK-L: contextual Beta posteriors per (tuple, task class) with empirical-Bayes shrinkage, strategy arms, VOI compute allocation, lesson memory with efficacy tracking, off-policy logging (IPS/DR)",
    },
    security: {
      auth_enabled: Boolean(Deno.env.get("ROUTER_API_KEY")),
      admin_guard_enabled: adminConfigured(),
      openrouter_free_enabled: Boolean(pickOpenRouterKey()),
      l1_cache_entries: L1_CACHE.size,
      service_json_load_error: serviceJsonLoadError,
    },
    coverage: {
      configured_endpoints: coverage.configured_endpoints,
      registry_endpoints: coverage.registry_endpoints,
      catalog_tuples: coverage.catalog_tuples,
      sweep_candidates: coverage.sweep_candidates,
      // Providers with ranked tuples vs. configured: the gap is covered by the exhaustive sweep tier.
      providers_active: (await activeProviderList().catch(() => [])).length,
      providers_ranked: rankedProviders.size,
    },
    current_best_fast: fastRank,
    current_best_smart: smartRank,
    current_best_code: codeRank,
    current_best_reasoning: reasoningRank,
    current_best_tools: toolsRank,
  };
}





/** The advertised model list, shared with the `router_models` mesh tool. */
export async function buildModelList(): Promise<Json> {
  const ranked = await getRankedCandidates("smart", true).catch((err) => {
    console.error("models ranking:", err);
    return [];
  });
  // Any model id is accepted by the chat route; advertise that explicitly.
  const virtualAliases = VIRTUAL_MODEL_IDS.map((id) => ({
    id,
    object: "model",
    created: 1761523200,
    owned_by: "vajra-mesh-router",
  }));

  const keyAccess = keyAccessProviderIds();
  const discoveredModels = ranked.map((m) => ({
    id: m.modelId,
    tuple_id: m.tupleId,
    object: "model",
    created: 1761523200,
    owned_by: m.providerId,
    // Paid/key-access provider (user holds a usable key): selection
    // surfaces prefer these models over free/no-key endpoints.
    key_access: keyAccess.has(m.providerId),
    iq_effective: m.iqEffective,
    supports_reasoning: m.supportsReasoning,
    supports_vision: m.supportsVision,
    is_coding_specialist: m.isCodingSpecialist,
    context_window: m.contextWindow,
    smart_score: m.smartScore,
    reliability: m.reliabilityDraw,
    ewma_ttft_ms: m.ewmaTtftMs,
    ewma_tps: m.ewmaTps,
    tool_competence: m.toolCompetence,
  }));

  const imageModels = [
    ...IMAGE_MODELS.map((img) => ({ id: img.id, object: "model", created: 1761523200, owned_by: "kono-image" })),
    ...(await openAIImageBackends().catch(() => [])).map((b) => ({ id: b.id, object: "model", created: 1761523200, owned_by: "kono-image:" + b.id.split("::")[0] })),
  ];

  return {
    object: "list",
    accepts_any_model: true,
    model_policy: "unknown model ids are routed by trigram/Jaccard similarity and fall back to the exhaustive endpoint sweep",
    data: [...virtualAliases, ...imageModels, ...discoveredModels],
  };
}




export async function openAIImageBackends(): Promise<Array<{ id: string; url: string; headers: Record<string, string>; model: string }>> {
  await hydrateImageCatalog().catch(logErr);
  await hydrateImageBlocks().catch(logErr);
  const providers = new Map((await activeProviderList()).map((p) => [p.id, p]));
  const out: Array<{ id: string; url: string; headers: Record<string, string>; model: string; rate: number }> = [];
  for (const [pid, models] of IMAGE_CATALOG) {
    const p = providers.get(pid);
    if (!p?.imagesUrl) continue;
    for (const model of models) {
      const id = `${pid}::${model}`;
      if (IMAGE_BLOCKED.has(id)) continue;
      const st = IMAGE_STATS.get(id) ?? { ok: 0, fail: 0 };
      out.push({ id, url: p.imagesUrl, headers: p.imageHeaders ?? {}, model, rate: (st.ok + 1) / (st.ok + st.fail + 2) });
    }
  }
  return out.sort((a, b) => b.rate - a.rate);
}
