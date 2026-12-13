// Packet C: admin fail-closed + instant tool disable.
//
// Admin: with ADMIN_SECRET unset/empty, admin routes refuse and admin
// tools stay hidden/refuse; wrong secret refuses; correct secret works;
// non-admin routes are unaffected throughout.
//
// Disable: a disable/enable served by this instance applies to the very
// next agent-loop dispatch (executeTool) with no TTL wait, writes through
// to KV for restart persistence, survives a KV refresh (no clobber), and
// a KV write failure still applies in-process while reporting
// durable: false.
import { app } from "../main.ts";
import { executeTool, registerTool, unregisterTool } from "../tools.ts";
import { isAdminContext } from "../engine/dispatch.ts";
import {
  isToolDisabled,
  refreshDisabledTools,
  setToolDisabled,
  setToolDisabledDurable,
} from "../tool-plane/disabled.ts";
import { kv } from "../state.ts";

const API: Record<string, string> = { authorization: `Bearer ${Deno.env.get("ROUTER_API_KEY") ?? "testkey"}` };
const SECRET = "packet-c-test-admin";
const ADMIN: Record<string, string> = { "x-admin-secret": SECRET };
const PROBE = "packet_c_probe";
const KV_PREFIX = "mesh_tool_disabled_v1";

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

function withEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = Deno.env.get("ADMIN_SECRET");
  if (value === undefined) Deno.env.delete("ADMIN_SECRET");
  else Deno.env.set("ADMIN_SECRET", value);
  return fn().finally(() => {
    if (prev === undefined) Deno.env.delete("ADMIN_SECRET");
    else Deno.env.set("ADMIN_SECRET", prev);
  });
}

async function call(method: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; data: any }> {
  const res = await app.fetch(new Request(`https://router.test${path}`, {
    method,
    headers: { "content-type": "application/json", ...API, ...headers },
    body: method === "GET" ? undefined : "{}",
  }));
  return { status: res.status, data: await res.json().catch(() => null) as any };
}

function registerProbe(): void {
  registerTool({
    name: PROBE,
    description: "Throwaway probe tool for packet C tests",
    parameters: { type: "object", properties: { expression: { type: "string" } } },
    kind: "compute",
    deterministic: true,
    run: (args) => `probe:${String((args as Record<string, unknown>)?.expression ?? "")}`,
  });
}

async function cleanupProbe(): Promise<void> {
  await setToolDisabledDurable(PROBE, false).catch(() => undefined);
  await kv.delete([KV_PREFIX, PROBE]).catch(() => undefined);
  await refreshDisabledTools(true).catch(() => undefined);
  unregisterTool(PROBE);
}

test("admin routes fail closed when ADMIN_SECRET is unset, empty, or whitespace", async () => {
  registerProbe();
  try {
    for (const unset of [undefined, "", "   "] as const) {
      await withEnv(unset, async () => {
        // Sampled across every requireAdmin call-site family.
        for (const [method, path] of [
          ["POST", `/v1/tools/${PROBE}/disable`],
          ["POST", `/v1/tools/${PROBE}/enable`],
          ["GET", "/v1/traces"],
          ["GET", "/v1/tools/speciation"],
          ["GET", `/v1/tools/${PROBE}/parameter-defaults`],
          ["POST", "/v1/tools/forge"],
          ["POST", "/v1/rag/backfill"],
          ["POST", "/v1/images/probe"],
        ] as const) {
          const noHeader = await call(method, path);
          assert(noHeader.status === 403, `${method} ${path} with ADMIN_SECRET=${JSON.stringify(unset)} -> ${noHeader.status}`);
          assert(
            String(noHeader.data?.error?.message ?? "").includes("configure ADMIN_SECRET"),
            `${method} ${path} refusal does not explain the missing configuration: ${JSON.stringify(noHeader.data)}`,
          );
          // Presenting some header cannot unlock an unconfigured guard.
          const withHeader = await call(method, path, ADMIN);
          assert(withHeader.status === 403, `${method} ${path} with header but no server secret -> ${withHeader.status}`);
        }
        // The refused disable attempts changed nothing.
        assert(!isToolDisabled(PROBE), "probe disabled by a refused admin call");
        // Non-admin surface is unaffected: registry lists ordinary tools,
        // hides admin tools, and ordinary execution runs.
        const listed = await call("GET", "/v1/tools", ADMIN);
        assert(listed.status === 200, `GET /v1/tools -> ${listed.status}`);
        assert(!listed.data.data.some((t: any) => t.name === "router_trace"), "admin tool published with no admin tier");
        const ran = await call("POST", "/v1/tools/execute", ADMIN);
        assert(ran.status === 200, `execute route -> ${ran.status}`);
        const calc = await executeTool("calculate", { expression: "1+1" });
        assert(calc.ok, `ordinary tool refused with no admin tier: ${JSON.stringify(calc)}`);
        const adminTool = await executeTool("router_trace", { limit: 1 }, { admin: isAdminContext({ req: { header: () => SECRET } } as any) });
        assert(!adminTool.ok && adminTool.code === "ADMIN_REQUIRED", `admin tool ran with no admin tier: ${JSON.stringify(adminTool)}`);
      });
    }
  } finally {
    await cleanupProbe();
  }
});

