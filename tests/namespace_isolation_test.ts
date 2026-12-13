import { strict as assert } from "node:assert";
import { app } from "../main.ts";
import { executeTool, listTools, toToolSpecs } from "../tools.ts";
import { forgeTool, retireForgedTool } from "../engine/mesh/forged.ts";
import { retrieveTools } from "../compiler/retrieve.ts";
import { parsePlan } from "../compiler/plan.ts";
import { executeOwnedToolCalls } from "../routes/dispatch/guard.ts";
import { atomicUpdateToolSkill, getToolSkillRecord } from "../engine/dispatch/skills.ts";
import { NamespaceDeniedError, store } from "../toolbox/store.ts";
import { TOOL_SKILLS, kv } from "../state.ts";
import { TOOL_SKILL_PREFIX } from "../constants.ts";
import { emptyToolSkill } from "../tools.ts";

// Real namespace isolation (Packet 3): namespaces are an enforced boundary,
// not a string prefix convention. Every test uses fresh UUID namespaces so
// runs never collide in the shared test KV, and every forged tool is retired.

const SUFFIX = crypto.randomUUID().slice(0, 8);
const NS_A = `nsa_${SUFFIX}`;
const NS_B = `nsb_${SUFFIX}`;
const NS_C = `nsc_${SUFFIX}`;

const codeFor = (who: string) => `return { from: "${who}" };`;

async function forgeProbe(ns: string, who: string) {
  return await forgeTool({
    name: `probe_${SUFFIX}`,
    description: `namespace probe ${who}`,
    code: codeFor(who),
    parameters: { type: "object", properties: {} },
  }, "human", ns);
}

async function runProbe(ns: string) {
  return await executeTool(`probe_${SUFFIX}`, {}, { caps: { kv, namespace: ns } });
}

Deno.test("namespace isolation: same tool name resolves independently per namespace", async () => {
  await forgeProbe(NS_A, "A");
  await forgeProbe(NS_B, "B");
  try {
    const a = await runProbe(NS_A);
    assert.equal(a.ok, true, `A failed: ${JSON.stringify(a)}`);
    assert.equal((a.result as { from: string }).from, "A");
    const b = await runProbe(NS_B);
    assert.equal(b.ok, true, `B failed: ${JSON.stringify(b)}`);
    assert.equal((b.result as { from: string }).from, "B");
  } finally {
    await retireForgedTool(`probe_${SUFFIX}`, NS_A);
    await retireForgedTool(`probe_${SUFFIX}`, NS_B);
  }
});

