// Parallel tool execution: parallelizable-marked tools run concurrently
// in segments; unmarked (mutating) calls are serial barriers. Results
// return in original call order; errors are isolated per call.
import { executeToolCalls, isParallelizableTool } from "../tool-plane/execute.ts";
import { registerTool, unregisterTool } from "../tool-plane/registry.ts";
import type { ToolSpec } from "../toolbox/types.ts";
import { loadJsdom } from "./jsdom_harness.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function probe(name: string, parallelizable: boolean, run: ToolSpec["run"]): void {
  registerTool({
    name,
    kind: "compute",
    description: "parallel execution probe",
    parameters: { type: "object", properties: { value: { type: "string" }, ms: { type: "number" } }, additionalProperties: true },
    parallelizable,
    timeoutMs: 5000,
    run,
  });
}

Deno.test("parallelizable calls overlap; results keep call order", async () => {
  const name = "parallel_probe_read";
  let active = 0, peak = 0;
  probe(name, true, async (args) => {
    active++; peak = Math.max(peak, active);
    await sleep(Number(args.ms ?? 60));
    active--;
    return { value: args.value };
  });
  try {
    const t0 = Date.now();
    const results = await executeToolCalls([
      { id: "a", name, arguments: { value: "a", ms: 90 } },
      { id: "b", name, arguments: { value: "b", ms: 30 } },
      { id: "c", name, arguments: { value: "c", ms: 60 } },
    ]);
    const wall = Date.now() - t0;
    assert(peak === 3, `expected 3 concurrent, peak was ${peak}`);
    assert(wall < 160, `wall ${wall}ms looks serial (sum 180ms)`);
    assert(results.map((r) => r.id).join(",") === "a,b,c", "result order must match call order");
    assert(results.every((r) => r.execution.ok), "all calls should succeed");
    assert(results.every((r) => r.batch?.size === 3), "batch meta size 3 on every call");
    assert(new Set(results.map((r) => r.batch?.id)).size === 1, "one shared batch id");
    // Honest overlap: b started before a ended.
    assert(results[1].started_at < results[0].ended_at, "started/ended must show real overlap");
  } finally {
    unregisterTool(name);
  }
});

Deno.test("serial call is a barrier: nothing overlaps it, order preserved", async () => {
  const read = "parallel_probe_read2";
  const write = "parallel_probe_write";
  const log: string[] = [];
  probe(read, true, async (args) => { log.push(`start:${args.value}`); await sleep(40); log.push(`end:${args.value}`); return {}; });
  probe(write, false, async () => { log.push("start:write"); await sleep(20); log.push("end:write"); return {}; });
  try {
    const results = await executeToolCalls([
      { id: "1", name: read, arguments: { value: "r1" } },
      { id: "2", name: read, arguments: { value: "r2" } },
      { id: "3", name: write, arguments: {} },
      { id: "4", name: read, arguments: { value: "r3" } },
    ]);
    const wi = log.indexOf("start:write");
    assert(log.indexOf("end:r1") < wi && log.indexOf("end:r2") < wi, `reads before barrier must finish first: ${log}`);
    assert(log.indexOf("start:r3") > log.indexOf("end:write"), `read after barrier must wait: ${log}`);
    assert(results.map((r) => r.id).join(",") === "1,2,3,4", "order preserved across barrier");
    assert(results[0].batch?.size === 2 && results[1].batch?.size === 2, "first segment batch of 2");
    assert(!results[2].batch && !results[3].batch, "serial + lone parallel call carry no batch");
  } finally {
    unregisterTool(read);
    unregisterTool(write);
  }
});

Deno.test("serial calls never overlap each other", async () => {
  const name = "parallel_probe_serial";
  let active = 0, peak = 0;
  probe(name, false, async () => { active++; peak = Math.max(peak, active); await sleep(30); active--; return {}; });
  try {
    await executeToolCalls([0, 1, 2].map((i) => ({ id: String(i), name, arguments: {} })));
    assert(peak === 1, `serial peak must be 1, was ${peak}`);
  } finally {
    unregisterTool(name);
  }
});

