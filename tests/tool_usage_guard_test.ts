// deno-lint-ignore-file no-explicit-any
/**
 * Tool-usage guard tests (packet 1): numeric-spelling REPEATED_CALL bypass,
 * batch calls past the 32-call cap, and dynamic/forged tools racing
 * stateful batches.
 *
 * Batch note: the remote executeToolCalls does not silently truncate — every
 * call gets a result, but calls past the 32-call cap return an explicit
 * BATCH_LIMIT error instead of running. The batch test below asserts exactly
 * that: 40 results for 40 calls, the first 32 executed, the rest refused
 * with BATCH_LIMIT.
 *
 * Run: deno test --allow-all tests/tool_usage_guard_test.ts
 */
import { executeToolCalls, registerTool, unregisterTool, isStatefulTool } from "../tools.ts";

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

test("guard blocks numeric respellings of a failed call (1 / 1.0 / \"1\" / \"1.0\")", async () => {
  const { executeOwnedToolCalls } = await import("../routes/dispatch/guard.ts");
  let failRuns: number = 0;
  registerTool({
    name: "guard_usage_fail",
    kind: "compute",
    description: "test-only always-failing tool",
    parameters: { type: "object", properties: { a: { type: "number" } }, additionalProperties: false },
    run: () => { failRuns++; throw new Error("usage guard boom"); },
  });
  try {
    const ac = new AbortController();
    const call = (id: string, args: unknown) => ({ id, name: "guard_usage_fail", arguments: args });
    const r1 = await executeOwnedToolCalls([call("u1", { a: 1 })], { signal: ac.signal });
    if (r1.executed[0]?.ok !== false || failRuns !== 1) throw new Error(`first failure runs=${failRuns} ${JSON.stringify(r1.executed)}`);
    // 1.0 is the same number; "1" and "1.0" are what the repair ladder coerces
    // to 1 — all three must hit the REPEATED_CALL block, not re-execute.
    for (const [id, args] of [["u2", { a: 1.0 }], ["u3", { a: "1" }], ["u4", { a: "1.0" }]] as Array<[string, unknown]>) {
      const r = await executeOwnedToolCalls([call(id, args)], { signal: ac.signal });
      if (failRuns !== 1) throw new Error(`respelling ${JSON.stringify(args)} re-executed the failing call (runs=${failRuns})`);
      if (!String(r.messages[0]?.content).includes("REPEATED_CALL")) {
        throw new Error(`respelling ${JSON.stringify(args)} not escalated: ${String(r.messages[0]?.content).slice(0, 160)}`);
      }
      if (r.executed[0]?.code !== "REPEATED_CALL") throw new Error(`respelling ${JSON.stringify(args)} code=${r.executed[0]?.code}`);
    }
    // A genuinely different argument still executes.
    await executeOwnedToolCalls([call("u5", { a: 2 })], { signal: ac.signal });
    if ((failRuns as number) !== 2) throw new Error(`changed args should execute (runs=${failRuns})`);
    // A non-numeric string is genuinely different from a number: "01" is not
    // a JSON number literal, so it must NOT collapse onto 1.
    await executeOwnedToolCalls([call("u6", { a: "01" })], { signal: ac.signal });
    if ((failRuns as number) !== 3) throw new Error(`"01" should be a distinct call (runs=${failRuns})`);
  } finally {
    unregisterTool("guard_usage_fail");
  }
});

test("a 40-call batch returns 40 results — never silently truncated", async () => {
  const calls = Array.from({ length: 40 }, (_v, i) => ({
    id: `batch-${i}`,
    name: "calculate",
    arguments: { expression: "6*7" },
  }));
  const out = await executeToolCalls(calls);
  if (out.length !== 40) throw new Error(`batch truncated: got ${out.length} results for 40 calls`);
  for (let i = 0; i < 40; i++) {
    if (out[i].id !== `batch-${i}`) throw new Error(`result ${i} has id ${out[i].id}, order not preserved`);
    if (i < 32) {
      if (!out[i].execution.ok) throw new Error(`call ${i} failed: ${JSON.stringify(out[i].execution)}`);
      if ((out[i].execution as any).result?.value !== 42) throw new Error(`call ${i} wrong value: ${JSON.stringify(out[i].execution)}`);
    } else {
      // Past the 32-call cap: an explicit BATCH_LIMIT refusal, not a drop.
      if (out[i].execution.ok) throw new Error(`call ${i} past the cap should not have run`);
      if ((out[i].execution as any).code !== "BATCH_LIMIT") throw new Error(`call ${i} wrong code: ${JSON.stringify(out[i].execution)}`);
    }
  }
});

test("dynamic (forged) tools are stateful: a write followed by a read sees the write", async () => {
  let store = "";
  registerTool({
    name: "usage_dyn_write",
    kind: "compute",
    dynamic: true,
    description: "test-only dynamic write tool",
    parameters: { type: "object", properties: { v: { type: "string" } }, additionalProperties: false },
    run: async (args: any) => {
      await new Promise((r) => setTimeout(r, 25));
      store = String(args.v);
      return { written: store };
    },
  });
  registerTool({
    name: "usage_dyn_read",
    kind: "compute",
    dynamic: true,
    description: "test-only dynamic read tool",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    run: () => ({ value: store }),
  });
  try {
    if (!isStatefulTool("usage_dyn_write") || !isStatefulTool("usage_dyn_read")) {
      throw new Error("dynamic tools are not classified stateful");
    }
    const out = await executeToolCalls([
      { id: "w1", name: "usage_dyn_write", arguments: { v: "hello" } },
      { id: "r1", name: "usage_dyn_read", arguments: {} },
    ]);
    if (!out[0].execution.ok || !out[1].execution.ok) {
      throw new Error(`batch failed: ${JSON.stringify(out.map((r) => r.execution))}`);
    }
    if ((out[1].execution as any).result?.value !== "hello") {
      throw new Error(`read raced the write: saw ${JSON.stringify((out[1].execution as any).result)}`);
    }
  } finally {
    unregisterTool("usage_dyn_write");
    unregisterTool("usage_dyn_read");
  }
});