Deno.test("namespace isolation: wire projection shows each namespace its own forged def", async () => {
  // Same name in two namespaces with different descriptions AND parameters,
  // over a shared def of the same name: the projection must apply the same
  // local-then-shared rule as the registry, never another namespace's def.
  const name = `leakprobe_${SUFFIX}`;
  const paramsShared = { type: "object", properties: { shared_only: { type: "string" } }, additionalProperties: false };
  const paramsA = { type: "object", properties: { alpha_only: { type: "string" } }, additionalProperties: false };
  const paramsB = { type: "object", properties: { beta_only: { type: "string" } }, additionalProperties: false };
  await forgeTool({ name, description: "SHARED-DESC", code: codeFor("shared"), parameters: paramsShared }, "human");
  await forgeTool({ name, description: "ALPHA-PRIVATE-DESC", code: codeFor("A"), parameters: paramsA }, "human", NS_A);
  await forgeTool({ name, description: "BETA-PRIVATE-DESC", code: codeFor("B"), parameters: paramsB }, "human", NS_B);
  type FnSpec = { name: string; description: string; parameters: { properties?: Record<string, unknown> } };
  const specFor = (ns: string | undefined) => {
    const specs = toToolSpecs(ns === undefined ? { names: [name] } : { names: [name], namespace: ns }) as Array<{ function: FnSpec }>;
    assert.equal(specs.length, 1, `expected one spec for ${ns ?? "<global>"}, got ${specs.length}`);
    return specs[0].function;
  };
  try {
    // Registry listing (Packet 3, already scoped): each namespace sees its own def.
    assert.equal(listTools(NS_A).find((t) => t.name === name)?.description, "ALPHA-PRIVATE-DESC");
    assert.equal(listTools(NS_B).find((t) => t.name === name)?.description, "BETA-PRIVATE-DESC");
    assert.equal(listTools(NS_C).find((t) => t.name === name)?.description, "SHARED-DESC");
    // Wire projection: each namespace sees its own description and parameters.
    const a = specFor(NS_A);
    assert.equal(a.description, "ALPHA-PRIVATE-DESC");
    assert.ok("alpha_only" in (a.parameters.properties ?? {}), "alpha params missing from alpha projection");
    assert.ok(!("beta_only" in (a.parameters.properties ?? {})), "beta params leaked into alpha projection");
    const b = specFor(NS_B);
    assert.equal(b.description, "BETA-PRIVATE-DESC");
    assert.ok("beta_only" in (b.parameters.properties ?? {}), "beta params missing from beta projection");
    assert.ok(!("alpha_only" in (b.parameters.properties ?? {})), "alpha params leaked into beta projection");
    // A namespace with no own def still sees the shared fallback.
    const c = specFor(NS_C);
    assert.equal(c.description, "SHARED-DESC");
    assert.ok("shared_only" in (c.parameters.properties ?? {}), "shared params missing from fallback projection");
    // No namespace keeps the old global view (shared wins the sort).
    assert.equal(specFor(undefined).description, "SHARED-DESC");
    // HTTP level: GET /v1/tools as beta shows BETA's def in both the
    // registry list and the wire projection — never alpha's.
    const res = await app.request("/v1/tools", { headers: { "x-kono-session": NS_B } });
    assert.equal(res.status, 200, `GET /v1/tools failed: ${res.status}`);
    const body = await res.json() as {
      data: Array<{ name: string; description: string; parameters?: { properties?: Record<string, unknown> } }>;
      wire: { tools: Array<{ function: FnSpec }> };
    };
    assert.equal(body.data.find((t) => t.name === name)?.description, "BETA-PRIVATE-DESC");
    const wire = body.wire.tools.find((s) => s.function.name === name);
    assert.ok(wire, "wire projection missing leakprobe");
    assert.equal(wire.function.description, "BETA-PRIVATE-DESC");
    assert.ok("beta_only" in (wire.function.parameters.properties ?? {}), "beta params missing from HTTP wire projection");
    assert.ok(!("alpha_only" in (wire.function.parameters.properties ?? {})), "alpha params leaked into HTTP wire projection");
  } finally {
    await retireForgedTool(name, NS_A);
    await retireForgedTool(name, NS_B);
    await retireForgedTool(name);
  }
});

Deno.test("namespace isolation: direct cross-namespace KV access through store() is refused", async () => {
  const storeA = store({ namespace: NS_A });
  await storeA.put(["secret"], "a-value");
  assert.equal(await storeA.get<string>(["secret"]), "a-value");
  // An absolute / foreign-namespace key is refused at key construction,
  // not silently re-scoped under the caller's own namespace.
  await assert.rejects(
    () => storeA.get([`t:${NS_B}`, "secret"]),
    (e: unknown) => e instanceof NamespaceDeniedError && (e as NamespaceDeniedError).code === "NAMESPACE_DENIED",
    "foreign-namespace read refused",
  );
  await assert.rejects(
    () => storeA.put([`t:${NS_B}`, "secret"], "pwned"),
    (e: unknown) => e instanceof NamespaceDeniedError,
    "foreign-namespace write refused",
  );
  await assert.rejects(
    () => storeA.list([`t:${NS_B}`]),
    (e: unknown) => e instanceof NamespaceDeniedError,
    "foreign-namespace list refused",
  );
  // The refused write never landed: B's own store sees nothing.
  assert.equal(await store({ namespace: NS_B }).get<string>(["secret"]), null);
  await storeA.del(["secret"]);
});

Deno.test("namespace isolation: a forged tool is invisible from another namespace, except the shared fallback", async () => {
  await forgeProbe(NS_A, "A");
  try {
    const fromB = await runProbe(NS_B);
    assert.equal(fromB.ok, false, "B must not execute A's tool");
    assert.equal((fromB as { code?: string }).code, "NAMESPACE_DENIED");
    const fromC = await runProbe(NS_C);
    assert.equal((fromC as { code?: string }).code, "NAMESPACE_DENIED");
  } finally {
    await retireForgedTool(`probe_${SUFFIX}`, NS_A);
  }
  // Shared fallback: forged with no namespace, visible to every namespace.
  await forgeTool({
    name: `probe_${SUFFIX}`,
    description: "shared probe",
    code: codeFor("shared"),
    parameters: { type: "object", properties: {} },
  }, "human");
  try {
    for (const ns of [NS_A, NS_B, NS_C]) {
      const r = await runProbe(ns);
      assert.equal(r.ok, true, `shared probe failed in ${ns}: ${JSON.stringify(r)}`);
      assert.equal((r.result as { from: string }).from, "shared");
    }
  } finally {
    await retireForgedTool(`probe_${SUFFIX}`);
  }
});

