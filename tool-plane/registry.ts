import { registerToolParameters } from "../engine/tool-settings.ts";
import { registerToolTimeout } from "../engine/operational-settings.ts";
import { normalizeNamespace, SHARED_NAMESPACE } from "../toolbox/store.ts";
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
  code: "UNKNOWN_TOOL" | "ADMIN_REQUIRED" | "INVALID_ARGUMENTS" | "TOOL_ERROR" | "TIMEOUT" | "ABORTED" | "RESULT_TOO_LARGE" | "BATCH_LIMIT" | "REPEATED_CALL" | "TOOL_NOT_DECLARED" | "DELEGATION_SCOPE" | "DELEGATION_REVOKED" | "NAMESPACE_DENIED" | "TOOL_DISABLED";
  error: string;
  ms: number;
  strategy?: ParseStrategy;
  repaired?: boolean;
  repairs?: string[];
  issues?: SchemaIssue[];
  suggestions?: Array<{ name: string; score: number }>;
}



export type ToolExecution = ToolExecutionOk | ToolExecutionErr;



// Namespace isolation (Packet 3): the registry is keyed by
// `<namespace>\0<canonical name>`. Built-ins live under "shared" and are
// visible to every namespace; a forged tool lives under its forging
// namespace and is visible only there, plus the shared fallback. The
// prefix convention survives as the naming scheme, but lookup — not
// caller behaviour — enforces the boundary.
const REGISTRY = new Map<string, ToolSpec>();

/** Namespace a registry entry belongs to (`"shared"` for built-ins and
 *  unscoped forges). */
const REGISTRY_NS = new Map<string, string>();

const registryKey = (namespace: string, canonical: string): string => `${normalizeNamespace(namespace)}\0${canonical}`;
const keyNamespace = (key: string): string => key.slice(0, key.indexOf("\0"));
const keyName = (key: string): string => key.slice(key.indexOf("\0") + 1);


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



export function registerTool(spec: ToolSpec, namespace: string = SHARED_NAMESPACE): ToolSpec {
  const tool = defineTool(spec);
  const ns = normalizeNamespace(namespace);
  registerToolParameters(tool);
  if (!tool.dynamic) registerToolTimeout(tool.name, tool.timeoutMs ?? 4000);
  REGISTRY.set(registryKey(ns, tool.name), tool);
  REGISTRY_NS.set(registryKey(ns, tool.name), ns);
  ALIASES.set(tool.name, tool.name);
  SQUASHED.set(tool.name.replace(/_/g, ""), tool.name);
  for (const alias of spec.aliases ?? []) {
    const key = normalizeToolName(alias);
    if (!key) continue;
    SQUASHED.set(key.replace(/_/g, ""), tool.name);
    if (!ALIASES.has(key)) ALIASES.set(key, tool.name);
  }
  return tool;
}



export function registerTools(specs: ToolSpec[]): ToolSpec[] {
  return specs.map((spec) => registerTool(spec));
}



export function unregisterTool(name: string, namespace?: string): boolean {
  const canonical = normalizeToolName(name);
  if (namespace !== undefined) {
    const key = registryKey(namespace, canonical);
    const existing = REGISTRY.get(key);
    if (!existing) return false;
    REGISTRY.delete(key);
    REGISTRY_NS.delete(key);
    pruneAliasIndexes(canonical);
    return true;
  }
  // Unscoped retire: the shared entry if present, else every namespaced
  // entry of that name (admin/global retire path).
  const sharedKey = registryKey(SHARED_NAMESPACE, canonical);
  if (REGISTRY.has(sharedKey)) {
    REGISTRY.delete(sharedKey);
    REGISTRY_NS.delete(sharedKey);
    pruneAliasIndexes(canonical);
    return true;
  }
  let removed = false;
  for (const key of [...REGISTRY.keys()]) {
    if (keyName(key) === canonical) { REGISTRY.delete(key); REGISTRY_NS.delete(key); removed = true; }
  }
  if (removed) pruneAliasIndexes(canonical);
  return removed;
}

/** Drop alias/squashed index entries that no longer resolve anywhere.
 *  Resolution always re-checks the registry in the caller's namespace, so
 *  a stale alias can never resurrect a tool from another namespace. */
function pruneAliasIndexes(canonical: string): void {
  if ([...REGISTRY.values()].some((t) => t.name === canonical)) return;
  for (const [alias, target] of [...ALIASES]) if (target === canonical) ALIASES.delete(alias);
  for (const [key, target] of [...SQUASHED]) if (target === canonical) SQUASHED.delete(key);
}

