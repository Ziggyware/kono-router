/** Provider key pool (admin): counts-only status + add many keys at once.
 * Added keys are stored in server KV and survive restarts/deploys.
 * Key values are never echoed back. */
import { honoApp } from "../state.ts";
import { requireAdmin } from "../engine/core.ts";
import { addPoolKeysStored, clearAddedPoolKeysStored, keyPoolStatus, warmKeyPool } from "../engine/key-pool.ts";
import { seedCatalogHints } from "../engine/providers/sync.ts";

export function registerKeyPoolRoutes() {
  honoApp.get("/v1/admin/key-pool", requireAdmin, async (c) => { await warmKeyPool(); return c.json(keyPoolStatus()); });
  honoApp.post("/v1/admin/key-pool/keys", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => null) as { provider?: unknown; keys?: unknown } | null;
    if (!body || typeof body.provider !== "string" || typeof body.keys !== "string") {
      return c.json({ error: { message: "Expected {provider, keys}." } }, 400);
    }
    if (body.keys.length > 64_000) return c.json({ error: { message: "Key blob too large." } }, 400);
    try {
      const r = await addPoolKeysStored(body.provider, body.keys);
      // Stored is not enough: seed the catalog now so the very next
      // ranked request can dispatch to this provider, instead of
      // waiting for a background sync/discovery cycle.
      await seedCatalogHints().catch(() => {});
      return c.json({ ...r, ...keyPoolStatus() });
    } catch (e) {
      return c.json({ error: { message: e instanceof Error ? e.message : "Could not add keys." } }, 400);
    }
  });
  honoApp.delete("/v1/admin/key-pool/keys", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => null) as { provider?: unknown } | null;
    if (!body || typeof body.provider !== "string") {
      return c.json({ error: { message: "Expected {provider}." } }, 400);
    }
    try {
      await clearAddedPoolKeysStored(body.provider);
      await seedCatalogHints().catch(() => {});
    } catch (e) {
      return c.json({ error: { message: e instanceof Error ? e.message : "Could not clear keys." } }, 500);
    }
    return c.json(keyPoolStatus());
  });
}
