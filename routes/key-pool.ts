/** Provider key pool (admin): counts-only status + add many keys at once.
 * Added keys live in process memory only (lost on restart — persist via
 * `<PREFIX>_API_KEYS` env). Key values are never echoed back. */
import { honoApp } from "../state.ts";
import { requireAdmin } from "../engine/core.ts";
import { addPoolKeys, clearAddedPoolKeys, keyPoolStatus } from "../engine/key-pool.ts";

export function registerKeyPoolRoutes() {
  honoApp.get("/v1/admin/key-pool", requireAdmin, (c) => c.json(keyPoolStatus()));
  honoApp.post("/v1/admin/key-pool/keys", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => null) as { provider?: unknown; keys?: unknown } | null;
    if (!body || typeof body.provider !== "string" || typeof body.keys !== "string") {
      return c.json({ error: { message: "Expected {provider, keys}." } }, 400);
    }
    if (body.keys.length > 64_000) return c.json({ error: { message: "Key blob too large." } }, 400);
    try {
      const r = addPoolKeys(body.provider, body.keys);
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
    clearAddedPoolKeys(body.provider);
    return c.json(keyPoolStatus());
  });
}
