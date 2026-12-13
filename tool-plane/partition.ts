import { registerToolbox } from "../toolbox/index.ts";
import { asNumber, asString, validateJson } from "../tools-schema.ts";
import { isPlainObject } from "../tools-text.ts";
import type { Json } from "../tools-text.ts";
import { getTool, listTools, normalizeToolName, registerTool, resolveTool } from "./registry.ts";
import { normalizeNamespace, SHARED_NAMESPACE } from "../toolbox/store.ts";
import { isToolDisabled } from "./disabled.ts";
import { toToolSpecs } from "./projections.ts";
import type { ToolFlavor } from "./projections.ts";
import { safeStringify } from "./execute.ts";

// ---------------------------------------------------------------------------
// 7. CALL PARTITIONING — which tool calls does the router own?
// ---------------------------------------------------------------------------

export interface NormalizedToolCall {
  id: string;
  index: number;
  name: string;
  arguments: string;
  /** Set when the name resolves in the plane's registry. */
  builtin: boolean;
  /** Canonical registry name (differs from `name` for aliases/misspellings). */
  resolved?: string;
}



/** Deterministic call id when upstream omits one. Stable within a run
 *  (`call_<toolRound>_<index>`) so a checkpoint can match a call to its
 *  recorded result on resume. Random ids made resume matching impossible. */
export function synthesizeCallId(toolRound: number, index: number): string {
  return `call_${Math.max(0, Math.floor(toolRound))}_${Math.max(0, Math.floor(index))}`;
}

/** Normalise a completion's tool_calls into a stable, wire-safe shape.
 *  `toolRound` is the run's current tool round; pass it so synthesized
 *  ids are deterministic within the run (default 0 preserves the old
 *  single-round shape). `namespace` scopes resolution: a call naming a
 *  tool that exists only in another namespace is not the plane's. */
export function normalizeToolCalls(calls: unknown[], opts: { toolRound?: number; namespace?: string } = {}): NormalizedToolCall[] {
  const toolRound = opts.toolRound ?? 0;
  const namespace = normalizeNamespace(opts.namespace);
  const out: NormalizedToolCall[] = [];
  calls.forEach((raw, i) => {
    if (!isPlainObject(raw)) return;
    const fn = isPlainObject(raw.function) ? raw.function : raw;
    const name = asString(fn.name) ?? "";
    if (!name) return;
    const resolved = resolveTool(name, namespace).tool?.name;
    let args = fn.arguments;
    if (args === undefined || args === null) args = isPlainObject(fn.parameters) ? fn.parameters : {};
    out.push({
      id: asString(raw.id) ?? synthesizeCallId(toolRound, i),
      index: asNumber(raw.index) ?? i,
      name,
      arguments: typeof args === "string" ? args : safeStringify(args),
      builtin: Boolean(resolved),
      resolved,
    });
  });
  return out;
}



export interface ToolCallPartition {
  /** Calls the plane can execute itself. */
  mine: NormalizedToolCall[];
  /** Calls that belong to the client and must be returned untouched. */
  theirs: NormalizedToolCall[];
}



/** The router only self-executes when it owns *every* call in the response:
 *  returning a mix of executed and unexecuted calls would break the OpenAI
 *  contract (the client must answer all of them). */
export interface PartitionOptions {
  /** Names the *caller* declared itself. A client tool that shadows a built-in
   *  stays the client's: the plane never hijacks a caller's own API, even when
   *  the model spells the name exactly like a built-in. */
  clientNames?: Iterable<string>;
  /** Current tool round of the run; synthesized call ids are
   *  `call_<toolRound>_<index>` so checkpoints can match them on resume. */
  toolRound?: number;
  /** Namespace the calls resolve in (default "shared"). */
  namespace?: string;
}



export function partitionToolCalls(calls: unknown[], options: PartitionOptions = {}): ToolCallPartition {
  const shadowed = new Set<string>();
  for (const raw of options.clientNames ?? []) {
    const key = normalizeToolName(String(raw));
    if (key) shadowed.add(key);
  }
  const normalized = normalizeToolCalls(calls, { toolRound: options.toolRound ?? 0, namespace: options.namespace });
  // Only a caller-declared name belongs to the caller. An undeclared name is a
  // hallucination: the plane executes it (UNKNOWN_TOOL + suggestions) so the
  // model self-corrects instead of the call landing on a human to answer.
  const isMine = (c: NormalizedToolCall): boolean => !shadowed.has(normalizeToolName(c.name));
  const mine = normalized.filter(isMine);
  const theirs = normalized.filter((c) => !isMine(c));
  // All-or-nothing per round: executing half of a parallel batch would leave
  // the caller to reconcile a partial assistant turn.
  return theirs.length > 0 ? { mine: [], theirs: normalized } : { mine, theirs: [] };
}



