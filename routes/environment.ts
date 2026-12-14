/** Admin-only, non-secret, isolate-local environment editing. Disabled without a secret. */
import type { Hono } from "hono";
import { adminConfigured, verifyAdminCredential, warmAdminPassword } from "../engine/admin-password.ts";
import { runtimeSettingsSnapshot, updateRuntimeSettings } from "../engine/runtime-settings.ts";

export function registerEnvironmentRoutes(app: Hono) {
  app.use("/v1/admin/environment", async (c, next) => {
    c.header("Cache-Control", "no-store");
    // Same fail-closed rule as requireAdmin: no admin credential
    // (env ADMIN_SECRET or saved admin password), no admin tier.
    await warmAdminPassword();
    if (!adminConfigured()) return c.json({ error: { message: "Environment editor disabled: configure ADMIN_SECRET on the server, or set an admin password in the Tools tab." } }, 403);
    if (!(await verifyAdminCredential(c.req.header("x-admin-secret") ?? ""))) return c.json({ error: { message: "Admin authentication required: admin password incorrect." } }, 401);
    await next();
  });
  app.get("/v1/admin/environment", (c) => c.json(runtimeSettingsSnapshot()));
  app.put("/v1/admin/environment", async (c) => {
    if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) return c.json({ error: { message: "Use application/json." } }, 415);
    const body = await c.req.json().catch(() => null);
    try {
      return c.json(updateRuntimeSettings(body));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid settings.";
      return c.json({ error: { message } }, message === "Settings changed; reload before applying." ? 409 : 400);
    }
  });
}
