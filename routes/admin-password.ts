// routes/admin-password.ts — save/change the admin password from the UI.
//
// POST /v1/admin/password { current?, next }
//   - Bootstrap (no env ADMIN_SECRET, no saved password): sets the first
//     password. When ROUTER_API_KEY is configured the request must carry
//     it — otherwise anyone who finds an unconfigured deployment could
//     claim its admin tier. With no router key either, the deployment
//     is already fully open and bootstrap is allowed.
//   - Change (a credential exists): `current` must verify against the
//     env secret or the saved password. The new password is stored
//     hashed; an env ADMIN_SECRET keeps working alongside it and takes
//     precedence for recovery (change it in the host's env settings).
// GET /v1/admin/password/status → { configured, source } for UI copy.
//   Existence only — never a secret, hash, or hint of either.
//
// Every refusal names its reason; no response or log carries a secret.
import type { Hono } from "hono";
import {
  ADMIN_PASSWORD_MAX_LENGTH,
  ADMIN_PASSWORD_MIN_LENGTH,
  adminConfigured,
  adminCredentialSource,
  setAdminPassword,
  verifyAdminCredential,
  warmAdminPassword,
} from "../engine/admin-password.ts";
import { timingSafeCompare } from "../engine/core.ts";

export function registerAdminPasswordRoutes(app: Hono) {
  app.get("/v1/admin/password/status", async (c) => {
    c.header("Cache-Control", "no-store");
    await warmAdminPassword();
    return c.json({ configured: adminConfigured(), source: adminCredentialSource() });
  });

  app.post("/v1/admin/password", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
      return c.json({ error: { message: "Use application/json." } }, 415);
    }
    const body = await c.req.json().catch(() => null) as
      | { current?: unknown; next?: unknown }
      | null;
    if (!body || typeof body !== "object") {
      return c.json({ error: { message: "Send a JSON body with the new admin password." } }, 400);
    }
    const next = typeof body.next === "string" ? body.next : "";
    if (!next) {
      return c.json({ error: { message: "Enter a new admin password." } }, 400);
    }
    if (next.length < ADMIN_PASSWORD_MIN_LENGTH) {
      return c.json({
        error: { message: `Admin password is too short: use at least ${ADMIN_PASSWORD_MIN_LENGTH} characters.` },
      }, 400);
    }
    if (next.length > ADMIN_PASSWORD_MAX_LENGTH) {
      return c.json({
        error: { message: `Admin password is too long: use at most ${ADMIN_PASSWORD_MAX_LENGTH} characters.` },
      }, 400);
    }

    await warmAdminPassword();
    if (adminConfigured()) {
      const current = typeof body.current === "string" ? body.current : "";
      if (!current) {
        return c.json({
          error: { message: "Enter the current admin password to change it." },
        }, 400);
      }
      if (!(await verifyAdminCredential(current))) {
        return c.json({
          error: { message: "Current admin password is incorrect; nothing was changed." },
        }, 403);
      }
    } else {
      // Bootstrap: no admin credential exists yet. Gate the claim on
      // the router API key when the deployment has one.
      const routerKey = Deno.env.get("ROUTER_API_KEY")?.trim() ?? "";
      if (routerKey) {
        const auth = c.req.header("authorization") ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (!token || !timingSafeCompare(token, routerKey)) {
          return c.json({
            error: {
              message:
                "Setting the first admin password requires the router API key: save it under Connection first, then retry.",
            },
          }, 401);
        }
      }
    }

    try {
      await setAdminPassword(next);
    } catch {
      return c.json({
        error: { message: "Could not save the admin password: server storage failed. Try again." },
      }, 500);
    }
    return c.json({ ok: true, configured: true, source: adminCredentialSource() });
  });
}
