// catalog-sync.ts — extracted from main.ts to keep shared state/hydration acyclic.
import { runCatalogSyncBody } from "./engine/providers/sync.ts";
import { L1_CACHE } from "./state.ts";

let lastSyncCheckMemory = 0;

let catalogSyncInFlight = false;

export async function ensureCatalogSynced(force: boolean = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastSyncCheckMemory < 60_000 && L1_CACHE.size > 0) {
    return;
  }
  lastSyncCheckMemory = now;
  if (!force && L1_CACHE.size > 0) {
    if (!catalogSyncInFlight) {
      catalogSyncInFlight = true;
      void (async () => {
        try {
          await runCatalogSyncBody(force);
        } catch (err) {
          console.error("background catalog sync failed:", err);
        } finally {
          catalogSyncInFlight = false;
        }
      })();
    }
    return;
  }
  await runCatalogSyncBody(force);
}