Deno.test("one parallel call failing does not cancel its batch-mates", async () => {
  const name = "parallel_probe_flaky";
  probe(name, true, async (args) => {
    await sleep(30);
    if (args.value === "boom") throw new Error("probe failure");
    return { value: args.value };
  });
  try {
    const results = await executeToolCalls([
      { id: "x", name, arguments: { value: "ok1" } },
      { id: "y", name, arguments: { value: "boom" } },
      { id: "z", name, arguments: { value: "ok2" } },
    ]);
    assert(results[0].execution.ok && results[2].execution.ok, "batch-mates must succeed");
    assert(!results[1].execution.ok, "failing call reports its own error");
  } finally {
    unregisterTool(name);
  }
});

Deno.test("KONO_TOOL_PARALLEL_MAX caps concurrency", async () => {
  const name = "parallel_probe_cap";
  let active = 0, peak = 0;
  probe(name, true, async () => { active++; peak = Math.max(peak, active); await sleep(40); active--; return {}; });
  Deno.env.set("KONO_TOOL_PARALLEL_MAX", "2");
  try {
    await executeToolCalls([0, 1, 2, 3, 4].map((i) => ({ id: String(i), name, arguments: {} })));
    assert(peak === 2, `cap 2 expected, peak was ${peak}`);
  } finally {
    Deno.env.delete("KONO_TOOL_PARALLEL_MAX");
    unregisterTool(name);
  }
});

Deno.test("marking: read-only built-ins parallelizable, mutating/dynamic not", async () => {
  const { toolboxTools } = await import("../toolbox/index.ts");
  const specs = new Map(toolboxTools({ validateJson: () => ({ ok: true, value: {}, issues: [] }) }).map((t) => [t.name, t]));
  for (const name of ["web_search", "web_fetch", "fs_read", "fs_list", "fs_grep", "rag_search", "memory_recall", "calculate", "skill_catalog"]) {
    assert(specs.get(name)?.parallelizable === true, `${name} must be marked parallelizable`);
  }
  for (const name of ["fs_write", "fs_patch", "fs_delete", "fs_move", "memory_write", "memory_forget", "rag_index", "http_request", "task", "clipboard", "ask_user", "agent_team"]) {
    assert(specs.get(name)?.parallelizable !== true, `${name} must stay serial`);
  }
  const dyn = "parallel_probe_dynamic";
  registerTool({
    name: dyn, kind: "compute", description: "dynamic probe", dynamic: true, parallelizable: true,
    parameters: { type: "object", properties: {} }, run: () => ({}),
  });
  try {
    assert(!isParallelizableTool(dyn), "dynamic tools are never parallelizable");
    assert(!isParallelizableTool("no_such_tool_xyz"), "unknown tools are serial");
  } finally {
    unregisterTool(dyn);
  }
});

const jsdom = loadJsdom();
Deno.test({
  name: "[ui] work label names parallel segments; call label carries parallel ×N",
  ignore: !jsdom,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const src = await Deno.readTextFile(new URL("../ui/chat-render-timeline.js", import.meta.url));
    const a = src.indexOf("// ---- transcript timeline ----");
    assert(a >= 0, "timeline slice marker");
    const fn = new Function(
      "toolDescriptor",
      `${src.slice(a)}; return { tlWorkLabel, tlCallLabel };`,
    );
    const api = fn((row: { name: string }) => `${row.name} (q) 3 results`);
    const rows = [
      { name: "web_search", parallelBatch: "pb-1", parallelSize: 3 },
      { name: "web_search", parallelBatch: "pb-1", parallelSize: 3 },
      { name: "web_search", parallelBatch: "pb-1", parallelSize: 3 },
      { name: "fs_write" },
    ];
    const label = api.tlWorkLabel(rows, {});
    assert(label.includes("web_search ×3"), `work label: ${label}`);
    assert(label.includes("parallel ×3"), `work label must name the parallel segment: ${label}`);
    const call = api.tlCallLabel(rows[0], null, {});
    assert(call.includes("parallel ×3"), `call label: ${call}`);
    const serial = api.tlCallLabel({ name: "fs_write" }, null, {});
    assert(!serial.includes("parallel"), `serial label must not claim parallel: ${serial}`);
  },
});
