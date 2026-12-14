import { effectiveToolParameters } from "../engine/tool-settings.ts";
import { isPlainObject } from "../tools-text.ts";
import type { Json } from "../tools-text.ts";
import { listTools, normalizeToolName, resolveTool } from "./registry.ts";
import { isToolDisabled } from "./disabled.ts";

// ---------------------------------------------------------------------------
// 4. VENDOR PROJECTIONS — one registry, every wire format
// ---------------------------------------------------------------------------

export type ToolFlavor = "openai" | "openai-strict" | "anthropic" | "gemini";



/** OpenAI strict mode rejects most numeric/string constraints and demands
 *  `additionalProperties: false` with every property required. */
export function toStrictSchema(schema: unknown): Json {
  if (Array.isArray(schema)) return { type: "array", items: toStrictSchema(schema[0] ?? {}) };
  if (!isPlainObject(schema)) return {};
  const out: Json = {};
  if (Array.isArray(schema.anyOf) && schema.anyOf.length === 2 && schema.anyOf.some((b) => isPlainObject(b) && b.type === "null")) {
    // "nullable" unions: strict mode keeps anyOf but each branch must be strict.
    out.anyOf = (schema.anyOf as unknown[]).filter((b) => !(isPlainObject(b) && b.type === "null")).map(toStrictSchema);
    out.anyOf = [...(out.anyOf as unknown[]), { type: "null" }];
    if (typeof schema.description === "string") out.description = schema.description;
    return out;
  }
  if (Array.isArray(schema.type)) {
    const types = [...new Set(schema.type.map(String))];
    const typeKeys: Record<string, string[]> = {
      array: ["items", "prefixItems", "minItems", "maxItems", "uniqueItems", "contains"],
      object: ["properties", "required", "additionalProperties", "patternProperties", "minProperties", "maxProperties"],
      string: ["minLength", "maxLength", "pattern", "format"],
      number: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"],
      integer: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"],
    };
    const branches = types.map((type) => {
      const branch: Record<string, unknown> = { ...schema, type };
      for (const keys of Object.values(typeKeys)) for (const key of keys) delete branch[key];
      for (const key of typeKeys[type] ?? []) if (schema[key] !== undefined) branch[key] = schema[key];
      return toStrictSchema(branch);
    });
    out.anyOf = branches;
    if (typeof schema.description === "string") out.description = schema.description;
    return out;
  }
  if (schema.type !== undefined) out.type = schema.type;
  if (typeof schema.description === "string") out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (schema.const !== undefined) out.const = schema.const;
  if (isPlainObject(schema.properties)) {
    const props: Json = {};
    const required: string[] = [];
    for (const [key, sub] of Object.entries(schema.properties)) {
      props[key] = toStrictSchema(sub);
      required.push(key);
    }
    out.properties = props;
    out.required = required;
    out.additionalProperties = false;
  }
  if (schema.items !== undefined) out.items = toStrictSchema(schema.items);
  if (Array.isArray(schema.prefixItems)) out.prefixItems = (schema.prefixItems as unknown[]).map(toStrictSchema);
  if (schema.$ref !== undefined) out.$ref = schema.$ref;
  if (isPlainObject(schema.$defs)) {
    const defs: Json = {};
    for (const [key, sub] of Object.entries(schema.$defs)) defs[key] = toStrictSchema(sub);
    out.$defs = defs;
  }
  return out;
}



const GEMINI_TYPE_MAP: Record<string, string> = {
  object: "OBJECT",
  array: "ARRAY",
  string: "STRING",
  number: "NUMBER",
  integer: "INTEGER",
  boolean: "BOOLEAN",
  null: "NULL",
};



