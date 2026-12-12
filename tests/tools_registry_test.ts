// deno-lint-ignore-file no-explicit-any
/**
 * Toolbox tests — 1. Registry & name resolution: a coherent, wire-safe,
 * agent-grade tool set, plus schema validation with lossless coercion.
 * Kernel + capabilities, no network.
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
// 1. Registry & name resolution
// ---------------------------------------------------------------------------

Deno.test("registry: a coherent, wire-safe, agent-grade tool set", () => {
  const tools = listTools();
  assert(tools.length >= 20, `expected a broad toolbox, got ${tools.length}`);
  for (const t of tools) {
    assert(
      /^[a-z0-9_]{1,64}$/.test(t.name),
      `tool name "${t.name}" is not wire-safe`,
    );
    assert(
      t.description.length > 60,
      `${t.name} needs a description a model can act on`,
    );
    assert(
      (t.parameters as any).type === "object",
      `${t.name} parameters must be an object schema`,
    );
    assert(
      new Set(t.aliases ?? []).size === (t.aliases ?? []).length,
      `${t.name} has duplicate aliases`,
    );
  }
  for (const name of DEFAULT_AUTO_TOOLS) {
    assert(getTool(name), `DEFAULT_AUTO_TOOLS advertises missing tool ${name}`);
  }
  for (const name of ["ws_checkpoint", "ws_checkpoint_list", "ws_restore"]) {
    assert(
      autoToolsForClass("chat", DEFAULT_AUTO_TOOLS).includes(name),
      `${name} must survive class-focused tool exposure`,
    );
  }

  // The old toy set is gone; the new one is real I/O plus real computation.
  const names = new Set(tools.map((t) => t.name));
  for (
    const retired of [
      "math_evaluate",
      "math_statistics",
      "json_query",
      "json_validate",
      "json_transform",
      "text_extract",
      "text_similarity",
      "time_convert",
      "crypto_digest",
      "crypto_id",
      "encode_transform",
      "encode_jwt",
      "random_sample",
    ]
  ) {
    assert(!names.has(retired), `retired tool ${retired} is still registered`);
  }
  for (
    const needed of [
      "web_search",
      "web_fetch",
      "http_request",
      "fs_read",
      "fs_read_symbol",
      "fs_outline",
      "fs_find_refs",
      "fs_write",
      "fs_patch",
      "fs_patch_symbol",
      "fs_grep",
      "clipboard",
      "memory_write",
      "memory_recall",
      "rag_index",
      "rag_search",
      "embed",
      "task",
      "ws_checkpoint",
      "ws_restore",
      "calculate",
      "data",
      "text",
      "time",
      "crypto",
    ]
  ) {
    assert(names.has(needed), `missing capability ${needed}`);
  }
  const kinds = new Set(tools.map((t) => t.kind));
  for (
    const kind of [
      "web",
      "files",
      "memory",
      "rag",
      "vector",
      "clipboard",
      "task",
      "compute",
      "data",
      "text",
      "time",
      "crypto",
    ]
  ) {
    assert(kinds.has(kind as any), `kind ${kind} unused`);
  }

  // Every spelling a model might emit resolves to one canonical name.
  assert(
    resolveTool("math.evaluate").tool?.name === "calculate",
    "dotted alias",
  );
  assert(
    resolveTool("math-evaluate").tool?.name === "calculate",
    "kebab spelling",
  );
  assert(
    resolveTool("MathEvaluate").tool?.name === "calculate",
    "camel spelling",
  );
  assert(
    resolveTool("calculator").tool?.name === "calculate",
    "declared alias",
  );
  assert(resolveTool("read_file").tool?.name === "fs_read", "fs alias");
  assert(
    resolveTool("mem_recall").tool?.name === "memory_recall",
    "near miss resolves",
  );
  assert(
    normalizeToolName("  Router.Health!! ") === "router_health",
    "normaliser strips punctuation/case",
  );
  const unknown = resolveTool("weather_lookup");
  assert(
    unknown.tool === undefined && Array.isArray(unknown.suggestions),
    "unknown names still return suggestions",
  );
});

Deno.test("schema: validates, reports paths, and coerces only losslessly", () => {
  const schema = {
    type: "object",
    properties: {
      count: { type: "integer", minimum: 1, maximum: 10 },
      ratio: { type: "number", exclusiveMinimum: 0 },
      mode: { type: "string", enum: ["fast", "smart"], default: "fast" },
      tags: { type: "array", items: { type: "string" }, maxItems: 3 },
      nested: {
        type: "object",
        properties: { deep: { type: "boolean" } },
        required: ["deep"],
        additionalProperties: false,
      },
    },
    required: ["count"],
    additionalProperties: false,
  };
  const strict = validateJson({
    count: "5",
    ratio: 0,
    mode: "FAST",
    tags: "a,b,c,d",
    nested: { deep: "yes", extra: 1 },
  }, schema);
  assert(!strict.ok, "uncoerced payload must fail");
  assert(
    strict.issues.some((i) => i.path === "/count" && i.keyword === "type"),
    "count type issue at /count",
  );
  assert(
    strict.issues.some((i) =>
      i.path === "/ratio" && i.keyword === "exclusiveMinimum"
    ),
    "exclusiveMinimum reported",
  );
  assert(
    strict.issues.some((i) => i.path === "/tags" && i.keyword === "type"),
    "comma string is not an array without coercion",
  );

  const fixed = validateJson(
    {
      count: "5",
      ratio: "0.25",
      mode: "FAST",
      tags: "a,b,c,d",
      nested: { deep: "yes", extra: 1 },
    },
    schema,
    { coerce: true },
  );
  assert(
    fixed.ok,
    `coerced payload must validate: ${JSON.stringify(fixed.issues)}`,
  );
  assert(fixed.repairs > 0, "repairs must be recorded");
  const value: any = fixed.value;
  assert(value.count === 5, `"5" -> 5, got ${value.count}`);
  near(value.ratio, 0.25);
  assert(value.mode === "fast", "enum casing repaired");
  assert(
    Array.isArray(value.tags) && value.tags.length === 3,
    `maxItems clamp: ${JSON.stringify(value.tags)}`,
  );
  assert(value.nested.deep === true, "boolean coerced");
  assert(!("extra" in value.nested), "undeclared key dropped");

  const stringAsArray = validateJson({ tags: '["one", "two"]' }, {
    type: "object",
    properties: { tags: { type: "array", items: { type: "string" } } },
  }, { coerce: true });
  assert(
    stringAsArray.ok &&
      JSON.stringify((stringAsArray.value as any).tags) === '["one","two"]',
    `JSON array string should parse losslessly: ${
      JSON.stringify(stringAsArray)
    }`,
  );
  const singletonAsString = validateJson({ name: ["Ada"] }, {
    type: "object",
    properties: { name: { type: "string" } },
  }, { coerce: true });
  assert(
    singletonAsString.ok && (singletonAsString.value as any).name === "Ada",
    `single item array should unwrap: ${JSON.stringify(singletonAsString)}`,
  );
  const ambiguousAsString = validateJson({ name: ["Ada", "Grace"] }, {
    type: "object",
    properties: { name: { type: "string" } },
  }, { coerce: true });
  assert(
    !ambiguousAsString.ok,
    "multi-item arrays must not be silently joined into a string",
  );
});