/** Tools visible from a namespace: built-ins and shared forges, plus the
 *  namespace's own forges (local wins on a name collision). With no
 *  namespace, every registered tool, de-duplicated by name (shared wins,
 *  then alphabetical namespace) — the pre-packet global view. */
export function listTools(namespace?: string): ToolSpec[] {
  if (namespace === undefined) {
    const byName = new Map<string, ToolSpec>();
    const sorted = [...REGISTRY.entries()].sort(([a], [b]) => {
      const na = keyName(a), nb = keyName(b);
      if (na !== nb) return na.localeCompare(nb);
      const nsa = keyNamespace(a), nsb = keyNamespace(b);
      if (nsa === SHARED_NAMESPACE && nsb !== SHARED_NAMESPACE) return -1;
      if (nsb === SHARED_NAMESPACE && nsa !== SHARED_NAMESPACE) return 1;
      return nsa.localeCompare(nsb);
    });
    for (const [, tool] of sorted) if (!byName.has(tool.name)) byName.set(tool.name, tool);
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  const ns = normalizeNamespace(namespace);
  const byName = new Map<string, ToolSpec>();
  for (const [key, tool] of REGISTRY) {
    const owner = keyNamespace(key);
    if (owner !== SHARED_NAMESPACE && owner !== ns) continue;
    // Local defs shadow the shared fallback of the same name.
    if (!byName.has(tool.name) || owner === ns) byName.set(tool.name, tool);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Namespace a registered tool belongs to, if it is registered. */
export function toolNamespaceOf(name: string, namespace?: string): string | undefined {
  const canonical = normalizeToolName(name);
  if (namespace !== undefined) {
    const local = REGISTRY_NS.get(registryKey(namespace, canonical));
    if (local) return local;
  }
  return REGISTRY_NS.get(registryKey(SHARED_NAMESPACE, canonical));
}

/** Does this exact name exist in ANY namespace (used to tell
 *  "unknown tool" from "exists, but not in your namespace")? */
export function toolExistsInAnyNamespace(name: string): boolean {
  const canonical = normalizeToolName(name);
  for (const key of REGISTRY.keys()) if (keyName(key) === canonical) return true;
  return false;
}



export function getTool(name: string, namespace: string = SHARED_NAMESPACE): ToolSpec | undefined {
  const canonical = normalizeToolName(name);
  return REGISTRY.get(registryKey(namespace, canonical)) ?? REGISTRY.get(registryKey(SHARED_NAMESPACE, canonical));
}



/** Exact → alias → dotted/camel variants → fuzzy (trigram-Dice + Jaccard),
 *  scoped to the caller's namespace (local defs, then the shared fallback).
 *  `namespaceDenied` is set when the name exists only in another namespace:
 *  the caller gets a refusal, not an "unknown tool" guess. */
export function resolveTool(name: string, namespace: string = SHARED_NAMESPACE): { tool?: ToolSpec; suggestions: Array<{ name: string; score: number }>; namespaceDenied?: boolean } {
  const canonical = normalizeToolName(name);
  const visible = listTools(namespace);
  const direct = getTool(canonical, namespace);
  if (direct) return { tool: direct, suggestions: [] };
  const viaAlias = ALIASES.get(canonical);
  if (viaAlias) {
    const tool = getTool(viaAlias, namespace);
    if (tool) return { tool, suggestions: [] };
  }
  // Punctuation-collapsed exact hit (camelCase, PascalCase, kebab-case).
  const squashed = SQUASHED.get(canonical.replace(/_/g, ""));
  if (squashed) {
    const tool = getTool(squashed, namespace);
    if (tool) return { tool, suggestions: [] };
  }
  // Unique prefix: a name cut short by a token limit is still unambiguous.
  if (canonical.length >= 6) {
    const prefixed = visible.filter((t) => t.name.startsWith(canonical));
    if (prefixed.length === 1) return { tool: prefixed[0], suggestions: [] };
  }
  const scored = visible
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
  const denied = toolExistsInAnyNamespace(canonical);
  return {
    suggestions: scored.slice(0, 3).map((s) => ({ name: s.tool.name, score: Number(s.score.toFixed(3)) })),
    ...(denied ? { namespaceDenied: true as const } : {}),
  };
}
