/** Admin-only, non-secret ONNX fallback configuration. Values are
 *  process-local (lost on restart); deployment KONO_ONNX_* variables are
 *  the persistent configuration. Disabled without an admin credential. */
import type { Hono } from "hono";
import { adminConfigured, verifyAdminCredential, warmAdminPassword } from "../engine/admin-password.ts";
import { onnxConfigView, resetOnnxConfig, updateOnnxConfig } from "../engine/onnx-config.ts";
import { onnxModelLoaded, onnxUnloadCount } from "../engine/onnx-chat.ts";

export function registerOnnxRoutes(app: Hono) {
  const gate: Parameters<Hono['use']>[1] = async (c, next) => {
    c.header("Cache-Control", "no-store");
    await warmAdminPassword();
    if (!adminConfigured()) return c.json({ error: { message: "ONNX settings are disabled: configure ADMIN_SECRET on the server, or set an admin password in the Tools tab." } }, 403);
    if (!(await verifyAdminCredential(c.req.header("x-admin-secret") ?? ""))) return c.json({ error: { message: "Admin authentication required: admin password incorrect." } }, 401);
    await next();
  };
  app.use("/v1/admin/onnx", gate);
  app.get("/v1/admin/onnx", (c) => c.json({ ...onnxConfigView(), runtime: { model_loaded: onnxModelLoaded(), unloads: onnxUnloadCount() } }));
  app.put("/v1/admin/onnx", async (c) => {
    if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) return c.json({ error: { message: "Use application/json." } }, 415);
    const body = await c.req.json().catch(() => null);
    try {
      return c.json(updateOnnxConfig(body));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid settings.";
      return c.json({ error: { message } }, message === "Settings changed; reload before applying." ? 409 : 400);
    }
  });
  // DELETE restores the deployment (env) configuration for every setting.
  app.delete("/v1/admin/onnx", (c) => c.json(resetOnnxConfig()));
}
