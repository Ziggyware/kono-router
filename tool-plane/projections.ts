import { isPlainObject } from "../tools-text.ts";
import type { Json } from "../tools-text.ts";
import { getTool, listTools, normalizeToolName } from "./registry.ts";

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
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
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
}



/** Project the registry onto a vendor's tool-call wire format. */
export function toToolSpecs(options: ToolProjectionOptions = {}): unknown[] {
  const flavor = options.flavor ?? "openai";
  const wanted = options.names?.length ? new Set(options.names.map(normalizeToolName)) : null;
  const tools = listTools().filter((t) => (options.includeAdmin ? true : !t.admin) && (!wanted || wanted.has(t.name)));
  switch (flavor) {
    case "anthropic":
      return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    case "gemini":
      return [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.parameters) })) }];
    case "openai-strict":
      return tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: toStrictSchema(t.parameters), strict: true },
      }));
    default:
      return tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }
}



/** The system-prompt fragment that teaches a model the plane's conventions. */
/** How to change workspace files so the edits land exactly and the app works. */
export const WORKSPACE_DISCIPLINE = [
  "The workspace is where code work happens — a fixed convention, never a decision to debate or narrate. Do not ask whether to use it, do not describe that you will write files, do not paste whole files into the reply instead of writing them.",
  "Read before editing (fs_read, or fs_grep to locate), then fs_patch with `old` copied exactly from what you read and expect_sha256 set to the sha256 you read; one fs_patch call can carry several edits to a file.",
  "If an edit is refused, the error says where the anchor diverged or why — correct that edit, do not rewrite the file.",
  "After a set of changes run ws_check (or app_debug, which adds what the live preview observed at runtime), fix every error it reports, and repeat until it is clean; use app_debug with wait_ms to confirm the preview runs the new files.",
  "Then open the app and test it: write tests/<flow>.test.json UI cases for the behaviour the user asked for (and *.test.js unit tests for non-trivial logic), run app_test {all: true}, and fix until they pass. A build is finished only when it is clean and its tests pass; the router checks this and will send you back if not.",
].join(" ");



/** The pause this prevents: a model that narrates a plan and stops. Stating the
 *  expectation up front is cheaper than spending a continuation round later. */
export const NO_NARRATION =
  "Finish every turn with action or an answer: either call a tool, or give the complete result. Never end a turn by announcing what you are about to do (\"Let me build…\", \"I'll write the code now.\") — do it in the same turn. Never open with wonderings about whether the workspace, a tool or a file write is the right move: that decision is already made below.";

/** The plan shape the plane expects first: steps, then assignment, then work. */
export const PLAN_DISCIPLINE =
  "Open with a numbered plan, one line per step, leading verb, twelve words or fewer — it is the only meta text in the reply. Record it on the task board (one `task add` per step) so it survives a context reset, then execute it in the same reply, moving each step with `task update` as it lands.";

export const TEAM_DISCIPLINE =
  "Delegation is the default, not a judgement call. When the plan has two or more independent steps, the reply after the plan is an agent_team call assigning them: one self-contained task per agent (goal, files owned, acceptance test), up to four agents, roles builder/tester/reviewer/debugger/researcher, and the task-board id each agent owns. Roles are capability-scoped — builder and debugger write code, tester writes tests, reviewer and researcher cannot write files at all — so pick the narrowest role that can do the step. Builders are verified by an automatic reviewer pass; read its verdict and fix what it reports instead of redoing the work yourself. Only a single-step job skips the team.";



export function toolPreamble(names?: string[]): string {
  const tools = names?.length ? names.map((n) => getTool(n)?.name ?? normalizeToolName(n)) : listTools().filter((t) => !t.admin).map((t) => t.name);
  return [
    "You have server-side tools executed by the kono-router tool plane.",
    `Available: ${tools.join(", ")}.`,
    "Call them with a single valid JSON object of arguments; the router executes them and returns the result as a tool message.",
    "Prefer tools to guessing: web_search/web_fetch for current facts, fs_* for durable files, memory_* across conversations, rag_* for large documents, calculate/data/time/crypto for exact computation.",
    NO_NARRATION,
    ...(tools.includes("fs_patch") ? [PLAN_DISCIPLINE, WORKSPACE_DISCIPLINE] : []),
    ...(tools.includes("agent_team") ? [TEAM_DISCIPLINE] : []),
  ].join(" ");
}
