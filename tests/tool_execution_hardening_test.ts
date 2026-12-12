import { executeTool, executeToolCalls, MAX_PARALLEL_TOOL_CALLS, MAX_TOOL_CALLS_PER_BATCH, safeStringify } from "../tool-plane/execute.ts";
import { registerTool, unregisterTool } from "../tool-plane/registry.ts";
import { parseToolArguments } from "../tool-plane/args.ts";
import { clientToolNamesFrom } from "../routes/chat/tool-names.ts";
import { userTextContext } from "../routes/chat/request-text.ts";
import type { ToolSpec } from "../toolbox/types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function testTool(name: string, run: ToolSpec["run"]): void {
  registerTool({
    name,
    kind: "compute",
    description: "test-only execution hardening probe",
    parameters: { type: "object", properties: { value: { type: "string" } }, additionalProperties: true },
    run,
  });
}

Deno.test("request helper extraction preserves client tool names and bounded user context", () => {
  const names = clientToolNamesFrom([{ type: "function", function: { name: "search" } }, { name: "calculate" }, {}, { name: "" }]);
  assert(names.join(",") === "search,calculate", `unexpected client tool names: ${names}`);
  const text = userTextContext([
    { role: "user", content: "older" },
    { role: "assistant", content: "ignored" },
    { role: "user", content: "latest" },
    { role: "user", content: { image: true } },
  ]);
  assert(text.latest === "", "latest non-text user message should remain empty text");
  assert(text.corpus === "older\nlatest\n", `user corpus changed: ${JSON.stringify(text.corpus)}`);
  assert(userTextContext([{ role: "user", content: "x".repeat(4_500) }]).corpus.length === 4_000, "request context must stay bounded");
});

Deno.test("tool execution rejects pre-aborted work without invoking the tool", async () => {
  let calls = 0;
  const name = "hardening_preabort";
  testTool(name, () => { calls++; return { ok: true }; });
  const controller = new AbortController();
  controller.abort(new Error("caller disconnected"));
  try {
    const result = await executeTool(name, {}, { signal: controller.signal });
    assert(!result.ok && result.code === "ABORTED", `unexpected result: ${JSON.stringify(result)}`);
    assert(calls === 0, `tool ran ${calls} times after cancellation`);
  } finally {
    unregisterTool(name);
  }
});

Deno.test("native JSON arguments receive the same byte cap as serialized arguments", async () => {
  const name = "hardening_native_arg_cap";
  testTool(name, () => ({ ok: true }));
  try {
    const result = await executeTool(name, { value: "x".repeat(140_000) });
    assert(!result.ok && result.code === "INVALID_ARGUMENTS", `oversize object was accepted: ${JSON.stringify(result)}`);
  } finally {
    unregisterTool(name);
  }
});

Deno.test("oversized tool batches return an explicit result for every submitted call", async () => {
  const name = "hardening_batch_cap";
  let runs = 0;
  testTool(name, () => { runs++; return { ok: true }; });
  try {
    const calls = Array.from({ length: MAX_TOOL_CALLS_PER_BATCH + 3 }, (_, i) => ({ id: `probe-${i}`, name, arguments: {} }));
    const results = await executeToolCalls(calls);
    assert(results.length === calls.length, `lost results: ${results.length}/${calls.length}`);
    assert(runs === MAX_TOOL_CALLS_PER_BATCH, `executed ${runs} calls beyond the batch budget`);
    assert(results.slice(MAX_TOOL_CALLS_PER_BATCH).every((r) => !r.execution.ok && r.execution.code === "BATCH_LIMIT"), "overflow calls need explicit BATCH_LIMIT outcomes");
  } finally {
    unregisterTool(name);
  }
});

Deno.test("argument salvage treats prototype-like keys as untrusted data", () => {
  const before = ({} as Record<string, unknown>).polluted;
  const result = parseToolArguments('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}', true);
  assert(result.ok, `valid JSON object should remain parseable: ${result.error}`);
  assert(({} as Record<string, unknown>).polluted === before, "argument parsing polluted Object.prototype");
});

Deno.test("result serialization preserves shared references and clips by UTF-8 bytes", () => {
  const shared = { value: 1 };
  assert(safeStringify({ left: shared, right: shared }) === '{"left":{"value":1},"right":{"value":1}}', "shared objects are not cycles");
  const circular: { self?: unknown } = {};
  circular.self = circular;
  assert(safeStringify(circular).includes("[circular]"), "real cycles are marked");
  const clipped = safeStringify("😀".repeat(20), 12);
  assert(new TextEncoder().encode(clipped).length <= 12, "UTF-8 output exceeded its byte budget");
  assert(typeof JSON.parse(clipped) === "string", "clipped JSON should stay parseable");
});

Deno.test("tool batches bound concurrency while preserving result order", async () => {
  const name = "hardening_parallel";
  let active = 0;
  let peak = 0;
  testTool(name, async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return { ok: true };
  });
  try {
    const calls = Array.from({ length: 24 }, (_, i) => ({ id: `parallel-${i}`, name, arguments: {} }));
    const results = await executeToolCalls(calls);
    assert(peak <= MAX_PARALLEL_TOOL_CALLS, `parallelism reached ${peak}`);
    assert(results.map((r) => r.id).join(",") === calls.map((c) => c.id).join(","), "results must remain in request order");
  } finally {
    unregisterTool(name);
  }
});

Deno.test("stateful tool calls remain serialized in a bounded batch", async () => {
  const name = "fs_hardening_serial";
  let active = 0;
  let peak = 0;
  testTool(name, async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return { ok: true };
  });
  try {
    const calls = Array.from({ length: 5 }, (_, i) => ({ id: `serial-${i}`, name, arguments: {} }));
    const results = await executeToolCalls(calls);
    assert(results.length === calls.length && peak === 1, `stateful calls overlapped (peak ${peak})`);
  } finally {
    unregisterTool(name);
  }
});

Deno.test("non-finite runtime limits fall back to safe defaults", async () => {
  const name = "hardening_bad_limits";
  testTool(name, () => ({ text: "x".repeat(100_000) }));
  try {
    const result = await executeTool(name, {}, { timeoutMs: Number.NaN, maxResultBytes: Number.POSITIVE_INFINITY });
    assert(result.ok && result.truncated, "non-finite result budget must fall back to the bounded default");
    assert(result.bytes <= 64 * 1024, `result exceeded default byte cap: ${result.bytes}`);
    // Absent budget is NOT garbage: it keeps the operational default
    // (262,144), so the same 100 KB payload must pass un-truncated.
    const noBudget = await executeTool(name, {}, { timeoutMs: 4_000 });
    assert(noBudget.ok && !noBudget.truncated, "absent result budget must keep the operational default, not the 64 KiB fallback");
    const tiny = await executeTool(name, {}, { maxResultBytes: 1 });
    assert(tiny.ok && tiny.truncated && tiny.bytes <= 256, `tiny result cap was not bounded: ${tiny.ok ? tiny.bytes : tiny.error}`);
    assert(new TextEncoder().encode(JSON.stringify(tiny.result)).length <= 256, "returned JSON object exceeded its reported budget");
  } finally {
    unregisterTool(name);
  }
});
