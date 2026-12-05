/** Packed per-provider catalog rows + image catalog hydration (KV read layer). */
import { IMAGE_CATALOG, IMAGE_KV_PREFIX } from "../../constants.ts";
import { kv } from "../../state.ts";

export const CATALOG_KV_PREFIX = "mesh_catalog_v1";

export const DISCOVERY_META_PREFIX = "mesh_discovery_meta_v5_2";

export interface CatalogRow {
  /** Last successful discovery (epoch ms) — the old per-provider meta value. */
  at: number;
  models: Array<{ id: string; context?: number }>;
  images: string[];
}

export const catalogRowCache = new Map<string, CatalogRow>();

let catalogRowsLoaded = false;

export async function loadCatalogRows(): Promise<Map<string, CatalogRow>> {
  if (catalogRowsLoaded) return catalogRowCache;
  catalogRowsLoaded = true;
  for await (const e of kv.list<CatalogRow>({ prefix: [CATALOG_KV_PREFIX] })) {
    if (e.value && Array.isArray(e.value.models)) catalogRowCache.set(String(e.key[1]), e.value);
  }
  // Legacy merge: discovery timestamps and image lists from the pre-packing
  // prefixes fold into rows (models arrive via the seed migration below).
  for await (const e of kv.list<number>({ prefix: [DISCOVERY_META_PREFIX] })) {
    const id = String(e.key[1]);
    const row = catalogRowCache.get(id) ?? { at: 0, models: [], images: [] };
    row.at = Math.max(row.at, Number(e.value) || 0);
    catalogRowCache.set(id, row);
  }
  for await (const e of kv.list<string[]>({ prefix: [IMAGE_KV_PREFIX] })) {
    const id = String(e.key[1]);
    const row = catalogRowCache.get(id) ?? { at: 0, models: [], images: [] };
    if (!row.images.length && Array.isArray(e.value)) row.images = e.value;
    catalogRowCache.set(id, row);
  }
  return catalogRowCache;
}

export async function hydrateImageCatalog(): Promise<void> {
  if (IMAGE_CATALOG.size) return;
  // Packed catalog rows carry the image lists now; the legacy per-provider
  // prefix is read only as a fallback for not-yet-migrated providers.
  const rows = await loadCatalogRows();
  for (const [pid, row] of rows) {
    if (row.images.length) IMAGE_CATALOG.set(pid, row.images);
  }
}

