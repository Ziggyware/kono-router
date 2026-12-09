import { FORGED_TOOL_PREFIX, FORGED_TTL_MS } from "../../constants.ts";
export { FORGED_TOOL_PREFIX, FORGED_TTL_MS };
/** Mesh tools, forged tools, subagents and health/model projections — see engine/mesh/*.ts. */

import { AsyncFunction, FORGED_KINDS } from "../../constants.ts";
import type { ForgedToolDef, Json } from "../../types.ts";
import { clamp as clampNum } from "../../math.ts";
import { FORGED_TOOLS, kv } from "../../state.ts";
import { listTools, normalizeToolName, registerTool, unregisterTool } from "../../tools.ts";
import type { ToolContext, ToolSpec } from "../../tools.ts";
import { cleanupLineage, pickVariant, recordManualVariant, runVariantExecution, sampleArgPattern, speciationEnabled } from "../speciation.ts";




export const FORGED_CODE_MAX = 16_384;





/** Compile a function body into a ToolSpec.run. The body receives `args`
 *  (the schema-validated arguments object) and `api`; its return value is
 *  the tool result. Throws on a syntax error, so an unparseable body can
 *  never register. */
export function compileForgedRun(code: string): (args: Json, ctx: ToolContext) => Promise<unknown> {
  // No "eval" parameter and no strict-mode prelude: `eval` is an illegal
  // binding name in strict mode, and the AsyncFunction constructor would
  // reject the whole body before a line of tool code runs.
  const factory = new AsyncFunction(
    "args", "api", "Deno", "process", "globalThis", "self", "window", "Function",
    code,
  );
  return async (args: Json, ctx: ToolContext) => {
    const api = {
      now: ctx.now,
      signal: ctx.signal,
      deadlineMs: ctx.deadlineMs,
      namespace: ctx.caps?.namespace ?? "shared",
      kv: ctx.caps?.kv,
      fetch: (input: string, init?: Record<string, unknown>) => (ctx.caps?.fetch ?? fetch)(input, init as RequestInit),
      locals: ctx.locals,
      event: ctx.event,
    };
    return await factory(args, api, undefined, undefined, undefined, undefined, undefined, undefined);
  };
}





/** Built-in names and aliases belong to the router, including during hydration.
 * Do not use fuzzy resolution here: unrelated forged names must remain valid. */
function assertForgedNameAvailable(name: string): void {
  const builtin = listTools().find((t) => !t.dynamic &&
    [t.name, ...(t.aliases ?? [])].some((n) => normalizeToolName(n) === name));
  if (builtin) throw new Error(`"${name}" is reserved by built-in tool "${builtin.name}" and cannot be forged`);
}

export function validateForgedDef(input: Json): ForgedToolDef {
  const name = normalizeToolName(String(input.name ?? ""));
  if (!/^[a-z0-9_]{1,64}$/.test(name)) throw new Error(`invalid tool name: ${String(input.name ?? "").slice(0, 64)}`);
  assertForgedNameAvailable(name);
  const description = String(input.description ?? "").trim();
  if (!description) throw new Error("a description is required — it is how models decide to call the tool");
  if (description.length > 1024) throw new Error("description exceeds 1024 chars");
  const parameters = (typeof input.parameters === "object" && input.parameters !== null && !Array.isArray(input.parameters))
    ? input.parameters as Json
    : { type: "object", properties: {} };
  const code = String(input.code ?? "");
  if (!code.trim()) throw new Error("code (a JavaScript function body) is required");
  if (code.length > FORGED_CODE_MAX) throw new Error(`code exceeds ${FORGED_CODE_MAX} chars`);
  compileForgedRun(code); // syntax gate: a body that does not parse never registers
  const now = Date.now();
  return {
    name,
    description,
    parameters,
    kind: FORGED_KINDS.has(String(input.kind)) ? String(input.kind) : "compute",
    code,
    deterministic: input.deterministic === true,
    admin: input.admin === true,
    timeout_ms: input.timeout_ms === undefined ? undefined : Math.round(clampNum(Number(input.timeout_ms) || 4000, 100, 30_000)),
    created_at: FORGED_TOOLS.get(name)?.created_at ?? now,
    updated_at: now,
  };
}





export function registerForgedTool(def: ForgedToolDef): void {
  assertForgedNameAvailable(normalizeToolName(def.name));
  FORGED_TOOLS.set(def.name, def);
  const ownRun = compileForgedRun(def.code);
  registerTool({
    name: def.name,
    description: def.description,
    parameters: def.parameters,
    kind: def.kind as ToolSpec["kind"],
    deterministic: def.deterministic,
    admin: def.admin,
    timeoutMs: def.timeout_ms,
    dynamic: true,
    // Speciation wrapper: with no lineage/canaries (or speciation off) this
    // is exactly the pre-speciation path — the tool's own compiled body.
    // Otherwise a picked challenger executes instead, scored on its own
    // skill record; the plane's canonical record still observes the call.
    run: async (args: Json, ctx: ToolContext) => {
      sampleArgPattern(def.name, args);
      if (speciationEnabled() && !def.admin) {
        const pick = pickVariant(def.name, ctx.locals);
        if (pick) return runVariantExecution(pick, args, ctx);
      }
      return ownRun(args, ctx);
    },
  });
}





/** Validate, persist and register a forged tool (create or replace).
 *  The edit joins the tool's speciation lineage as its new champion. */
export async function forgeTool(input: Json, origin: "human" | "model" = "human"): Promise<ForgedToolDef> {
  const def = validateForgedDef(input);
  await kv.set([FORGED_TOOL_PREFIX, def.name], def);
  registerForgedTool(def);
  await recordManualVariant(def, origin).catch((e) => console.error("speciation lineage:", e));
  return def;
}





/** Remove a forged tool from the registry and KV. Built-ins are refused.
 *  Its speciation lineage goes with it — the only deletion path. */
export async function retireForgedTool(nameRaw: string): Promise<boolean> {
  const name = normalizeToolName(nameRaw);
  if (!FORGED_TOOLS.has(name)) return false;
  FORGED_TOOLS.delete(name);
  unregisterTool(name);
  await kv.delete([FORGED_TOOL_PREFIX, name]);
  await cleanupLineage(name).catch((e) => console.error("speciation cleanup:", e));
  return true;
}
