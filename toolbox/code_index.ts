/** Local repository intelligence backed by the generated code index. */
import type { Json, ToolContext, ToolSpec } from "./types.ts";

const MAX_OUTPUT_BYTES = 4096;
const stringArg = (args: Json, key: string, max = 500): string =>
  typeof args[key] === "string" ? (args[key] as string).slice(0, max) : "";
const outputBudgetArg = (args: Json): number =>
  typeof args.max_bytes === "number" && Number.isFinite(args.max_bytes)
    ? Math.max(256, Math.min(MAX_OUTPUT_BYTES, Math.floor(args.max_bytes)))
    : MAX_OUTPUT_BYTES;
const searchBudget = (total: number): number => Math.max(256, total - 128);

async function queryIndex(name: string, args: Json, ctx: ToolContext): Promise<string> {
  if (ctx.signal.aborted) throw ctx.signal.reason ?? new DOMException("Aborted", "AbortError");
  const [{ loadEngine }, { callIndexTool }, { clipUtf8 }] = await Promise.all([
    import("../code-index/cache.ts"),
    import("../code-index/mcp.ts"),
    import("../code-index/utf8.ts"),
  ] as const);
  const engine = await loadEngine(Deno.cwd());
  if (ctx.signal.aborted) throw ctx.signal.reason ?? new DOMException("Aborted", "AbortError");
  const totalBudget = outputBudgetArg(args);
  const body = await callIndexTool(engine, name, { ...args, max_bytes: searchBudget(totalBudget) });
  const freshness = `Index: stale=${!engine.fromCache}; fingerprint=${engine.data.fingerprint}\n`;
  return clipUtf8(freshness + body, totalBudget);
}

const outputSchema = {
  max_bytes: { type: "integer", minimum: 256, maximum: MAX_OUTPUT_BYTES, default: MAX_OUTPUT_BYTES },
};
const boundedOutput = { type: "object", properties: outputSchema, additionalProperties: false };

export const codeIndexTools: ToolSpec[] = [
  {
    name: "code_overview", parallelizable: true,
    kind: "data",
    description: "Show the repository and feature map: indexed files, callables, routes, tests and size budgets. Start here to orient before broad code changes.",
    parameters: { type: "object", properties: outputSchema, additionalProperties: false },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_overview", args, ctx),
  },
  {
    name: "code_feature", parallelizable: true,
    kind: "data",
    description: "Describe a feature with its source files, implementing functions, HTTP entry points, related features and tests. Accepts a feature id or natural-language description.",
    parameters: {
      type: "object", required: ["feature"], additionalProperties: false,
      properties: { feature: { type: "string", minLength: 1, maxLength: 500 }, ...outputSchema },
    },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_feature", { ...args, feature: stringArg(args, "feature") }, ctx),
  },
  {
    name: "code_file", parallelizable: true,
    kind: "data",
    description: "Inspect a file card: purpose, size, related features, imports/importers, UI globals and load-order hazards, sections, and symbols with exact line ranges.",
    parameters: {
      type: "object", required: ["path"], additionalProperties: false,
      properties: { path: { type: "string", minLength: 1, maxLength: 500 }, ...outputSchema },
    },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_file", { ...args, path: stringArg(args, "path") }, ctx),
  },
  {
    name: "code_query", parallelizable: true,
    kind: "data",
    description: "Search this repository's indexed functions, files, features and tests. Returns exact file:line locations and compact source context; index freshness and fingerprint are explicit.",
    parameters: {
      type: "object", required: ["query"], additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1, maxLength: 1000 },
        k: { type: "integer", minimum: 1, maximum: 20, default: 6 },
        source: { type: "boolean", default: false },
        kinds: { type: "array", items: { type: "string", enum: ["symbol", "file", "feature", "test"] } },
        ...outputSchema,
      },
    },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_query", { ...args, query: stringArg(args, "query", 1000) }, ctx),
  },
  {
    name: "code_symbol", parallelizable: true,
    kind: "data",
    description: "Find a symbol by exact name or file#name. Returns signature, exact file:line span, callers/callees and optionally source within a 4 KiB limit.",
    parameters: {
      type: "object", required: ["symbol"], additionalProperties: false,
      properties: { symbol: { type: "string", minLength: 1, maxLength: 500 }, source: { type: "boolean", default: true }, ...outputSchema },
    },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_symbol", { ...args, symbol: stringArg(args, "symbol") }, ctx),
  },
  {
    name: "code_routes", parallelizable: true,
    kind: "data",
    description: "Map HTTP routes to handler file:line, owning feature, and OpenAPI parity. An empty filter lists all routes.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: { filter: { type: "string", maxLength: 300 }, ...outputSchema },
    },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_routes", { ...args, filter: stringArg(args, "filter", 300) }, ctx),
  },
  {
    name: "code_split_plan", parallelizable: true,
    kind: "data",
    description: "Analyze coupling and call-graph edges in large files to suggest safe splits, or rank repository files by split opportunity. Reports section-level dependencies, shared state and external consumers.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: { path: { type: "string", maxLength: 500 }, ...outputSchema },
    },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_split_plan", { ...args, path: stringArg(args, "path") }, ctx),
  },
  {
    name: "code_dependencies", parallelizable: true,
    kind: "data",
    description: "Trace a file's local dependencies or dependents to a bounded depth; shows imported names and distinguishes runtime from type-only edges. Use it before risky refactors.",
    parameters: {
      type: "object", required: ["path"], additionalProperties: false,
      properties: {
        path: { type: "string", minLength: 1, maxLength: 500 },
        direction: { type: "string", enum: ["imports", "imported_by", "both"], default: "both" },
        depth: { type: "integer", minimum: 1, maximum: 4, default: 1 },
        include_type_only: { type: "boolean", default: false },
        ...outputSchema,
      },
    },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_dependencies", { ...args, path: stringArg(args, "path") }, ctx),
  },
  {
    name: "code_tests", parallelizable: true,
    kind: "data",
    description: "Find indexed tests associated with a feature, source file, symbol, or test-name query. Feature-linked results are hints, not proof of direct coverage.",
    parameters: {
      type: "object", required: ["target"], additionalProperties: false,
      properties: {
        target: { type: "string", minLength: 1, maxLength: 500 },
        kind: { type: "string", enum: ["auto", "feature", "file", "symbol", "text"], default: "auto" },
        ...outputSchema,
      },
    },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_tests", { ...args, target: stringArg(args, "target") }, ctx),
  },
  {
    name: "code_audit", parallelizable: true,
    kind: "data",
    description: "Report indexed structural findings: unused imports, UI load-order hazards, runtime cycles, routes missing from OpenAPI, oversized files, and features without linked tests. Optional path scopes file-level checks.",
    parameters: {
      type: "object", properties: { path: { type: "string", maxLength: 500 }, ...outputSchema }, additionalProperties: false,
    },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_audit", { ...args, path: stringArg(args, "path") }, ctx),
  },
  {
    name: "code_cycles", parallelizable: true,
    kind: "data",
    description: "Report runtime import cycles and classic-script load-order hazards from the repository index.",
    parameters: boundedOutput,
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_cycles", args, ctx),
  },
];