/** Merge client-declared tools with the plane's built-ins, de-duplicated.
 *  `namespace` scopes the plane side of the merge: without it the
 *  projection is the global view, with it only the namespace's own defs
 *  (plus the shared fallback) are declared. */
export function mergeToolDeclarations(clientTools: unknown[], options: { names?: string[]; flavor?: ToolFlavor; namespace?: string } = {}): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  const push = (name: string, spec: unknown) => {
    const key = normalizeToolName(name);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(spec);
  };
  for (const tool of clientTools ?? []) {
    if (!isPlainObject(tool)) continue;
    const fn = isPlainObject(tool.function) ? tool.function : tool;
    const name = asString(fn.name);
    if (!name) continue;
    // A client tool that shadows a built-in wins: never hijack the caller's API.
    push(name, tool);
  }
  for (const spec of toToolSpecs({ flavor: options.flavor ?? "openai", names: options.names, namespace: options.namespace })) {
    const s = spec as Json;
    const fn = isPlainObject(s.function) ? s.function : s;
    const name = asString(fn.name) ?? "";
    if (name && !seen.has(normalizeToolName(name))) push(name, spec);
  }
  return out;
}



/** The safe default set a request advertises with `tools: "auto"`.
 *  Chosen for agentic utility, not novelty: web, files, memory, retrieval,
 *  clipboard, planning and exact compute. Admin tools are never auto-attached. */
export const DEFAULT_AUTO_TOOLS = [
  "agent_team",
  "agent_workflow",
  "workflow_status",
  "durable_workflow_create",
  "durable_workflow_status",
  "durable_workflow_list",
  "durable_workflow_continue",
  "app_debug",
  "app_test",
  "calculate",
  "clipboard",
  "crypto",
  "data",
  "embed",
  "eval_cases",
  "eval_agents",
  "fs_delete",
  "fs_grep",
  "fs_list",
  "fs_move",
  "fs_patch",
  "fs_patch_symbol",
  "fs_read",
  "fs_semantic",
  "fs_read_symbol",
  "fs_outline",
  "fs_find_refs",
  "fs_write",
  "http_request",
  "memory_forget",
  "memory_graph",
  "memory_recall",
  "memory_write",
  "code_overview",
  "code_feature",
  "code_file",
  "code_query",
  "code_symbol",
  "code_routes",
  "code_split_plan",
  "code_dependencies",
  "code_tests",
  "code_audit",
  "code_cycles",
  "rag_index",
  "rag_search",
  "task",
  "text",
  "time",
  "web_fetch",
  "web_search",
  "ws_check",
  "ws_checkpoint",
  "ws_checkpoint_list",
  "ws_restore",
];



/** The default set, plus every forged tool visible in this namespace: a
 *  tool created on the fly is pointless if the next request cannot see it.
 *  Forged tools from other namespaces are never advertised here, and
 *  disabled tools are never offered, whatever the source. */
export function defaultAutoToolNames(namespace: string = SHARED_NAMESPACE): string[] {
  const forged = listTools(namespace).filter((t) => t.dynamic && !t.admin).map((t) => t.name);
  return [...new Set([...DEFAULT_AUTO_TOOLS, ...forged])].filter((n) => !isToolDisabled(n));
}



/** Per-class focus sets for intent-shaped exposure. A bare `tools:"auto"`
 *  request historically shipped all ~30 schemas (~7.5K tokens) on every
 *  attempt of every round, whatever the ask — pure choice overload for a
 *  chat or qa request. Classes whose work is genuinely tool-centric (code,
 *  tool) keep the full set; the rest get the subset their class can use.
 *  Forged (dynamic) tools always ride along: a tool the user created is
 *  intentional, and the speciation population must stay reachable.
 *
 *  Every subset keeps the plane's defining core — workspace files, build
 *  checks, delegation. The class is a one-prompt guess ("build a sum app"
 *  classifies as creative, "plan it with a team" as chat), and stripping
 *  the fs tools or agent_team on a misjudged guess breaks the flows the system exists
 *  for; the savings that matter come from dropping the long tail
 *  (clipboard, embed, rag admin, crypto, http) where it cannot apply. */
