import { operationalNumber } from "../operational-settings.ts";
import { IMAGE_CATALOG, perEndpointSyncGate } from "../../constants.ts";
import type { MeshModelRecord, ProviderSpec } from "../../types.ts";
import { L1_CACHE, VIRTUAL_TUPLES, kv } from "../../state.ts";
import { analyzeModelCapabilities } from "../capabilities.ts";
import { KV_PREFIX } from "../core.ts";
import { withUpstreamSlot } from "../conn-gate.ts";
import { keyAccessProviderIds } from "../key-pool.ts";
import { providerModelHints, serviceJsonProviderList } from "../registry.ts";
import { PROVIDERS } from "./catalog.ts";
import { IMAGE_KV_PREFIX, isImageModelId } from "../../constants.ts";

import { CATALOG_KV_PREFIX, DISCOVERY_META_PREFIX, catalogRowCache, loadCatalogRows } from "./catalog-rows.ts";
import type { CatalogRow } from "./catalog-rows.ts";
export { CATALOG_KV_PREFIX, DISCOVERY_META_PREFIX, loadCatalogRows } from "./catalog-rows.ts";
export type { CatalogRow } from "./catalog-rows.ts";

export interface SyncProviderTask {
  provider: ProviderSpec;
  last: number;
  force: boolean;
}










let legacyMigrationDone = false;

/** A KV model row is an untouched catalog seed iff no observation ever
 *  landed on it: priors are recomputed deterministically from the model id,
 *  so deleting these loses nothing. */
export function isUntouchedSeed(r: MeshModelRecord): boolean {
  return r.success_count === 0 && r.failure_streak === 0 && r.cooldown_until === 0 &&
    r.last_probed === 0 && r.last_error == null && r.alpha_success === 2 &&
    r.beta_failure === 1 && !r.last_success_at && !r.tool_alpha && !r.tool_beta &&
    !(r.tool_pulls && r.tool_pulls > 0);
}



/** One-time migration: providers that still have only legacy per-model rows
 *  get a packed catalog row built from them, and their untouched seed rows
 *  are deleted. Telemetry-bearing rows are kept verbatim. Runs inside the
 *  catalog sync; a crash mid-way simply resumes next cycle — a provider's
 *  row is written before any of its seeds are deleted. */
async function migrateLegacyModelRows(rows: Map<string, CatalogRow>): Promise<void> {
  if (legacyMigrationDone) return;
  legacyMigrationDone = true;
  const byProvider = new Map<string, Array<{ id: string; context?: number }>>();
  const seedKeys: Deno.KvKey[] = [];
  for await (const e of kv.list<MeshModelRecord>({ prefix: [KV_PREFIX] })) {
    const r = e.value;
    if (!r) continue;
    if (!rows.get(r.provider_id)?.models.length) {
      const list = byProvider.get(r.provider_id) ?? [];
      list.push({ id: r.model_id, context: r.context_window });
      byProvider.set(r.provider_id, list);
    }
    if (isUntouchedSeed(r)) seedKeys.push(e.key);
  }
  for (const [pid, models] of byProvider) {
    const row = rows.get(pid) ?? { at: 0, models: [], images: [] };
    if (!row.models.length) {
      row.models = models;
      if (!row.images.length) row.images = models.map((m) => m.id).filter(isImageModelId);
      rows.set(pid, row);
      await kv.set([CATALOG_KV_PREFIX, pid], row).catch(() => {});
    }
  }
  // Batched deletes: one pass, bounded concurrency.
  for (let i = 0; i < seedKeys.length; i += 50) {
    await Promise.allSettled(seedKeys.slice(i, i + 50).map((k) => kv.delete(k)));
  }
  if (seedKeys.length) console.log(`[catalog] migrated ${byProvider.size} providers to packed rows; deleted ${seedKeys.length} untouched seed rows`);
}

