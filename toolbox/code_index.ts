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
    name: "code_query",
    kind: "data",
    description: "Search this repository's indexed functions, files, features and tests. Returns exact file:line locations and compact source context; index freshness and fingerprint are explicit.",
    parameters: {
      type: "object", required: ["query"], additionalProperties: false,
      properties: { query: { type: "string", minLength: 1, maxLength: 1000 }, k: { type: "integer", minimum: 1, maximum: 20, default: 6 }, source: { type: "boolean", default: false }, ...outputSchema },
    },
    timeoutMs: 60_000,
    run: (args, ctx) => queryIndex("code_query", { ...args, query: stringArg(args, "query", 1000) }, ctx),
  },
  {
    name: "code_symbol",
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
    name: "code_routes",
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
    name: "code_cycles",
    kind: "data",
    description: "Report runtime import cycles and classic-script load-order hazards from the repository index.",
    parameters: boundedOutput,
    timeoutMs: 60_000,
    run: async (args, ctx) => {
      if (ctx.signal.aborted) throw ctx.signal.reason ?? new DOMException("Aborted", "AbortError");
      const [{ loadEngine }, { clipUtf8 }] = await Promise.all([
        import("../code-index/cache.ts"), import("../code-index/utf8.ts"),
      ] as const);
      const engine = await loadEngine(Deno.cwd());
      if (ctx.signal.aborted) throw ctx.signal.reason ?? new DOMException("Aborted", "AbortError");
      const lines = ["# Runtime module cycles"];
      lines.push(...(engine.data.cycles.length ? engine.data.cycles.map((cycle) => `- ${cycle.join(" <-> ")}`) : ["None."]));
      lines.push("", "# Classic-script load-order hazards");
      const hazards = engine.data.uiLoadOrder.flatMap((path) => {
        const file = engine.data.files[path];
        return (file?.evalOrderHazards ?? []).map((hazard) => `- ${path}: ${hazard}`);
      });
      lines.push(...(hazards.length ? hazards : ["None."]));
      const freshness = `Index: stale=${!engine.fromCache}; fingerprint=${engine.data.fingerprint}\n`;
      return clipUtf8(freshness + lines.join("\n"), outputBudgetArg(args));
    },
  },
];
