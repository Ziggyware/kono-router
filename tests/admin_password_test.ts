// Admin password save (Tools tab): bootstrap, change, guard behavior.
//
// Regression context (Dec 13): saving an admin password returned an
// error. Two root causes: (1) no server-side save existed at all — the
// UI could only store the secret in the browser and test it against an
// env ADMIN_SECRET the user may never have set, so the test 403'd;
// (2) guards disagreed on trimming the env value while the UI trims
// input, so an env secret pasted with trailing whitespace rejected the
// correct password forever.
// deno-lint-ignore-file no-explicit-any
import { app } from "../main.ts";
import { isAdminContext } from "../engine/dispatch.ts";
import { clearAdminPasswordForTest } from "../engine/admin-password.ts";
import { kv } from "../state.ts";
import { loadJsdom } from "./jsdom_harness.ts";

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const ROUTER_KEY = "admin-pw-test-router-key";

async function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const prev = new Map(Object.keys(vars).map((k) => [k, Deno.env.get(k)]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) Deno.env.delete(k);
    else Deno.env.set(k, v);
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
    await clearAdminPasswordForTest();
  }
}

async function call(
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; data: any }> {
  const res = await app.fetch(new Request(`https://router.test${path}`, {
    method,
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  }));
  return { status: res.status, data: await res.json().catch(() => null) as any };
}
const bearer = { authorization: `Bearer ${ROUTER_KEY}` };
const admin = (pw: string) => ({ ...bearer, "x-admin-secret": pw });

test("bootstrap: first password saves with router key, then unlocks admin routes", async () => {
  await withEnv({ ADMIN_SECRET: undefined, ROUTER_API_KEY: ROUTER_KEY }, async () => {
    await clearAdminPasswordForTest();
    const status0 = await call("GET", "/v1/admin/password/status", { headers: bearer });
    assert(status0.data.configured === false && status0.data.source === "none",
      `status before bootstrap: ${JSON.stringify(status0.data)}`);
    // Guard closed before bootstrap, refusal names both remedies.
    const before = await call("GET", "/v1/traces?limit=1", { headers: admin("whatever-123") });
    assert(before.status === 403, `traces before bootstrap -> ${before.status}`);
    assert(String(before.data.error.message).includes("Tools tab"), "refusal names the Tools tab remedy");
    // Bootstrap without the router key is refused, specifically.
    const noKey = await call("POST", "/v1/admin/password", { body: { next: "first-password" } });
    assert(noKey.status === 401, `bootstrap without router key -> ${noKey.status}`);
    assert(String(noKey.data.error.message).includes("router API key"), "bootstrap refusal names the router key");
    // Too short is refused, specifically, and saves nothing.
    const short = await call("POST", "/v1/admin/password", { headers: bearer, body: { next: "short" } });
    assert(short.status === 400 && String(short.data.error.message).includes("too short"),
      `short password: ${short.status} ${JSON.stringify(short.data)}`);
    // Bootstrap with the router key saves.
    const saved = await call("POST", "/v1/admin/password", { headers: bearer, body: { next: "first-password" } });
    assert(saved.status === 200 && saved.data.ok === true && saved.data.source === "saved",
      `bootstrap save: ${saved.status} ${JSON.stringify(saved.data)}`);
    // Stored hashed, never plaintext.
    const row = await kv.get(["admin_password_v1"]);
    assert(row.value && !JSON.stringify(row.value).includes("first-password"),
      "stored record must not contain the plaintext password");
    // Guard opens for the saved password, stays shut for others.
    const traces = await call("GET", "/v1/traces?limit=1", { headers: admin("first-password") });
    assert(traces.status === 200, `traces with saved password -> ${traces.status}`);
    const wrong = await call("GET", "/v1/traces?limit=1", { headers: admin("not-the-password") });
    assert(wrong.status === 403 && String(wrong.data.error.message).includes("incorrect"),
      `traces with wrong password: ${wrong.status} ${JSON.stringify(wrong.data)}`);
    const ctx = (h: string | null) => ({ req: { header: (n: string) => n === "x-admin-secret" ? h : null } }) as any;
    assert(isAdminContext(ctx("first-password")) === true, "isAdminContext accepts saved password");
    assert(isAdminContext(ctx("nope")) === false, "isAdminContext rejects wrong password");
  });
});

test("change requires the current password; wrong current changes nothing", async () => {
  await withEnv({ ADMIN_SECRET: undefined, ROUTER_API_KEY: ROUTER_KEY }, async () => {
    await clearAdminPasswordForTest();
    await call("POST", "/v1/admin/password", { headers: bearer, body: { next: "first-password" } });
    const missing = await call("POST", "/v1/admin/password", { headers: bearer, body: { next: "second-password" } });
    assert(missing.status === 400 && String(missing.data.error.message).includes("current"),
      `change without current: ${missing.status} ${JSON.stringify(missing.data)}`);
    const wrong = await call("POST", "/v1/admin/password", {
      headers: bearer,
      body: { current: "wrong-password", next: "second-password" },
    });
    assert(wrong.status === 403 && String(wrong.data.error.message).includes("incorrect"),
      `change with wrong current: ${wrong.status} ${JSON.stringify(wrong.data)}`);
    assert((await call("GET", "/v1/traces?limit=1", { headers: admin("first-password") })).status === 200,
      "old password still works after refused change");
    const ok = await call("POST", "/v1/admin/password", {
      headers: bearer,
      body: { current: "first-password", next: "second-password" },
    });
    assert(ok.status === 200, `change with correct current -> ${ok.status}`);
    assert((await call("GET", "/v1/traces?limit=1", { headers: admin("second-password") })).status === 200,
      "new password works after change");
    assert((await call("GET", "/v1/traces?limit=1", { headers: admin("first-password") })).status === 403,
      "old password refused after change");
  });
});