/** Seed (or refresh) L1 records for a provider's discovered models WITHOUT
 *  writing KV rows. Persisted telemetry records keep their learned state;
 *  only catalog-derived fields refresh, in memory. New tuples become
 *  VIRTUAL_TUPLES — a KV row appears only when real usage is observed. */
export function seedVirtualRecords(provider: ProviderSpec, models: Array<{ id: string; context?: number }>): void {
  for (const item of models) {
    const ctxWindow = item.context || 128000;
    const profile = analyzeModelCapabilities(item.id, ctxWindow);
    const tupleId = `${provider.id}::${item.id}`;
    if (profile.iqPrior <= 0.0) {
      // Non-chat models never rank; evict any stale entry.
      if (L1_CACHE.delete(tupleId)) VIRTUAL_TUPLES.delete(tupleId);
      void kv.delete([KV_PREFIX, tupleId]).catch(() => {});
      continue;
    }
    const existing = L1_CACHE.get(tupleId);
    if (existing) {
      existing.iq_prior = profile.iqPrior;
      if (existing.success_count === 0) existing.iq_verified = Math.min(existing.iq_verified, 0.55);
      existing.supports_reasoning = profile.supportsReasoning;
      existing.supports_vision = profile.supportsVision;
      existing.is_coding_specialist = profile.isCodingSpecialist;
      existing.context_window = ctxWindow;
    } else {
      L1_CACHE.set(tupleId, {
        tuple_id: tupleId,
        provider_id: provider.id,
        model_id: item.id,
        iq_prior: profile.iqPrior,
        iq_verified: 0.55,
        supports_reasoning: profile.supportsReasoning,
        supports_vision: profile.supportsVision,
        is_coding_specialist: profile.isCodingSpecialist,
        context_window: ctxWindow,
        ewma_ttft_ms: 2500.0,
        ewma_tps: 42.0,
        alpha_success: 2.0,
        beta_failure: 1.0,
        success_count: 0,
        failure_streak: 0,
        cooldown_until: 0,
        last_probed: 0,
        last_error: null,
      });
      VIRTUAL_TUPLES.add(tupleId);
    }
  }
}

/** Seed routing immediately from the static provider/model hints already
 *  shipped with the repo. Cold starts and isolated test processes therefore
 *  do not block on discovering every provider before they can rank or sweep;
 *  the normal catalog sync still runs behind this seed and replaces it with
 *  discovered catalog rows. */
export async function seedCatalogHints(): Promise<number> {
  const [providers, hints] = await Promise.all([
    serviceJsonProviderList().then((extra) => [...PROVIDERS, ...extra]),
    providerModelHints(),
  ]);
  for (const provider of providers) {
    if (!provider.isConfigured()) continue;
    const models = hints.get(provider.id) ?? [];
    if (models.length) seedVirtualRecords(provider, models.map((id) => ({ id })));
  }
  return L1_CACHE.size;
}