const TOOL_PLANE_CORE = [
  "fs_read", "fs_semantic", "fs_read_symbol", "fs_outline", "fs_find_refs", "fs_write", "fs_patch", "fs_patch_symbol", "fs_list", "fs_grep", "ws_check",
  "app_debug", "app_test", "agent_team", "agent_workflow", "durable_workflow_create", "durable_workflow_status", "durable_workflow_list", "durable_workflow_continue", "task", "ws_checkpoint", "ws_checkpoint_list", "ws_restore",
  "code_overview", "code_feature", "code_file", "code_query", "code_symbol", "code_routes", "code_split_plan", "code_dependencies", "code_tests", "code_audit", "code_cycles",
];
const CLASS_TOOL_FOCUS: Record<string, string[]> = {
  chat: [...TOOL_PLANE_CORE, "calculate", "time", "text", "data", "web_search", "web_fetch", "memory_recall"],
  qa: [...TOOL_PLANE_CORE, "calculate", "time", "text", "data", "web_search", "web_fetch", "http_request", "rag_search", "memory_recall"],
  math: [...TOOL_PLANE_CORE, "calculate", "data", "text", "time", "crypto"],
  json: [...TOOL_PLANE_CORE, "data", "text", "calculate", "http_request", "web_fetch", "time"],
  reasoning: [...TOOL_PLANE_CORE, "calculate", "text", "data", "web_search", "web_fetch", "memory_recall", "time"],
  summarize: [...TOOL_PLANE_CORE, "text", "web_fetch", "web_search", "memory_recall", "calculate", "time"],
  longform: [...TOOL_PLANE_CORE, "text", "memory_recall", "web_search", "calculate", "time"],
  creative: [...TOOL_PLANE_CORE, "text", "memory_recall", "web_search", "calculate", "time"],
  multilingual: [...TOOL_PLANE_CORE, "text", "web_search", "web_fetch", "calculate", "time"],
  vision: [...TOOL_PLANE_CORE, "text", "data", "calculate", "time"],
};

/** Shape a resolved auto set for a task class. `code` keeps the full set;
 *  `tool` keeps it and gains the mesh introspection tools, which the
 *  default set never exposed despite their model-facing descriptions. */
export function autoToolsForClass(taskClass: string, all: string[], namespace: string = SHARED_NAMESPACE): string[] {
  // Disabled tools are stripped before any class shaping: a disabled tool
  // is never exposed, even to the tool-centric classes that keep the full set.
  const usable = all.filter((n) => !isToolDisabled(n));
  if (taskClass === "tool") {
    const extra = ["router_catalog", "router_capabilities"].filter((n) => getTool(n, namespace) && !usable.includes(n) && !isToolDisabled(n));
    return [...usable, ...extra];
  }
  const focus = CLASS_TOOL_FOCUS[taskClass];
  if (!focus) return usable;
  const keep = new Set([...focus, "memory_recall", "memory_write"]);
  const dynamic = new Set(listTools(namespace).filter((t) => t.dynamic && !t.admin).map((t) => t.name));
  return usable.filter((n) => keep.has(n) || dynamic.has(n));
}



export function resolveAutoToolNames(requested: unknown, namespace: string = SHARED_NAMESPACE): string[] | null {
  if (requested === true || requested === "auto" || requested === "*") return defaultAutoToolNames(namespace);
  if (typeof requested === "string") {
    const parts = requested.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) return null;
    if (parts.length === 1 && ["auto", "*", "all", "true"].includes(parts[0].toLowerCase())) {
      if (parts[0].toLowerCase() !== "all") return defaultAutoToolNames(namespace);
      const allUsable = listTools(namespace).filter((t) => !t.admin).map((t) => t.name).filter((n) => !isToolDisabled(n));
      return allUsable.length > 0 ? allUsable : null;
    }
    const resolved: string[] = [];
    for (const part of parts) {
      const tool = resolveTool(part, namespace).tool;
      if (tool && !tool.admin) resolved.push(tool.name);
    }
    const usable = [...new Set(resolved)].filter((n) => !isToolDisabled(n));
    return usable.length > 0 ? usable : null;
  }
  if (Array.isArray(requested)) {
    const resolved = requested.map((x) => (typeof x === "string" ? resolveTool(x, namespace).tool?.name : isPlainObject(x) ? getTool(String((x as Json).name ?? ""), namespace)?.name : undefined))
      .filter((x): x is string => Boolean(x));
    const usable = [...new Set(resolved)].filter((n) => !isToolDisabled(n));
    return usable.length > 0 ? usable : null;
  }
  return null;
}



// ---------------------------------------------------------------------------
// 8. REGISTRATION
// ---------------------------------------------------------------------------
// The kernel owns validation, repair, sandboxing and skill memory. The toolbox
// owns capabilities. Registration is the only seam between them.

registerToolbox(registerTool, { validateJson });
