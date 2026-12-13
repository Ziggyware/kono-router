// Tool-usage hardening: the execute timeout cap and the per-tool disable
// kill switch (routes/tools.ts). Drives the real Hono app; no external
// network is used.
import { app } from "../main.ts";
import { registerTool, unregisterTool } from "../tools.ts";

const API: Record<string, string> = { authorization: `Bearer ${Deno.env.get("ROUTER_API_KEY") ?? "testkey"}` };
const ADMIN_SECRET = Deno.env.get("ADMIN_SECRET") ?? "test-admin-secret";
const ADMIN: Record<string, string> = { "x-admin-secret": ADMIN_SECRET };

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};

function withEnv(name: string, value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = Deno.env.get(name);
  if (value === undefined) Deno.env.delete(name);
  else Deno.env.set(name, value);
  return fn().finally(() => {
    if (prev === undefined) Deno.env.delete(name);
    else Deno.env.set(name, prev);
  });
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: any }> {
  const res = await app.fetch(new Request(`https://router.test${path}`, {
    method,
    headers: { "content-type": "application/json", ...API, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const data = await res.json().catch(() => null) as any;
  return { status: res.status, data };
}

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const PROBE = "test_usage_probe";

function registerProbe(): void {
  registerTool({
    name: PROBE,
    description: "Throwaway probe tool for tool-usage admin tests",
    parameters: { type: "object", properties: { expression: { type: "string" } } },
    kind: "compute",
    deterministic: true,
    run: (args) => `probe:${String((args as Record<string, unknown>)?.expression ?? "")}`,
  });
}

async function cleanupProbe(): Promise<void> {
  // Best-effort restore: enable (idempotent) then unregister, so a failure
  // mid-test cannot leave the probe disabled for the next file.
  await withEnv("ADMIN_SECRET", ADMIN_SECRET, async () => {
    await call("POST", `/v1/tools/${PROBE}/enable`, {}, ADMIN);
  });
  unregisterTool(PROBE);
}

Deno.test({
  name: "execute clamps timeout_ms to 30,000 and reports the effective timeout",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // Absurd request: 10,000,000 ms (2.7 hours) must be bounded to the cap.
    const capped = await call("POST", "/v1/tools/execute", {
      name: "calculate",
      arguments: { expression: "1+1" },
      timeout_ms: 10_000_000,
    });
    assert(capped.status === 200, `execute -> ${capped.status}`);
    assert(capped.data.ok === true, `capped execute not ok: ${JSON.stringify(capped.data.results)}`);
    assert(capped.data.timeout_ms === 30_000, `timeout_ms not capped: ${capped.data.timeout_ms}`);
    assert(capped.data.timeout_clamped === true, "timeout_clamped not reported");

    // A sane request passes through unchanged.
    const sane = await call("POST", "/v1/tools/execute", {
      name: "calculate",
      arguments: { expression: "1+1" },
      timeout_ms: 5000,
    });
    assert(sane.data.timeout_ms === 5000, `timeout_ms altered: ${sane.data.timeout_ms}`);
    assert(sane.data.timeout_clamped === false, "sane timeout reported as clamped");

    // No timeout sent: no override (null), per-tool default applies.
    const unset = await call("POST", "/v1/tools/execute", {
      name: "calculate",
      arguments: { expression: "1+1" },
    });
    assert(unset.data.timeout_ms === null, `unset timeout_ms not null: ${unset.data.timeout_ms}`);
    assert(unset.data.timeout_clamped === false, "unset timeout reported as clamped");
  },
});

Deno.test({
  name: "disable hides the tool from the registry listing and execute refuses it; enable restores it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    registerProbe();
    try {
      await withEnv("ADMIN_SECRET", ADMIN_SECRET, async () => {
        const listed = await call("GET", "/v1/tools", undefined, ADMIN);
        assert(listed.data.data.some((t: any) => t.name === PROBE), "probe missing from registry before disable");
        assert(listed.data.wire.tools.some((t: any) => t.function?.name === PROBE), "probe missing from wire projection before disable");

        const disabled = await call("POST", `/v1/tools/${PROBE}/disable`, {}, ADMIN);
        assert(disabled.status === 200, `disable -> ${disabled.status}`);
        assert(disabled.data.name === PROBE && disabled.data.disabled === true, `disable state wrong: ${JSON.stringify(disabled.data)}`);

        const hidden = await call("GET", "/v1/tools", undefined, ADMIN);
        assert(!hidden.data.data.some((t: any) => t.name === PROBE), "disabled tool still in registry listing");
        assert(!hidden.data.wire.tools.some((t: any) => t.function?.name === PROBE), "disabled tool still in wire projection");
        const hiddenAnthropic = await call("GET", "/v1/tools?flavor=anthropic", undefined, ADMIN);
        assert(!hiddenAnthropic.data.wire.tools.some((t: any) => t.name === PROBE), "disabled tool still in anthropic wire projection");

        const refused = await call("POST", "/v1/tools/execute", { name: PROBE, arguments: { expression: "x" } }, ADMIN);
        assert(refused.data.ok === false, "execute of a disabled tool reported ok");
        const result = refused.data.results?.[0];
        assert(result && result.ok === false, "disabled call has no error result");
        assert(result.code === "TOOL_DISABLED", `wrong refusal code: ${result.code}`);
        assert(typeof result.error === "string" && result.error.includes("disabled"), `unclear refusal: ${result.error}`);

        // Disabling an unknown tool is a 404, not a silent no-op.
        const ghost = await call("POST", "/v1/tools/no_such_tool_xyz/disable", {}, ADMIN);
        assert(ghost.status === 404, `disable of unknown tool -> ${ghost.status}`);

        const enabled = await call("POST", `/v1/tools/${PROBE}/enable`, {}, ADMIN);
        assert(enabled.status === 200, `enable -> ${enabled.status}`);
        assert(enabled.data.disabled === false, `enable state wrong: ${JSON.stringify(enabled.data)}`);

        const restored = await call("GET", "/v1/tools", undefined, ADMIN);
        assert(restored.data.data.some((t: any) => t.name === PROBE), "tool not back in registry after enable");
        const ran = await call("POST", "/v1/tools/execute", { name: PROBE, arguments: { expression: "x" } }, ADMIN);
        assert(ran.data.ok === true && ran.data.results?.[0]?.result === "probe:x", `tool did not run after enable: ${JSON.stringify(ran.data.results)}`);
      });
    } finally {
      await cleanupProbe();
    }
  },
});

Deno.test({
  name: "non-admin callers get 403 on disable/enable",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    registerProbe();
    try {
      await withEnv("ADMIN_SECRET", ADMIN_SECRET, async () => {
        const noSecret = await call("POST", `/v1/tools/${PROBE}/disable`, {});
        assert(noSecret.status === 403, `disable without secret -> ${noSecret.status}`);
        const wrongSecret = await call("POST", `/v1/tools/${PROBE}/disable`, {}, { "x-admin-secret": "wrong" });
        assert(wrongSecret.status === 403, `disable with wrong secret -> ${wrongSecret.status}`);
        const noSecretEnable = await call("POST", `/v1/tools/${PROBE}/enable`, {});
        assert(noSecretEnable.status === 403, `enable without secret -> ${noSecretEnable.status}`);

        // The 403s must not have changed anything: the tool still runs.
        const ran = await call("POST", "/v1/tools/execute", { name: PROBE, arguments: { expression: "x" } });
        assert(ran.data.ok === true, `tool refused after failed disable attempts: ${JSON.stringify(ran.data.results)}`);
      });
    } finally {
      await cleanupProbe();
    }
  },
});

Deno.test({
  name: "GET /v1/tools/disabled enumerates disabled tools for re-enable (admin only)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    registerProbe();
    try {
      await withEnv("ADMIN_SECRET", ADMIN_SECRET, async () => {
        const before = await call("GET", "/v1/tools/disabled", undefined, ADMIN);
        assert(before.status === 200, `disabled list -> ${before.status}`);
        assert(!before.data.names.includes(PROBE), "probe listed before disable");
        await call("POST", `/v1/tools/${PROBE}/disable`, {}, ADMIN);
        const listed = await call("GET", "/v1/tools/disabled", undefined, ADMIN);
        assert(listed.status === 200 && listed.data.count === listed.data.data.length, "count matches data");
        const row = listed.data.data.find((t: any) => t.name === PROBE);
        assert(row && row.disabled === true && row.known === true, `probe row wrong: ${JSON.stringify(row)}`);
        assert(row.kind === "compute" && typeof row.description === "string" && row.description.length > 0, "metadata present");
        assert(typeof row.disabled_at === "number", "disabled_at from KV row");
        assert(listed.data.names.includes(PROBE), "names carries the re-enable list");
        const noSecret = await call("GET", "/v1/tools/disabled");
        assert(noSecret.status === 403, `disabled list without secret -> ${noSecret.status}`);
        // Stale row: tool retired while disabled stays listed (known:false)
        // and enable clears it instead of 404ing forever.
        unregisterTool(PROBE);
        const stale = await call("GET", "/v1/tools/disabled", undefined, ADMIN);
        const staleRow = stale.data.data.find((t: any) => t.name === PROBE);
        assert(staleRow && staleRow.known === false && staleRow.kind === null, `stale row wrong: ${JSON.stringify(staleRow)}`);
        const cleared = await call("POST", `/v1/tools/${PROBE}/enable`, {}, ADMIN);
        assert(cleared.status === 200 && cleared.data.disabled === false, `stale enable -> ${cleared.status}`);
        const after = await call("GET", "/v1/tools/disabled", undefined, ADMIN);
        assert(!after.data.names.includes(PROBE), "stale row cleared");
        registerProbe();
      });
    } finally {
      await cleanupProbe();
    }
  },
});

test("include_disabled=1 is admin-only: disabled tools listed marked, wire still hides them", async () => {
  registerProbe();
  try {
    await withEnv("ADMIN_SECRET", ADMIN_SECRET, async () => {
      await call("POST", `/v1/tools/${PROBE}/disable`, {}, ADMIN);
      const adminList = await call("GET", "/v1/tools?include_disabled=1", undefined, ADMIN);
      const row = adminList.data.data.find((t: any) => t.name === PROBE);
      assert(row && row.disabled === true, "admin include_disabled must list the tool marked disabled");
      assert(!adminList.data.wire.tools.some((t: any) => t.function?.name === PROBE),
        "wire projection must still hide disabled tools");
      const anonList = await call("GET", "/v1/tools?include_disabled=1");
      assert(!anonList.data.data.some((t: any) => t.name === PROBE),
        "non-admin include_disabled must not reveal disabled tools");
      const plain = await call("GET", "/v1/tools", undefined, ADMIN);
      assert(!plain.data.data.some((t: any) => t.name === PROBE),
        "default admin listing still hides disabled tools");
    });
  } finally {
    await cleanupProbe();
  }
});
