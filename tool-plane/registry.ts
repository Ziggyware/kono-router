import { registerToolParameters } from "../engine/tool-settings.ts";
import { registerToolTimeout } from "../engine/operational-settings.ts";
import { modelSimilarity } from "../math.ts";
import type { ToolSpec } from "../toolbox/types.ts";
import type { JsonValue, SchemaIssue } from "../tools-schema.ts";
import type { ParseStrategy } from "./args.ts";

export interface ToolExecutionOk {
  ok: true;
  tool: string;
  result: JsonValue;
  ms: number;
  strategy: ParseStrategy;
  /** True only when the caller's payload had to be fixed; declared defaults do
   *  not count, so this is the honest "the model damaged its call" signal. */
  repaired: boolean;
  repairs: string[];
  issues: SchemaIssue[];
  truncated: boolean;
  bytes: number;
}



export interface ToolExecutionErr {
  ok: false;
  tool: string | null;
  code: "UNKNOWN_TOOL" | "ADMIN_REQUIRED" | "INVALID_ARGUMENTS" | "TOOL_ERROR" | "TIMEOUT" | "ABORTED" | "RESULT_TOO_LARGE" | "BATCH_LIMIT" | "REPEATED_CALL" | "TOOL_NOT_DECLARED";
  error: string;
  ms: number;
  strategy?: ParseStrategy;
  repaired?: boolean;
  repairs?: string[];
  issues?: SchemaIssue[];
  suggestions?: Array<{ name: string; score: number }>;
}



export type ToolExecution = ToolExecutionOk | ToolExecutionErr;



const REGISTRY = new Map<string, ToolSpec>();


const ALIASES = new Map<string, string>();


/** Underscore-collapsed index: `MathEvaluate`, `math-evaluate` and
 *  `math_evaluate` are the same tool, and similarity matching cannot see that. */
const SQUASHED = new Map<string, string>();



/** Canonical wire-safe form: `router.health`, `router-health` and
 *  `RouterHealth` all collapse to `router_health`. */
export function normalizeToolName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
}



export function defineTool(spec: ToolSpec): ToolSpec {
  const canonical = normalizeToolName(spec.name);
  if (!/^[a-z0-9_]{1,64}$/.test(canonical)) throw new Error(`invalid tool name: ${spec.name}`);
  return { ...spec, name: canonical };
}



export function registerTool(spec: ToolSpec): ToolSpec {
  const tool = defineTool(spec);
  registerToolParameters(tool);
  if (!tool.dynamic) registerToolTimeout(tool.name, tool.timeoutMs ?? 4000);
  REGISTRY.set(tool.name, tool);
  ALIASES.set(tool.name, tool.name);
  SQUASHED.set(tool.name.replace(/_/g, ""), tool.name);
  for (const alias of spec.aliases ?? []) {
    const key = normalizeToolName(alias);
    if (!key) continue;
    SQUASHED.set(key.replace(/_/g, ""), tool.name);
    if (!REGISTRY.has(key)) ALIASES.set(key, tool.name);
  }
  return tool;
}



export function registerTools(specs: ToolSpec[]): ToolSpec[] {
  return specs.map(registerTool);
}



export function unregisterTool(name: string): boolean {
  const canonical = normalizeToolName(name);
  const existing = REGISTRY.get(canonical);
  if (!existing) return false;
  REGISTRY.delete(canonical);
  for (const [alias, target] of [...ALIASES]) if (target === canonical) ALIASES.delete(alias);
  for (const [key, target] of [...SQUASHED]) if (target === canonical) SQUASHED.delete(key);
  return Boolean(existing);
}



export function listTools(): ToolSpec[] {
  return [...REGISTRY.values()].sort((a, b) => a.name.localeCompare(b.name));
}



export function getTool(name: string): ToolSpec | undefined {
  return REGISTRY.get(normalizeToolName(name));
}



/** Exact → alias → dotted/camel variants → fuzzy (trigram-Dice + Jaccard). */
export function resolveTool(name: string): { tool?: ToolSpec; suggestions: Array<{ name: string; score: number }> } {
  const canonical = normalizeToolName(name);
  const direct = REGISTRY.get(canonical);
  if (direct) return { tool: direct, suggestions: [] };
  const viaAlias = ALIASES.get(canonical);
  if (viaAlias) {
    const tool = REGISTRY.get(viaAlias);
    if (tool) return { tool, suggestions: [] };
  }
  // Punctuation-collapsed exact hit (camelCase, PascalCase, kebab-case).
  const squashed = SQUASHED.get(canonical.replace(/_/g, ""));
  if (squashed) {
    const tool = REGISTRY.get(squashed);
    if (tool) return { tool, suggestions: [] };
  }
  // Unique prefix: a name cut short by a token limit is still unambiguous.
  if (canonical.length >= 6) {
    const prefixed = [...REGISTRY.values()].filter((t) => t.name.startsWith(canonical));
    if (prefixed.length === 1) return { tool: prefixed[0], suggestions: [] };
  }
  const scored = [...REGISTRY.values()]
    .map((tool) => ({
      tool,
      score: Math.max(
        modelSimilarity(canonical, tool.name),
        ...(tool.aliases ?? []).map((a) => modelSimilarity(canonical, normalizeToolName(a))),
        canonical.includes("_") ? modelSimilarity(canonical.split("_").pop() ?? "", tool.name.split("_").pop() ?? "") * 0.9 : 0,
      ),
    }))
    .filter((x) => x.score >= 0.62)
    .sort((a, b) => b.score - a.score);
  if (scored.length > 0 && scored[0].score >= 0.82) {
    return { tool: scored[0].tool, suggestions: scored.slice(0, 3).map((s) => ({ name: s.tool.name, score: Number(s.score.toFixed(3)) })) };
  }
  return { suggestions: scored.slice(0, 3).map((s) => ({ name: s.tool.name, score: Number(s.score.toFixed(3)) })) };
}
