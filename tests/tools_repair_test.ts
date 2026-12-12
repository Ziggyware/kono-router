// deno-lint-ignore-file no-explicit-any
/**
 * Toolbox tests — 2. The argument repair ladder: fences, prose, single quotes,
 * bare keys, Python literals, truncation. No network.
 *
 * Split from tests/tools_test.ts (Packet 3, cleanup-round-1).
 *
 * Run: deno test --unstable-kv -A tests/
 */
import {
  autoToolsForClass,
  DEFAULT_AUTO_TOOLS,
  emptyToolSkill,
  executeTool,
  executeToolCalls,
  extractJsonCandidate,
  getTool,
  listTools,
  mergeToolDeclarations,
  normalizeToolCalls,
  normalizeToolName,
  observeToolSkill,
  observeTupleToolStats,
  parseTextToolCalls,
  parseToolArguments,
  partitionToolCalls,
  registerTool,
  repairJsonText,
  resolveAutoToolNames,
  resolveTool,
  skillSummary,
  type ToolExecution,
  type ToolExecutionErr,
  type ToolExecutionOk,
  toolPreamble,
  toolRoutingBonus,
  type ToolSkillRecord,
  toStrictSchema,
  toToolSpecs,
  tupleToolCompetence,
  unregisterTool,
  validateJson,
} from "../tools.ts";
import { bytesToBase64, utf8 } from "../toolbox/util.ts";
import {
  bm25,
  chunkText,
  cosineI8,
  dequantize,
  embed,
  quantize,
  rankOf,
  rrf,
} from "../toolbox/vec.ts";
import { isPrivateProbe } from "../toolbox/web.ts";
import { stubFetch } from "./web_stub.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function fail(exec: ToolExecution): ToolExecutionErr {
  assert(
    !exec.ok,
    `expected a failure, got ${JSON.stringify(exec).slice(0, 300)}`,
  );
  return exec as ToolExecutionErr;
}
const near = (a: number, b: number, tol = 1e-6, msg = "") =>
  assert(Math.abs(a - b) <= tol, `${msg} expected ~${b}, got ${a}`);

async function run(
  name: string,
  args: unknown,
  opts: { namespace?: string; fetch?: typeof fetch } = {},
): Promise<any> {
  const exec = await executeTool(
    name,
    args,
    opts.namespace || opts.fetch
      ? { caps: { namespace: opts.namespace, fetch: opts.fetch } }
      : {},
  );
  if (!exec.ok) {
    throw new Error(
      `${name} failed: ${exec.code} ${exec.error} ${
        JSON.stringify(exec.issues ?? []).slice(0, 300)
      }`,
    );
  }
  return (exec as ToolExecutionOk).result;
}

// ---------------------------------------------------------------------------
// 2. The argument repair ladder
// ---------------------------------------------------------------------------

Deno.test("repair ladder: fences, prose, single quotes, bare keys, Python literals, truncation", () => {
  const schema = {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "integer", minimum: 1 },
    },
    required: ["query"],
    additionalProperties: false,
  };
  const cases: Array<[string, string]> = [
    ["markdown fence", '```json\n{"query": "hello", "limit": 5}\n```'],
    [
      "prose wrapper",
      'Sure! Here you go: {"query": "hello", "limit": 5} — hope that helps.',
    ],
    ["single quotes", "{'query': 'hello', 'limit': 5}"],
    ["bare keys", '{query: "hello", limit: 5}'],
    ["python literals", '{"query": "hello", "limit": 5, "flag": None}'],
    ["trailing commas", '{"query": "hello", "limit": 5,}'],
    ["comments", '{\n// the query\n"query": "hello",\n"limit": 5\n}'],
  ];
  for (const [label, raw] of cases) {
    const parsed = parseToolArguments(raw, schema);
    assert(parsed.repaired, `${label}: expected a repair`);
    assert(
      parsed.ok,
      `${label}: ladder must satisfy the schema (${parsed.error ?? ""})`,
    );
    assert((parsed.value as any).query === "hello", `${label}: query lost`);
  }
  const double = parseToolArguments(
    '"{\\"query\\": \\"hello\\", \\"limit\\": 5}"',
    schema,
  );
  assert(
    double.strategy === "double-decode" && double.ok,
    `double-decode: ${double.strategy}`,
  );

  const truncated = parseToolArguments('{"query": "hello", "lim', schema);
  assert(truncated.ok, `truncated args must survive (${truncated.error})`);
  assert(
    truncated.repairs.includes("truncated"),
    `repairs should mention truncation: ${truncated.repairs}`,
  );
  assert(
    (truncated.value as any).query === "hello" &&
      (truncated.value as any).lim === undefined,
    "half-written key dropped",
  );

  const salvage = parseToolArguments(
    'query = "hello"; limit: 5   <<<not json>>>',
    schema,
  );
  assert(
    salvage.strategy === "salvage" && (salvage.value as any).query === "hello",
    `salvage: ${salvage.strategy}`,
  );
  assert(
    parseToolArguments('{"query":"hi"}', schema).strategy === "strict",
    "valid JSON is never rewritten",
  );
  assert(
    parseToolArguments({ query: "hi" }, schema).strategy === "native",
    "objects skip parsing",
  );
  assert(
    parseToolArguments("", schema).strategy === "empty",
    "empty arguments are distinct",
  );
  assert(
    !parseToolArguments('{"limit": 5}', schema).ok,
    "missing required key still fails",
  );
  assert(
    extractJsonCandidate('```json\n{"a":1}\n```') === '{"a":1}',
    "fence extraction",
  );
  assert(
    repairJsonText("{a: 'b',}").text === '{"a": "b"}',
    `repairJsonText: ${repairJsonText("{a: 'b',}").text}`,
  );
});
