// Packet 1 acceptance: ONE tool executor — the guard, argument validation,
// retry-eligibility and error taxonomy behave identically through the three
// entry points (executeToolCalls/chat rounds, runTracedTool/REST, and
// runVariantExecution/speciation). Written BEFORE the implementation: the
// guard/variant/rawArgs tests fail on main@16fa5a0 and pass after Packet 1.
import { executeTool, toolResultContent } from "../tool-plane/execute.ts";
import { registerTool, unregisterTool } from "../tool-plane/registry.ts";
import { executeOwnedToolCalls } from "../routes/dispatch/guard.ts";
import { runTracedTool } from "../engine/dispatch/normalize.ts";
import { runVariantExecution, variantSkillSummary } from "../engine/speciation/dispatch.ts";
import type { ToolVariantDef } from "../engine/speciation/types.ts";
import type { ToolContext } from "../toolbox/types.ts";
import type { ToolSpec } from "../toolbox/types.ts";
import { startTrace } from "../trace.ts";
import type { Context } from "hono";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// KV keeps a long-lived resource open; background syncs may outlive a test.
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

function fakeContext(): Context {
  return { req: { header: (_name: string) => undefined } } as unknown as Context;
}

function variantDef(over: Partial<ToolVariantDef> & { code: string }): ToolVariantDef {
  return {
    name: "unify_variant_probe",
    variant_id: "unify_variant_probe_v1",
    parent_id: null,
    generation: 1,
    operator: "manual",
    origin: "human",
    status: "canary",
    description: "test-only variant",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    kind: "compute",
    probes: [],
    created_at: Date.now(),
    updated_at: Date.now(),
    ...over,
  };
}

function variantCtx(deadlineMs = performance.now() + 60_000): ToolContext {
  return {
    signal: new AbortController().signal,
    now: Date.now(),
    deadlineMs,
    locals: {},
  };
}

test("unified guard: runTracedTool blocks an identical repeat failure without re-executing", async () => {
  let runs = 0;
  const name = "unify_guard_fail";
  registerTool({
    name, kind: "compute", description: "test-only always-failing tool",
    parameters: { type: "object", properties: { x: { type: "number" } }, additionalProperties: false },
    run: () => { runs++; throw new Error("unify boom"); },
  });
  try {
    const ac = new AbortController();
    const span = startTrace("unify-test");
    const c = fakeContext();
    const first = await runTracedTool(c, span, { id: "t1", name, arguments: { x: 1 } }, { locals: {}, signal: ac.signal });
    assert(!first.ok && runs === 1, `first call must fail once, got ${JSON.stringify(first)} runs=${runs}`);
    const second = await runTracedTool(c, span, { id: "t2", name, arguments: { x: 1 } }, { locals: {}, signal: ac.signal });
    assert(runs === 1, `identical failure re-executed (runs=${runs})`);
    assert(!second.ok && (second.code as string) === "REPEATED_CALL", `repeat must escalate to REPEATED_CALL, got ${JSON.stringify(second)}`);
  } finally {
    unregisterTool(name);
  }
});

test("unified guard: runTracedTool replays a deterministic success without re-executing", async () => {
  let runs = 0;
  const name = "unify_guard_det";
  registerTool({
    name, kind: "compute", deterministic: true, description: "test-only deterministic tool",
    parameters: { type: "object", properties: { x: { type: "number" } }, additionalProperties: false },
    run: (args: any) => { runs++; return { n: runs, x: args.x }; },
  });
  try {
    const ac = new AbortController();
    const span = startTrace("unify-test");
    const c = fakeContext();
    const first = await runTracedTool(c, span, { id: "t1", name, arguments: { x: 7 } }, { locals: {}, signal: ac.signal });
    assert(first.ok && runs === 1, `first call must succeed once, got ${JSON.stringify(first)} runs=${runs}`);
    const second = await runTracedTool(c, span, { id: "t2", name, arguments: { x: 7 } }, { locals: {}, signal: ac.signal });
    assert(runs === 1, `deterministic repeat re-executed (runs=${runs})`);
    assert(second.ok && JSON.stringify(second.result) === JSON.stringify(first.result), "replay result must equal the first result");
  } finally {
    unregisterTool(name);
  }
});