Deno.test("namespace isolation: tool skill records are namespaced", async () => {
  const tool = `nsk_${SUFFIX}`;
  const bump = (rec: ReturnType<typeof emptyToolSkill>) => ({ ...rec, calls: rec.calls + 1 });
  await atomicUpdateToolSkill(tool, bump, 3, NS_A);
  await atomicUpdateToolSkill(tool, bump, 3, NS_A);
  await atomicUpdateToolSkill(tool, bump, 3, NS_B);
  try {
    // Distinct KV rows per namespace.
    const rowA = await kv.get([TOOL_SKILL_PREFIX, NS_A, tool]);
    const rowB = await kv.get([TOOL_SKILL_PREFIX, NS_B, tool]);
    assert.equal((rowA.value as { calls: number } | null)?.calls, 2);
    assert.equal((rowB.value as { calls: number } | null)?.calls, 1);
    // Distinct L1 entries; B's update never touched A's record.
    const recA = getToolSkillRecord(NS_A, tool);
    const recB = getToolSkillRecord(NS_B, tool);
    assert.equal(recA?.calls, 2);
    assert.equal(recB?.calls, 1);
    assert.ok(!TOOL_SKILLS.has(tool), "L1 map is keyed by namespace, not bare tool name");
  } finally {
    await kv.delete([TOOL_SKILL_PREFIX, NS_A, tool]);
    await kv.delete([TOOL_SKILL_PREFIX, NS_B, tool]);
    TOOL_SKILLS.delete(`${NS_A}\0${tool}`);
    TOOL_SKILLS.delete(`${NS_B}\0${tool}`);
  }
  // Legacy global rows read as "shared" (read-time alias, no rewrite):
  // a pre-packet [prefix, tool] row is picked up by a shared update and
  // stays on its legacy key — no migration, no purge.
  const legacyTool = `legacy_${SUFFIX}`;
  const legacy = emptyToolSkill(legacyTool, Date.now());
  legacy.calls = 7;
  await kv.set([TOOL_SKILL_PREFIX, legacyTool], legacy);
  try {
    await atomicUpdateToolSkill(legacyTool, (rec) => ({ ...rec, calls: rec.calls + 1 }), 3, "shared");
    assert.equal(getToolSkillRecord("shared", legacyTool)?.calls, 8);
    const legacyRow = await kv.get([TOOL_SKILL_PREFIX, legacyTool]);
    assert.equal((legacyRow.value as { calls: number } | null)?.calls, 8);
    assert.equal((await kv.get([TOOL_SKILL_PREFIX, "shared", legacyTool])).value, null);
  } finally {
    await kv.delete([TOOL_SKILL_PREFIX, legacyTool]);
    TOOL_SKILLS.delete(legacyTool);
  }
});

Deno.test("namespace isolation: global rows unaffected and prior state still resumes", async () => {
  // Catalog/model/learning rows are global by design and still readable.
  const catalogKey = ["mesh_catalog_v1", `nsiso_${SUFFIX}`];
  await kv.set(catalogKey, { provider: "test", models: [`m_${SUFFIX}`] });
  try {
    assert.equal((await kv.get<{ models: string[] }>(catalogKey)).value?.models[0], `m_${SUFFIX}`);
  } finally {
    await kv.delete(catalogKey);
  }
  // A workflow created before this packet resumes in its own namespace.
  const ns = `nsiso_wf_${SUFFIX}`;
  const created = await executeTool("durable_workflow_create", {
    steps: [{ id: "a", role: "tester", task: "Perform assigned task a" }],
  }, { caps: { kv, namespace: ns } });
  assert.equal(created.ok, true, `create failed: ${JSON.stringify(created)}`);
  const id = (created.result as { run: { id: string } }).run.id;
  const status = await executeTool("durable_workflow_status", { run_id: id }, { caps: { kv, namespace: ns } });
  assert.equal(status.ok, true, `resume failed: ${JSON.stringify(status)}`);
  // …but the same run id from another namespace is refused, not silently empty.
  const foreign = await executeTool("durable_workflow_status", { run_id: id }, { caps: { kv, namespace: `${ns}-other` } });
  assert.equal(foreign.ok, false);
  assert.equal((foreign as { code?: string }).code, "NAMESPACE_DENIED");
  await executeTool("durable_workflow_delete", { run_id: id }, { caps: { kv, namespace: ns }, admin: true });
});

