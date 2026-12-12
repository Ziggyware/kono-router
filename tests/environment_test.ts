import { Hono } from "hono";
import { registerEnvironmentRoutes } from "../routes/environment.ts";
import { runtimeSettingsSnapshot, updateRuntimeSettings } from "../engine/runtime-settings.ts";
import { timeoutSetting } from "../engine/dispatch/timeouts.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok { if (!ok) throw new Error(message); }
const key = "KONO_UPSTREAM_STALL_CHECKPOINT_MS";
function revision() { return runtimeSettingsSnapshot().revision; }
function fails(values: unknown) {
  const before = Deno.env.get(key);
  try { updateRuntimeSettings({ revision: revision(), values }); throw new Error("expected validation failure"); }
  catch (error) { assert(!String(error).includes("expected validation failure")); }
  assert(before === Deno.env.get(key), "invalid transaction changed env");
}
Deno.test("runtime settings validate allowlist, integers, ranges and atomic cross-field changes", () => {
  const before = Deno.env.get(key);
  try {
    for (const value of [0, -1, 1.1, "300", "", true, NaN, Infinity, 1_800_001]) fails({ [key]: value });
    for (const name of ["ADMIN_SECRET", "ROUTER_API_KEY", "KONO_EMBED_KEY", "PORT", "KONO_EMBED_URL", "__proto__"]) {
      fails(JSON.parse(`{"${key}":333,"${name}":1}`));
    }
    fails({ [key]: 333, KONO_CHAT_KILL_FLOOR_SMART_MS: 9000, KONO_CHAT_KILL_CEIL_SMART_MS: 8000 });
    const oldRevision = revision();
    updateRuntimeSettings({ revision: oldRevision, values: { [key]: 321 } });
    assert(timeoutSetting(key, 15_000) === 321, "live environment did not change");
    try { updateRuntimeSettings({ revision: oldRevision, values: { [key]: 222 } }); throw new Error("expected conflict"); }
    catch (error) { assert(String(error).includes("reload before applying")); }
    updateRuntimeSettings({ revision: revision(), values: { [key]: null } });
    assert(Deno.env.get(key) === before, "restore should return startup env");
  } finally {
    updateRuntimeSettings({ revision: revision(), values: { [key]: null } });
  }
});

Deno.test("environment API requires explicitly configured admin, never returns secrets, and disables caching", async () => {
  const original = Deno.env.get("ADMIN_SECRET");
  const app = new Hono(); registerEnvironmentRoutes(app);
  const call = (method = "GET", token = "", body?: unknown) => app.request("/v1/admin/environment", {
    method, headers: { "x-admin-secret": token, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    Deno.env.delete("ADMIN_SECRET");
    assert((await call()).status === 403);
    assert((await call("PUT", "", { revision: revision(), values: { [key]: 12 } })).status === 403);
    Deno.env.set("ADMIN_SECRET", "test-admin-not-a-real-secret");
    assert((await call()).status === 401);
    assert((await call("PUT", "wrong", {})).status === 401);
    const response = await call("GET", "test-admin-not-a-real-secret");
    assert(response.status === 200 && response.headers.get("cache-control") === "no-store");
    const text = await response.text();
    assert(!text.includes("test-admin-not-a-real-secret") && !text.includes("ADMIN_SECRET") && !text.includes("KONO_EMBED_KEY"));
    assert((await call("PUT", "test-admin-not-a-real-secret", { revision: revision(), values: { [key]: 456 } })).status === 200);
    assert(timeoutSetting(key, 1) === 456);
    assert((await call("PUT", "test-admin-not-a-real-secret", { revision: -1, values: { [key]: 123 } })).status === 409);
    assert((await call("PUT", "test-admin-not-a-real-secret", { revision: revision(), values: { ADMIN_SECRET: 123 } })).status === 400);
    const wrongType = await app.request("/v1/admin/environment", { method: "PUT", headers: { "x-admin-secret": "test-admin-not-a-real-secret" }, body: "{}" });
    assert(wrongType.status === 415);
  } finally {
    updateRuntimeSettings({ revision: revision(), values: { [key]: null } });
    if (original === undefined) Deno.env.delete("ADMIN_SECRET"); else Deno.env.set("ADMIN_SECRET", original);
  }
});
