import { atomicUpdateModelOrCreate } from "../../engine/core.ts";
import { modelSeedFor, writeLesson } from "../../engine/learning.ts";
import { failureSignature } from "../../learning.ts";
import type { Json } from "../../types.ts";
import { listTools, normalizeToolCalls, observeTupleToolStats, parseToolArguments } from "../../tools.ts";
import { logErr } from "../../util.ts";
import { declaredToolSchema } from "./guard.ts";

export interface ToolCallVerdict {
  /** Nothing to learn: no tool calls and no forced tool choice. */
  neutral: boolean;
  valid: boolean;
  repaired: boolean;
  calls: number;
  problems: string[];
}



/**
 * Grade a completion's tool calls against the tools that were declared for it.
 * A call is valid when it names a declared tool and its arguments survive the
 * repair ladder and validate against that tool's schema. This verdict is what
 * the tuple's tool posterior learns from, so it is deliberately strict about
 * hallucinated names and lenient about wire-format damage.
 */
export function gradeToolCalls(
  calls: unknown[],
  declared: unknown[],
  toolChoice: unknown,
): ToolCallVerdict {
  const forced = toolChoice === "required" || toolChoice === "any" ||
    (toolChoice && typeof toolChoice === "object" && typeof (toolChoice as Json).type === "string");
  const normalized = normalizeToolCalls(calls);
  if (normalized.length === 0) {
    return forced
      ? { neutral: false, valid: false, repaired: false, calls: 0, problems: ["tool_choice required a call but none was produced"] }
      : { neutral: true, valid: false, repaired: false, calls: 0, problems: [] };
  }
  const problems: string[] = [];
  let repaired = false;
  for (const call of normalized) {
    // The caller's own declaration wins: a client tool that shadows a built-in
    // is graded against the client's schema, never the registry's.
    const declaredSchema = declaredToolSchema(declared, call.name) ??
      (call.resolved ? declaredToolSchema(declared, call.resolved) : undefined);
    const builtin = call.builtin ? listTools().find((t) => t.name === call.resolved) : undefined;
    const schema = declaredSchema ?? builtin?.parameters;
    if (schema === undefined) {
      problems.push(`${call.name}: not a declared tool`);
      continue;
    }
    const parsed = parseToolArguments(call.arguments, schema, { coerce: true });
    if (parsed.repaired) repaired = true;
    if (!parsed.ok) problems.push(`${call.name}: ${parsed.error ?? "invalid arguments"}`.slice(0, 200));
  }
  return { neutral: false, valid: problems.length === 0, repaired, calls: normalized.length, problems };
}



/** Fold a verdict into the tuple's stored tool posterior (CAS, best effort). */
export async function learnToolVerdict(tupleId: string, verdict: ToolCallVerdict): Promise<void> {
  if (verdict.neutral) return;
  const now = Date.now();
  try {
    await atomicUpdateModelOrCreate(tupleId, modelSeedFor(tupleId), (r) => ({
      ...r,
      ...observeTupleToolStats(r, { valid: verdict.valid, repaired: verdict.repaired }, now),
    }));
  } catch (err) {
    console.error("[tools] tuple competence update failed:", err);
  }
}

/** Turn an invalid tool verdict into learning-loop lessons. The correction
 *  texts for these signatures have existed in the lesson table since the
 *  loop was built, but nothing ever wrote them — so the lesson injector
 *  could never surface tool discipline. Now a model that invents a tool or
 *  mangles a schema teaches the class-level lesson the injector already
 *  knows how to deliver. Fire-and-forget, like every learning write. */
export function toolVerdictLessons(verdict: ToolCallVerdict, taskClass: Parameters<typeof writeLesson>[0]): void {
  if (verdict.neutral || verdict.valid) return;
  const sigs = new Set<string>();
  for (const p of verdict.problems.slice(0, 3)) {
    sigs.add(p.includes("not a declared tool")
      ? failureSignature("tool_not_declared")
      : failureSignature("tool_invalid_schema"));
  }
  for (const sig of sigs) writeLesson(taskClass, sig).catch(logErr);
}