Deno.test("namespace isolation: router_capabilities lists only the caller's namespace def", async () => {
  // Same leak class as the wire projection (d4c0951): the listing itself
  // showed another namespace's forged-tool descriptions. Forge the same
  // name in two namespaces with different descriptions, plus a tool that
  // exists only in B so the scoped and global counts differ.
  const name = `capleak_${SUFFIX}`;
  const onlyB = `only_b_${SUFFIX}`;
  await forgeTool({ name, description: "ALPHA-CAP-DESC", code: codeFor("A"), parameters: { type: "object", properties: {} } }, "human", NS_A);
  await forgeTool({ name, description: "BETA-CAP-DESC", code: codeFor("B"), parameters: { type: "object", properties: {} } }, "human", NS_B);
  await forgeTool({ name: onlyB, description: "only in beta", code: codeFor("B"), parameters: { type: "object", properties: {} } }, "human", NS_B);
  type CapResult = { tools: Array<{ name: string; description: string }>; count: number; auto_tools: string[]; openai?: Array<{ function: { name: string; description: string } }> };
  const runCaps = async (ns: string, args: Record<string, unknown> = {}) => {
    const r = await executeTool("router_capabilities", args, { caps: { kv, namespace: ns } });
    assert.equal(r.ok, true, `router_capabilities failed in ${ns}: ${JSON.stringify(r)}`);
    return r.result as CapResult;
  };
  try {
    const a = await runCaps(NS_A);
    assert.equal(a.tools.find((t) => t.name === name)?.description, "ALPHA-CAP-DESC");
    assert.ok(!a.tools.some((t) => t.description === "BETA-CAP-DESC"), "beta description leaked into alpha listing");
    assert.ok(!a.tools.some((t) => t.name === onlyB), "beta-only tool leaked into alpha listing");
    assert.ok(!a.auto_tools.includes(onlyB), "beta-only tool leaked into alpha auto_tools");
    const b = await runCaps(NS_B);
    assert.equal(b.tools.find((t) => t.name === name)?.description, "BETA-CAP-DESC");
    assert.ok(!b.tools.some((t) => t.description === "ALPHA-CAP-DESC"), "alpha description leaked into beta listing");
    assert.ok(b.tools.some((t) => t.name === onlyB), "beta-only tool missing from beta listing");
    // No own def and no shared def: the name is absent, not another namespace's.
    const c = await runCaps(NS_C);
    assert.equal(c.tools.find((t) => t.name === name), undefined);
    // The flavour wire projection inside the same call is scoped too.
    const aw = await runCaps(NS_A, { flavor: "openai" });
    assert.equal(aw.openai?.find((s) => s.function.name === name)?.function.description, "ALPHA-CAP-DESC");
    // forge_tool's tools_total counts the caller's visible set, not the globe.
    const before = listTools(NS_A).length;
    const forged = await executeTool("forge_tool", { name: `capcount_${SUFFIX}`, description: "count probe", code: codeFor("count"), kind: "compute" }, { caps: { kv, namespace: NS_A } });
    assert.equal(forged.ok, true, `forge_tool failed: ${JSON.stringify(forged)}`);
    assert.equal((forged.result as { tools_total: number }).tools_total, before + 1);
    assert.ok((forged.result as { tools_total: number }).tools_total < listTools().length, "tools_total counted another namespace's tools");
    await retireForgedTool(`capcount_${SUFFIX}`, NS_A);
  } finally {
    await retireForgedTool(name, NS_A);
    await retireForgedTool(name, NS_B);
    await retireForgedTool(onlyB, NS_B);
    await retireForgedTool(`capcount_${SUFFIX}`, NS_A);
  }
});