function toGeminiSchema(schema: unknown): Json {
  if (!isPlainObject(schema)) return {};
  const out: Json = {};
  // Gemini's function schema accepts one type, not JSON-Schema type unions.
  // Prefer the collection shape for scalar-or-list parameters; the argument
  // validator can safely wrap a single text value, but a provider schema that
  // advertises only STRING may suppress valid array calls before execution.
  const union = Array.isArray(schema.type) ? schema.type.map(String).filter((t) => t !== "null") : [];
  const type = union.includes("array") ? "array" : union[0] ?? schema.type;
  if (typeof type === "string" && GEMINI_TYPE_MAP[type]) out.type = GEMINI_TYPE_MAP[type];
  if (typeof schema.description === "string") out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (isPlainObject(schema.properties)) {
    const props: Json = {};
    for (const [key, sub] of Object.entries(schema.properties)) props[key] = toGeminiSchema(sub);
    out.properties = props;
    if (Array.isArray(schema.required)) out.required = schema.required;
  }
  if (schema.items !== undefined) out.items = toGeminiSchema(schema.items);
  if (typeof schema.format === "string") out.format = schema.format;
  return out;
}



export interface ToolProjectionOptions {
  flavor?: ToolFlavor;
  names?: string[];
  includeAdmin?: boolean;
  /** Namespace the projection resolves in. Absent keeps the pre-packet
   *  global view (shared first, then alphabetical namespace) so callers
   *  that pass no namespace keep working exactly as before. When given,
   *  the projection applies the registry's local-then-shared rule: the
   *  namespace's own def wins, other namespaces' defs never appear. */
  namespace?: string;
}



/** Project the registry onto a vendor's tool-call wire format. */
export function toToolSpecs(options: ToolProjectionOptions = {}): unknown[] {
  const flavor = options.flavor ?? "openai";
  const namespace = options.namespace;
  const wanted = options.names?.length ? new Set(options.names.map((name) => resolveTool(name, namespace).tool?.name ?? normalizeToolName(name))) : null;
  const tools = listTools(namespace).filter((t) => (options.includeAdmin ? true : !t.admin) && (!wanted || wanted.has(t.name)));
  switch (flavor) {
    case "anthropic":
      return tools.map((t) => ({ name: t.name, description: t.description, input_schema: effectiveToolParameters(t) }));
    case "gemini":
      return [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(effectiveToolParameters(t)) })) }];
    case "openai-strict":
      return tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: toStrictSchema(effectiveToolParameters(t)), strict: true },
      }));
    default:
      return tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: effectiveToolParameters(t) } }));
  }
}



/** The system-prompt fragment that teaches a model the plane's conventions. */
/** How to change workspace files so the edits land exactly and the app works. */
export const WORKSPACE_DISCIPLINE = [
  "The workspace is where code work happens — a fixed convention, never a decision to debate or narrate. Do not ask whether to use it, do not describe that you will write files, do not paste whole files into the reply instead of writing them.",
  "For JS/TS work, use fs_outline to navigate declarations, fs_read_symbol to inspect exact source, and fs_find_refs for syntactic identifier matches (review for shadowing; it is not semantic resolution). Use fs_patch_symbol with the symbol id and expect_sha256 from the outline/read for body/declaration edits; dry_run previews the diff and syntax errors are refused unless explicitly forced. For non-symbol changes or other files, use fs_read/fs_grep then fs_patch with the current file text and its expected hash. `edits` is an array of objects only: each text replacement is {old,new}, each line edit is {start_line,end_line,new}; never put prose or raw diff lines in `edits`. For a multi-line change, send a unified diff string in `patch`. One call patches one file; use one call per file.",
  "A refused patch writes nothing. If argument validation says an edit is a string instead of an object, convert it only when its old/new values are clear; otherwise inspect the current file first. If the anchor is not found, stop and re-read that exact path with fs_read/fs_grep, rebuild the edit from current source, and use the fresh hash. Never retry the same stale anchor or invent surrounding text; do not rewrite the whole file.",
  "Never rewrite a multi-file app into a single file or strip its framework to work around module/JSX errors: for browser ESM with React/Three, pin shared singletons in an importmap (`https://esm.sh/react@18.3.1`, `https://esm.sh/react-dom@18.3.1/client`, `https://esm.sh/three@0.170.0`, and `?external=react,react-dom,three` on `@react-three/fiber` and `@react-three/drei`), and use JSDoc types (`/** @type {...} */`) instead of TypeScript `: Type` or `!` assertions inside raw browser `<script type=\"module\">` tags.",
  "After a set of changes run ws_check (or app_debug, which adds what the live preview observed at runtime), fix every error it reports, and repeat until it is clean; use app_debug with wait_ms to confirm the preview runs the new files.",
  "Then open the app and test it: write tests/<flow>.test.json UI cases for the behaviour the user asked for (use expect attributes/classes/checked/disabled for ARIA and control state, not only visible text) and *.test.js unit tests for non-trivial logic, run app_test {all: true}, and fix until they pass. app_debug returns recent browser console lines and whether its latest app_test result matches the current files. A build is finished only when it is clean and its tests pass; the router checks this and will send you back if not.",
].join(" ");