test("unified guard: one guard state spans the chat entry and the REST entry", async () => {
  let runs = 0;
  const name = "unify_guard_xentry";
  registerTool({
    name, kind: "compute", description: "test-only cross-entry failing tool",
    parameters: { type: "object", properties: { x: { type: "number" } }, additionalProperties: false },
    run: () => { runs++; throw new Error("cross-entry boom"); },
  });
  try {
    const ac = new AbortController();
    const failed = await executeOwnedToolCalls(
      [{ id: "c1", name, arguments: { x: 3 } }],
      { signal: ac.signal },
    );
    assert(failed.executed[0]?.ok === false && runs === 1, `chat entry must fail once, got ${JSON.stringify(failed.executed)} runs=${runs}`);
    const span = startTrace("unify-test");
    const traced = await runTracedTool(fakeContext(), span, { id: "c2", name, arguments: { x: 3 } }, { locals: {}, signal: ac.signal });
    assert(runs === 1, `REST entry re-executed a call the chat entry already failed (runs=${runs})`);
    assert(!traced.ok && (traced.code as string) === "REPEATED_CALL", `REST repeat must be REPEATED_CALL, got ${JSON.stringify(traced)}`);
  } finally {
    unregisterTool(name);
  }
});

test("rawArgs validates strictly instead of skipping schema validation", async () => {
  const name = "unify_raw_args";
  const run: ToolSpec["run"] = (args: any) => ({ value: args.value });
  registerTool({
    name, kind: "compute", description: "test-only rawArgs probe",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
    run,
  });
  try {
    const bad = await executeTool(name, { value: 42 }, { rawArgs: true });
    assert(!bad.ok && bad.code === "INVALID_ARGUMENTS", `rawArgs must not skip validation, got ${JSON.stringify(bad)}`);
    const good = await executeTool(name, { value: "ok" }, { rawArgs: true });
    assert(good.ok, `valid rawArgs must execute, got ${JSON.stringify(good)}`);
  } finally {
    unregisterTool(name);
  }
});

test("variant execution validates args against the variant's own parameters", async () => {
  const def = variantDef({ code: "return { echo: args.value };" });
  let threw: unknown = null;
  try {
    await runVariantExecution(def, {}, variantCtx());
  } catch (err) {
    threw = err;
  }
  assert(threw instanceof Error && /INVALID_ARGUMENTS/.test(threw.message), `variant must reject args violating its parameters, threw: ${String(threw)}`);
  await new Promise((r) => setTimeout(r, 50));
  const summary = variantSkillSummary(def.variant_id);
  assert(summary.calls >= 1, `variant observation must be recorded, got ${JSON.stringify(summary)}`);
  assert(summary.top_errors.some((e) => e.code === "INVALID_ARGUMENTS"), `variant skill must record INVALID_ARGUMENTS, got ${JSON.stringify(summary.top_errors)}`);
});

test("variant execution enforces the variant's own timeout without extending the outer deadline", async () => {
  const def = variantDef({
    code: "await new Promise((r) => setTimeout(r, 5000)); return { slow: true };",
    timeout_ms: 100,
  });
  const started = performance.now();
  let threw: unknown = null;
  const raced = await Promise.race([
    runVariantExecution(def, { value: "x" }, variantCtx()).then(
      () => ({ done: true as const, threw: null as unknown }),
      (err: unknown) => ({ done: true as const, threw: err }),
    ),
    new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), 2000)),
  ]);
  const elapsed = performance.now() - started;
  if (!raced.done) throw new Error("variant ignored its own timeout_ms and ran past 2s");
  threw = raced.threw;
  assert(threw instanceof Error && /TIMEOUT/.test(threw.message), `slow variant must fail with a timeout, threw: ${String(threw)}`);
  assert(elapsed < 2000, `variant timeout took ${Math.round(elapsed)}ms, expected well under 2s`);
  await new Promise((r) => setTimeout(r, 50));
  const summary = variantSkillSummary(def.variant_id);
  assert(summary.top_errors.some((e) => e.code === "TIMEOUT"), `variant skill must record TIMEOUT, got ${JSON.stringify(summary.top_errors)}`);
});

test("INVALID_ARGUMENTS with repairs still carries already_auto_fixed", async () => {
  const name = "unify_autofix_pin";
  registerTool({
    name, kind: "compute", description: "test-only already_auto_fixed pin",
    parameters: {
      type: "object",
      properties: { value: { type: "string" }, n: { type: "number" } },
      required: ["value", "n"],
      additionalProperties: false,
    },
    run: () => ({ ok: true }),
  });
  try {
    // n arrives as a string and is coerced (a repair); value is missing, so
    // the call still fails — the model must be told what was already fixed.
    const execution = await executeTool(name, { n: "5" });
    assert(!execution.ok && execution.code === "INVALID_ARGUMENTS", `expected INVALID_ARGUMENTS, got ${JSON.stringify(execution)}`);
    assert((execution.repairs?.length ?? 0) > 0, `expected a recorded repair, got ${JSON.stringify(execution.repairs)}`);
    const content = toolResultContent(execution);
    const parsed = JSON.parse(content) as { already_auto_fixed?: unknown };
    assert(Array.isArray(parsed.already_auto_fixed) && parsed.already_auto_fixed.length > 0,
      `already_auto_fixed missing from ${content.slice(0, 200)}`);
  } finally {
    unregisterTool(name);
  }
});