Deno.test("namespace isolation: compiler retrieval and plan parsing resolve in the caller's namespace", async () => {
  // retrieveTools BM25-indexes descriptions and signatureLine shows them to
  // the planner; parsePlan validates args against the resolved schema. Both
  // used the global registry, so another namespace's def could win.
  const name = `compleak_${SUFFIX}`;
  const paramsA = { type: "object", properties: { alpha_only: { type: "string" } }, required: ["alpha_only"], additionalProperties: false };
  const paramsB = { type: "object", properties: { beta_only: { type: "string" } }, required: ["beta_only"], additionalProperties: false };
  await forgeTool({ name, description: "ALPHA-COMP-DESC zqxwv", code: codeFor("A"), parameters: paramsA }, "human", NS_A);
  await forgeTool({ name, description: "BETA-COMP-DESC jqkpt", code: codeFor("B"), parameters: paramsB }, "human", NS_B);
  try {
    // BM25 pool: a query matching only A's description finds the tool in A
    // and finds nothing of A's in B.
    const inA = retrieveTools("zqxwv", { k: 5, admin: false, fallback: [], namespace: NS_A });
    assert.equal(inA.find((t) => t.name === name)?.description, "ALPHA-COMP-DESC zqxwv");
    const inB = retrieveTools("zqxwv", { k: 5, admin: false, fallback: [], namespace: NS_B });
    assert.ok(!inB.some((t) => t.name === name), "alpha tool retrieved in beta's pool");
    assert.ok(!inB.some((t) => t.description.includes("ALPHA-COMP-DESC")), "alpha description retrieved in beta's pool");
    // Explicit names resolve in-namespace too.
    assert.equal(retrieveTools("x", { k: 5, admin: false, explicit: [name], fallback: [], namespace: NS_A }).find((t) => t.name === name)?.description, "ALPHA-COMP-DESC zqxwv");
    assert.equal(retrieveTools("x", { k: 5, admin: false, explicit: [name], fallback: [], namespace: NS_B }).find((t) => t.name === name)?.description, "BETA-COMP-DESC jqkpt");
    // Plan parsing validates args against the caller's own def's schema.
    const planA = JSON.stringify([{ id: "n1", tool: name, args: { alpha_only: "x" } }]);
    const parsedA = parsePlan(planA, new Set(), NS_A);
    assert.equal(parsedA.ok, true, `alpha plan failed in A: ${JSON.stringify(parsedA.errors)}`);
    assert.equal(parsedA.plan?.nodes[0].issues.length, 0);
    const parsedAinB = parsePlan(planA, new Set(), NS_B);
    assert.ok((parsedAinB.plan?.nodes[0].issues.length ?? 0) > 0, "alpha args validated clean against beta's schema");
    const planB = JSON.stringify([{ id: "n1", tool: name, args: { beta_only: "x" } }]);
    assert.equal(parsePlan(planB, new Set(), NS_B).plan?.nodes[0].issues.length, 0);
    assert.ok((parsePlan(planB, new Set(), NS_A).plan?.nodes[0].issues.length ?? 0) > 0, "beta args validated clean against alpha's schema");
    // No own def and no shared def: unknown tool, not another namespace's.
    const parsedC = parsePlan(planA, new Set(), NS_C);
    assert.equal(parsedC.ok, false);
    assert.ok(parsedC.errors.some((e) => e.includes("unknown tool")), `expected unknown-tool error, got ${JSON.stringify(parsedC.errors)}`);
  } finally {
    await retireForgedTool(name, NS_A);
    await retireForgedTool(name, NS_B);
  }
});

Deno.test("namespace isolation: deterministic replay uses the caller's namespace def", async () => {
  // The per-request call guard replays a successful call when the tool is
  // deterministic — but it read that flag from the global listing, so a
  // deterministic def in another namespace could replay this namespace's
  // non-deterministic tool instead of re-executing it.
  const name = `guardprobe_${SUFFIX}`;
  const counter = `const e = await api.kv.get(["n"]); const n = (typeof e.value === "number" ? e.value : 0) + 1; await api.kv.set(["n"], n); return { n };`;
  await forgeTool({ name, description: "deterministic counter", code: counter, parameters: { type: "object", properties: {} }, deterministic: true }, "human", NS_A);
  await forgeTool({ name, description: "plain counter", code: counter, parameters: { type: "object", properties: {} } }, "human", NS_B);
  const ac = new AbortController();
  const caps = { kv, namespace: NS_B };
  const nOf = (r: { messages: Array<{ content: unknown }> }) => (JSON.parse(String(r.messages[0].content)) as { n: number }).n;
  try {
    const r1 = await executeOwnedToolCalls([{ id: "g1", name, arguments: {} }], { caps, signal: ac.signal });
    assert.equal(nOf(r1), 1, `first call: ${JSON.stringify(r1.messages)}`);
    const r2 = await executeOwnedToolCalls([{ id: "g2", name, arguments: {} }], { caps, signal: ac.signal });
    assert.equal(nOf(r2), 2, `second identical call replayed instead of re-executing: ${JSON.stringify(r2.messages)}`);
  } finally {
    await retireForgedTool(name, NS_A);
    await retireForgedTool(name, NS_B);
  }
});
