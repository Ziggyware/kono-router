/** Admin-only, non-secret operational settings. Values are process-local
 *  (lost on restart); deployment KONO_* variables are the persistent
 *  configuration. Disabled without an admin credential.
 *
 *  One atomic transaction per PUT: the entire patch is validated against
 *  the rule table (names, ranges, cross-field invariants) before the
 *  process environment is touched — a bad patch rejects whole, applies
 *  nothing. DELETE restores every runtime-overridden value to its
 *  deployment (startup) configuration. */
import type { Hono } from "hono";
import { adminConfigured, verifyAdminCredential, warmAdminPassword } from "../engine/admin-password.ts";
import { runtimeSettingsSnapshot, updateRuntimeSettings } from "../engine/runtime-settings.ts";

export function registerAdminSettingsRoutes(app: Hono) {
  const gate: Parameters<Hono['use']>[1] = async (c, next) => {
    c.header("Cache-Control", "no-store");
    await warmAdminPassword();
    if (!adminConfigured()) return c.json({ error: { message: "Settings are disabled: configure ADMIN_SECRET on the server, or set an admin password in the Tools tab." } }, 403);
    if (!(await verifyAdminCredential(c.req.header("x-admin-secret") ?? ""))) return c.json({ error: { message: "Admin authentication required: admin password incorrect." } }, 401);
    await next();
  };
  app.use("/v1/admin/settings", gate);
  app.get("/v1/admin/settings", (c) => c.json(runtimeSettingsSnapshot()));
  app.put("/v1/admin/settings", async (c) => {
    if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) return c.json({ error: { message: "Use application/json." } }, 415);
    const body = await c.req.json().catch(() => null);
    try {
      return c.json(updateRuntimeSettings(body));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid settings.";
      return c.json({ error: { message } }, message === "Settings changed; reload before applying." ? 409 : 400);
    }
  });
  // DELETE restores the deployment (env) configuration for every setting
  // this process overrode at runtime. Deployment values are untouched.
  app.delete("/v1/admin/settings", (c) => {
    const snapshot = runtimeSettingsSnapshot();
    const overridden = snapshot.settings.filter((s) => s.source === "runtime").map((s) => s.name);
    if (!overridden.length) return c.json(snapshot);
    try {
      return c.json(updateRuntimeSettings({
        revision: snapshot.revision,
        values: Object.fromEntries(overridden.map((name) => [name, null])),
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Restore failed.";
      return c.json({ error: { message } }, 400);
    }
  });
}
