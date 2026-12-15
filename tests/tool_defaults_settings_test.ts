// Customizable tool defaults (bulk save/clear) + simplified settings
// (advanced color wells collapsed, Tools settings section present).
import { app } from "../main.ts";

const assert = (cond: unknown, msg: string) => { if (!cond) throw new Error(msg); };
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const SECRET = "tool-defaults-test-admin";
const ADMIN = { "x-admin-secret": SECRET, "content-type": "application/json" };

async function call(method: string, path: string, body?: unknown) {
  const res = await app.fetch(new Request(`https://router.test${path}`, {
    method, headers: ADMIN,
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: res.status, data: await res.json().catch(() => null) as any };
}

test("tool defaults: bulk save replaces set, clear-all empties, single still works", async () => {
  const prev = Deno.env.get("ADMIN_SECRET");
  Deno.env.set("ADMIN_SECRET", SECRET);
  const tool = `defaults_probe_${Date.now()}`;
  try {
    let r = await call("POST", `/v1/tools/${tool}/parameter-defaults`, { defaults: { limit: 5, query: "x" } });
    assert(r.status === 200, `bulk save ${r.status}`);
    r = await call("GET", `/v1/tools/${tool}/parameter-defaults`);
    assert(r.data.defaults.limit === 5 && r.data.defaults.query === "x", "bulk defaults stored");
    // Replace: old keys gone.
    r = await call("POST", `/v1/tools/${tool}/parameter-defaults`, { defaults: { limit: 9 } });
    r = await call("GET", `/v1/tools/${tool}/parameter-defaults`);
    assert(r.data.defaults.limit === 9 && !("query" in r.data.defaults), "bulk replace drops old keys");
    // Invalid parameter name rejected.
    r = await call("POST", `/v1/tools/${tool}/parameter-defaults`, { defaults: { "a/b": 1 } });
    assert(r.status === 400, `invalid param 400, got ${r.status}`);
    // Single form still works.
    r = await call("POST", `/v1/tools/${tool}/parameter-defaults`, { parameter: "mode", value: "fast" });
    assert(r.status === 200, "single save");
    // Clear all.
    r = await call("DELETE", `/v1/tools/${tool}/parameter-defaults`);
    assert(r.status === 200 && r.data.cleared === 2, `clear all, got ${JSON.stringify(r.data)}`);
    r = await call("GET", `/v1/tools/${tool}/parameter-defaults`);
    assert(Object.keys(r.data.defaults).length === 0, "defaults empty after clear");
  } finally {
    if (prev === undefined) Deno.env.delete("ADMIN_SECRET");
    else Deno.env.set("ADMIN_SECRET", prev);
  }
});

Deno.test("settings: Tools section + advanced collapse wiring present", async () => {
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  assert(html.includes('data-settings-target="settings-tools"'), "Tools nav entry");
  assert(html.includes('id="settings-tools"') && html.includes('id="tool-defaults-list"'), "Tools section");
  const tools = await Deno.readTextFile(new URL("../ui/tools.js", import.meta.url));
  assert(tools.includes("save-defaults") && tools.includes("clear-defaults"), "detail default actions");
  assert(tools.includes("renderToolSettings"), "settings render");
  const prefs = await Deno.readTextFile(new URL("../ui/preferences-view.js", import.meta.url));
  assert(prefs.includes("ADVANCED_PREFERENCE") && prefs.includes("set-advanced"), "advanced collapse");
  assert(prefs.includes('"improve", "improveInterval"'), "dead boost settings unrendered");
});