export async function runSyncProviderTask(task: SyncProviderTask): Promise<void> {
  const { provider, last, force } = task;
  if (!provider.isConfigured()) return;

  // Rebuild this provider's L1 slice from its packed catalog row first —
  // one KV read instead of one row per model, and no network.
  const rows = await loadCatalogRows();
  const row = rows.get(provider.id);
  if (row?.models.length) {
    seedVirtualRecords(provider, row.models);
    if (provider.imagesUrl && row.images.length) IMAGE_CATALOG.set(provider.id, row.images);
  }

  if (!force && last > 0 && Date.now() - last < 6 * 3600 * 1000) return;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), operationalNumber("KONO_PROVIDER_SYNC_MS"));
  try {
    // Background discovery holds a "sync"-lane conn-gate slot for the whole
    // models fetch: catalog sync can never occupy more sockets than the
    // sync lane allows, and interactive chat outranks it while queued.
    const discovered = await withUpstreamSlot(provider.id, "sync", () =>
      provider.discoverModels(ctrl.signal).catch((err) => {
        console.error(`sync discovery failed for ${provider.id}:`, err);
        return [] as Array<{ id: string; context?: number }>;
      }), ctrl.signal).catch(() => [] as Array<{ id: string; context?: number }>);
    if (!discovered || discovered.length === 0) return;
    const models = discovered.map((d) => ({ id: d.id, ...(d.context ? { context: d.context } : {}) }));
    const images = provider.imagesUrl ? models.map((m) => m.id).filter(isImageModelId) : (row?.images ?? []);
    if (provider.imagesUrl) IMAGE_CATALOG.set(provider.id, images);
    const fresh: CatalogRow = { at: Date.now(), models, images };
    catalogRowCache.set(provider.id, fresh);
    await kv.set([CATALOG_KV_PREFIX, provider.id], fresh);
    seedVirtualRecords(provider, models);
    // Legacy per-provider entries for this provider are now redundant.
    await kv.delete([DISCOVERY_META_PREFIX, provider.id]).catch(() => {});
    if (provider.imagesUrl) await kv.delete([IMAGE_KV_PREFIX, provider.id]).catch(() => {});
  } catch (err) {
    console.error(`sync task failed for ${provider.id}:`, err);
  } finally {
    clearTimeout(timer);
  }
}



export async function runCatalogSyncBody(force: boolean = false): Promise<void> {

  const mergedProviders = [...PROVIDERS, ...await serviceJsonProviderList()];

  const rows = await loadCatalogRows();
  await migrateLegacyModelRows(rows).catch((err) => console.error("catalog migration:", err));

  const syncTasks = mergedProviders.map((p) => ({
    provider: p,
    last: rows.get(p.id)?.at ?? 0,
    force,
  }));

  const router = async (task: SyncProviderTask): Promise<void> => {
    const gate = perEndpointSyncGate.get(task.provider.id);
    if (gate) {
      try {
        await gate;
      } catch {
        // prior wave failed; proceed with fresh attempt
      }
    }
    const currentGate = runSyncProviderTask(task);
    perEndpointSyncGate.set(task.provider.id, currentGate);
    try {
      await currentGate;
    } finally {
      if (perEndpointSyncGate.get(task.provider.id) === currentGate) {
        perEndpointSyncGate.delete(task.provider.id);
      }
    }
  };

  // Intelligent scheduling: providers the router can actually dispatch to
  // (pooled/env keys, usable endpoint) sync FIRST — their catalogs decide
  // live routing — and never more than KONO_SYNC_CONCURRENCY (default 3)
  // discoveries run at once. A boot with 20 configured providers opens 3
  // sockets, not 20; the old Promise.allSettled over every task opened one
  // connection per provider simultaneously and exhausted the budget before
  // a single chat could dispatch.
  const ordered = sortSyncTasks(syncTasks, keyAccessProviderIds());
  await runBounded(ordered, syncConcurrency(), router);
  perEndpointSyncGate.clear();
}

/** Keyed/dispatchable providers first, then a stable alphabetical order. */
export function sortSyncTasks<T extends { provider: ProviderSpec }>(
  tasks: readonly T[],
  keyed: ReadonlySet<string>,
): T[] {
  return [...tasks].sort((a, b) =>
    (keyed.has(a.provider.id) ? 0 : 1) - (keyed.has(b.provider.id) ? 0 : 1) ||
    a.provider.id.localeCompare(b.provider.id));
}

/** Sync discovery concurrency: small by design — background catalog
 *  refresh must never compete with interactive dispatch for sockets. */
export function syncConcurrency(): number {
  const n = Number(Deno.env.get("KONO_SYNC_CONCURRENCY"));
  return Number.isFinite(n) && n >= 1 ? Math.min(16, Math.round(n)) : 3;
}

/** Run `run` over `items` with at most `limit` in flight. A throwing item
 *  never stops the queue (matching the old allSettled semantics). */
export async function runBounded<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      await run(items[i]).catch((err) => console.error("sync queue task:", err));
    }
  });
  await Promise.all(workers);
}