test("wrong secret is refused, correct secret is allowed, refusal leaks nothing", async () => {
  registerProbe();
  try {
    await withEnv(SECRET, async () => {
      const wrong = await call("GET", "/v1/traces", { "x-admin-secret": "wrong" });
      assert(wrong.status === 403, `traces with wrong secret -> ${wrong.status}`);
      assert(!JSON.stringify(wrong.data).includes(SECRET), "refusal leaked the configured secret");
      const missing = await call("POST", `/v1/tools/${PROBE}/disable`);
      assert(missing.status === 403, `disable without header -> ${missing.status}`);
      assert(!isToolDisabled(PROBE), "probe disabled by a refused call");

      const traces = await call("GET", "/v1/traces", ADMIN);
      assert(traces.status === 200, `traces with correct secret -> ${traces.status}`);
      const speciation = await call("GET", "/v1/tools/speciation", ADMIN);
      assert(speciation.status === 200, `speciation with correct secret -> ${speciation.status}`);
      const defaults = await call("GET", `/v1/tools/${PROBE}/parameter-defaults`, ADMIN);
      assert(defaults.status === 200, `parameter-defaults with correct secret -> ${defaults.status}`);
    });

    // isAdminContext mirrors the guard in every state.
    const ctx = (header: string | null) => ({ req: { header: (h: string) => h === "x-admin-secret" ? header : null } }) as any;
    await withEnv(undefined, async () => {
      assert(isAdminContext(ctx(SECRET)) === false, "isAdminContext true with no server secret");
      assert(isAdminContext(ctx(null)) === false, "isAdminContext true with no header and no server secret");
    });
    await withEnv(SECRET, async () => {
      assert(isAdminContext(ctx(SECRET)) === true, "isAdminContext false for the correct secret");
      assert(isAdminContext(ctx("wrong")) === false, "isAdminContext true for a wrong secret");
      assert(isAdminContext(ctx(null)) === false, "isAdminContext true with no header");
    });
  } finally {
    await cleanupProbe();
  }
});