test("env ADMIN_SECRET: trailing whitespace no longer rejects the correct password", async () => {
  await withEnv({ ADMIN_SECRET: "env-secret-value \n", ROUTER_API_KEY: ROUTER_KEY }, async () => {
    await clearAdminPasswordForTest();
    // The UI trims what the user types; the server must trim the env too.
    const traces = await call("GET", "/v1/traces?limit=1", { headers: admin("env-secret-value") });
    assert(traces.status === 200, `traces with trimmed env secret -> ${traces.status} ${JSON.stringify(traces.data)}`);
    const ctx = (h: string | null) => ({ req: { header: (n: string) => n === "x-admin-secret" ? h : null } }) as any;
    assert(isAdminContext(ctx("env-secret-value")) === true, "isAdminContext trims env secret");
    const status = await call("GET", "/v1/admin/password/status", { headers: bearer });
    assert(status.data.source === "environment", `status source: ${JSON.stringify(status.data)}`);
    // Saving a password alongside env: current = env value verifies,
    // both credentials work afterwards (env = recovery precedence).
    const saved = await call("POST", "/v1/admin/password", {
      headers: bearer,
      body: { current: "env-secret-value", next: "saved-password" },
    });
    assert(saved.status === 200 && saved.data.source === "both",
      `save alongside env: ${saved.status} ${JSON.stringify(saved.data)}`);
    assert((await call("GET", "/v1/traces?limit=1", { headers: admin("saved-password") })).status === 200,
      "saved password works alongside env");
    assert((await call("GET", "/v1/traces?limit=1", { headers: admin("env-secret-value") })).status === 200,
      "env secret still works after saving a password");
  });
});

// ---------- Tools-tab UI path (real index.html section + ui/tools.js) ----------
const jsdom = loadJsdom();
const testUi = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

testUi("tools tab admin password: bootstrap save, specific errors, creds updated", async () => {
  const { JSDOM } = jsdom;
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  const start = html.indexOf('<section class="view" id="v-tools"');
  const section = html.slice(start, html.indexOf('id="v-traces"', start));
  const dom = new JSDOM(`<!doctype html><body>${section}</body>`,
    { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any, doc = w.document;
  const calls: Array<{ path: string; opts: any }> = [];
  let configured = false;
  w.$ = (s: string) => doc.querySelector(s);
  w.$$ = (s: string) => [...doc.querySelectorAll(s)];
  w.esc = (v: unknown) => String(v ?? "").replace(/[&<>\"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  w.ms = (n: number) => n.toFixed(0) + "ms";
  w.toast = () => {};
  w.enter = {};
  let storedCreds: any = { url: "https://router.test", key: "k", admin: "" };
  w.creds = () => storedCreds;
  w.store = { set: (_k: string, v: any) => { storedCreds = v; } };
  w.req = async (path: string, opts: any = {}) => {
    calls.push({ path, opts });
    if (path.startsWith("/v1/tools?")) return { data: [], skills: {}, totals: {}, agent: {}, enabled: true };
    if (path === "/v1/admin/password/status") {
      return configured ? { configured: true, source: "saved" } : { configured: false, source: "none" };
    }
    if (path === "/v1/admin/password") {
      if (opts.body.next === "reject-me-please") throw new Error("403 Current admin password is incorrect; nothing was changed.");
      configured = true;
      return { ok: true, configured: true, source: "saved" };
    }
    if (path.startsWith("/v1/traces")) return { object: "list", data: [] };
    throw new Error("unexpected " + path);
  };
  w.eval(await Deno.readTextFile(new URL("../ui/tools.js", import.meta.url)));
  const tick = () => new Promise((r) => setTimeout(r, 10));

  // Open the disclosure: bootstrap state hides the current field.
  const details = doc.querySelector("#tp-admin");
  details.open = true;
  details.dispatchEvent(new w.Event("toggle"));
  await tick();
  assert(doc.querySelector("#tp-admin-note").textContent.includes("No admin password is set"),
    "bootstrap note shown");
  assert(doc.querySelector("#tp-admin-current-row").hidden === true, "current field hidden at bootstrap");

  // Too short: specific client-side error, no request sent.
  doc.querySelector("#tp-admin-next").value = "short";
  doc.querySelector("#tp-admin-save").click();
  await tick();
  assert(doc.querySelector("#tp-admin-stat").textContent.includes("too short"), "too-short error named");
  assert(!calls.some((c) => c.path === "/v1/admin/password"), "no save request for short password");

  // Server refusal surfaces its specific message, never bare "error".
  doc.querySelector("#tp-admin-next").value = "reject-me-please";
  doc.querySelector("#tp-admin-save").click();
  await tick();
  assert(doc.querySelector("#tp-admin-stat").textContent.includes("incorrect"),
    "server refusal message shown verbatim");

  // Good save: verified, browser creds updated, fields cleared.
  doc.querySelector("#tp-admin-next").value = "brand-new-password";
  doc.querySelector("#tp-admin-save").click();
  await tick(); await tick();
  assert(doc.querySelector("#tp-admin-stat").textContent.includes("saved and verified"),
    `save confirmation: ${doc.querySelector("#tp-admin-stat").textContent}`);
  assert(storedCreds.admin === "brand-new-password", "browser connection settings updated with new password");
  assert(doc.querySelector("#tp-admin-next").value === "", "password field cleared after save");
  assert(doc.querySelector("#tp-admin-current-row").hidden === false,
    "current field appears once a password exists");
});
