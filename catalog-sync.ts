// catalog-sync.ts — extracted from main.ts to keep shared state/hydration acyclic.
import { runCatalogSyncBody, seedCatalogHints } from "./engine/providers/sync.ts";
import { L1_CACHE } from "./state.ts";

let lastSyncCheckMemory = 0;
let catalogSyncInFlight = false;

function startBackgroundCatalogSync(): void {
  if (catalogSyncInFlight) return;
  catalogSyncInFlight = true;
  void (async () => {
    try {
      await runCatalogSyncBody(false);
    } catch (err) {
      console.error("background catalog sync failed:", err);
    } finally {
      catalogSyncInFlight = false;
    }
  })();
}

export async function ensureCatalogSynced(force: boolean = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastSyncCheckMemory < 300_000 && L1_CACHE.size > 0) {
    return;
  }
  lastSyncCheckMemory = now;
  if (!force) {
    // A cold process used to await discovery for every provider before its
    // first route/test could proceed. Static hints are enough to rank and
    // sweep immediately; discovered catalog rows refresh in the background.
    if (L1_CACHE.size === 0) await seedCatalogHints();
    if (Deno.env.get("KONO_CATALOG_DISCOVERY") !== "0") {
      startBackgroundCatalogSync();
    }
    return;
  }
  await runCatalogSyncBody(true);
}