test("disable applies to the next agent-loop dispatch immediately; enable restores it; KV persists", async () => {
  registerProbe();
  try {
    await withEnv(SECRET, async () => {
      const before = await executeTool(PROBE, { expression: "x" });
      assert(before.ok, `probe refused before disable: ${JSON.stringify(before)}`);

      const disabled = await call("POST", `/v1/tools/${PROBE}/disable`, ADMIN);
      assert(disabled.status === 200 && disabled.data.disabled === true, `disable -> ${disabled.status} ${JSON.stringify(disabled.data)}`);
      assert(disabled.data.durable === true, `disable not reported durable: ${JSON.stringify(disabled.data)}`);

      // No sleep, no refresh wait: the very next dispatch is refused.
      const refused = await executeTool(PROBE, { expression: "x" });
      assert(!refused.ok && refused.code === "TOOL_DISABLED", `dispatch after disable not refused instantly: ${JSON.stringify(refused)}`);
      assert(isToolDisabled(PROBE), "isToolDisabled false right after disable");

      // Write-through: the KV row a restarted instance would hydrate from.
      const row = await kv.get([KV_PREFIX, PROBE]);
      assert(row.value !== null, "disable did not write through to KV");

      const enabled = await call("POST", `/v1/tools/${PROBE}/enable`, ADMIN);
      assert(enabled.status === 200 && enabled.data.disabled === false && enabled.data.durable === true, `enable -> ${enabled.status} ${JSON.stringify(enabled.data)}`);
      const after = await executeTool(PROBE, { expression: "x" });
      assert(after.ok && after.result === "probe:x", `dispatch after enable did not run instantly: ${JSON.stringify(after)}`);
      assert((await kv.get([KV_PREFIX, PROBE])).value === null, "enable did not delete the KV row");
    });

    // Persistence reload (restart/peer shape): a KV row alone, hydrated by
    // a refresh, disables the tool for dispatch; deleting it re-enables.
    await kv.set([KV_PREFIX, PROBE], { name: PROBE, disabled_at: Date.now() });
    await refreshDisabledTools(true);
    assert(isToolDisabled(PROBE), "KV-persisted disable not loaded by refresh");
    const refused = await executeTool(PROBE, { expression: "x" });
    assert(!refused.ok && refused.code === "TOOL_DISABLED", `dispatch of KV-loaded disabled tool not refused: ${JSON.stringify(refused)}`);
    await kv.delete([KV_PREFIX, PROBE]);
    await refreshDisabledTools(true);
    assert(!isToolDisabled(PROBE), "tool still disabled after KV row deleted and refresh");
    assert((await executeTool(PROBE, { expression: "x" })).ok, "tool did not run after KV reload enable");
  } finally {
    await cleanupProbe();
  }
});

test("a KV refresh never clobbers an in-process disable/enable", async () => {
  registerProbe();
  try {
    // In-process-only disable (no KV row): a refresh against KV must not
    // resurrect the tool. This is the race that used to cost up to 30 s.
    assert(setToolDisabled(PROBE, true), "setToolDisabled rejected the probe");
    await refreshDisabledTools(true);
    assert(isToolDisabled(PROBE), "refresh clobbered an in-process disable");
    const refused = await executeTool(PROBE, { expression: "x" });
    assert(!refused.ok && refused.code === "TOOL_DISABLED", `dispatch after refresh not refused: ${JSON.stringify(refused)}`);

    // In-process-only enable against a stale KV row likewise wins locally.
    await kv.set([KV_PREFIX, PROBE], { name: PROBE, disabled_at: Date.now() });
    assert(setToolDisabled(PROBE, false), "setToolDisabled rejected the enable");
    await refreshDisabledTools(true);
    assert(!isToolDisabled(PROBE), "refresh clobbered an in-process enable");
    assert((await executeTool(PROBE, { expression: "x" })).ok, "tool did not run after in-process enable + refresh");
  } finally {
    await cleanupProbe();
  }
});

test("KV write failure still applies in-process and reports durable: false", async () => {
  registerProbe();
  const failingStore = {
    set: () => Promise.reject(new Error("kv unavailable (test)")),
    delete: () => Promise.reject(new Error("kv unavailable (test)")),
  } as unknown as Pick<Deno.Kv, "set" | "delete">;
  try {
    const disabled = await setToolDisabledDurable(PROBE, true, failingStore);
    assert(disabled.ok && disabled.durable === false, `failed KV write not surfaced: ${JSON.stringify(disabled)}`);
    assert(typeof disabled.message === "string" && disabled.message.includes("in this process"), "failure message does not explain in-process-only state");
    assert(isToolDisabled(PROBE), "disable did not apply in-process after KV failure");
    const refused = await executeTool(PROBE, { expression: "x" });
    assert(!refused.ok && refused.code === "TOOL_DISABLED", `dispatch after failed-write disable not refused: ${JSON.stringify(refused)}`);
    // The non-durable override also survives refreshes (KV has no row).
    await refreshDisabledTools(true);
    assert(isToolDisabled(PROBE), "refresh dropped a non-durable disable");

    // A later successful durable enable clears it everywhere.
    const enabled = await setToolDisabledDurable(PROBE, false);
    assert(enabled.ok && enabled.durable === true, `durable enable failed: ${JSON.stringify(enabled)}`);
    assert(!isToolDisabled(PROBE), "tool still disabled after durable enable");
    assert((await executeTool(PROBE, { expression: "x" })).ok, "tool did not run after durable enable");
  } finally {
    await cleanupProbe();
  }
});