/** The pause this prevents: a model that narrates a plan and stops. Stating the
 *  expectation up front is cheaper than spending a continuation round later. */
export const NO_NARRATION =
  "Finish with either a real tool action or the complete result. Never announce a future action, narrate tool choice, or stop after saying you made a plan or assignment.";

/** The task-board protocol avoids the impossible 'first tool call and first text' ordering. */
export const PLAN_DISCIPLINE =
  "For code/workspace requests, record a concise task-board item for each step before execution; do not print a plan preamble. Use task update as work lands. One-step work goes directly to workspace tools.";

export const TEAM_DISCIPLINE =
  "When at least two steps are independent, call agent_team after recording their task-board items: assign one self-contained task per agent, up to four, and include the task id, narrowest role, goal, exact files owned, and acceptance check. Roles are capability-scoped: builder/debugger write code, tester writes tests, reviewer/researcher are read-only. Do the delegated work in this request, inspect reports and reviewer verdict, fix failures, and settle task statuses. Never substitute prose about delegation for the actual call.";



export function toolPreamble(names?: string[]): string {
  const tools = (names?.length ? [...new Set(names.map((n) => resolveTool(n).tool?.name ?? normalizeToolName(n)))] : listTools().filter((t) => !t.admin).map((t) => t.name))
    .filter((n) => !isToolDisabled(n));
  return [
    "You have server-side tools executed by the kono-router tool plane.",
    `Available: ${tools.join(", ")}.`,
    "Call them with a single valid JSON object of arguments; the router executes them and returns the result as a tool message.",
    "Prefer tools to guessing: web_search/web_fetch for current facts, fs_* for durable files, memory_* across conversations, rag_* for large documents, calculate/data/time/crypto for exact computation.",
    "Batch independent read-only calls (web_search, web_fetch, fs_read, fs_list, fs_grep, rag_search, memory_recall, calculate) in ONE round — the router runs them in parallel. Never serialize independent searches or reads one per round; only sequence calls that depend on an earlier result or mutate state.",
    ...(tools.some((name) => name.startsWith("code_")) ? [
      "For saved workspace JS/TS bindings, use fs_semantic for type-aware definitions and references; check the workspace signature and limitations. For repository code questions, start with code_overview; use code_query for semantic search, code_feature for feature-to-code/test mapping, code_file for file structure, code_symbol for definitions and callers/callees, code_dependencies for import impact, code_tests for related test cases, code_routes for endpoint-to-handler mapping, code_split_plan for safe module boundaries, code_audit for indexed structural findings, and code_cycles for runtime/UI load-order hazards. Check index freshness and fingerprint before relying on cached results; feature-linked tests are hints, not proof of direct coverage.",
    ] : []),
    NO_NARRATION,
    ...(tools.includes("fs_patch") ? [PLAN_DISCIPLINE, WORKSPACE_DISCIPLINE] : []),
    ...(tools.includes("agent_team") ? [TEAM_DISCIPLINE] : []),
  ].join(" ");
}
