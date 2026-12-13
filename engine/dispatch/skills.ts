import { operationalNumber } from "../operational-settings.ts";
import { TOOL_SKILL_PREFIX } from "../../constants.ts";
export { TOOL_SKILL_PREFIX };
/** Upstream dispatch, wire hygiene and SSE parsing — see engine/dispatch/*.ts. */

import { TOOL_SKILLS, kv } from "../../state.ts";
import { emptyToolSkill, observeToolSkill } from "../../tools.ts";
import type { ToolExecution, ToolSkillRecord } from "../../tools.ts";
import { normalizeNamespace, SHARED_NAMESPACE } from "../../toolbox/store.ts";

/** L1 map key for a tool skill record: bare tool name for the shared
 *  fallback (the pre-packet shape, so existing shared lookups keep
 *  working), `<namespace>\0<tool>` for a namespaced record. Legacy
 *  global KV rows (`[mesh_tool_skills_v1, tool]`) read as "shared". */
export function toolSkillKey(namespace: string | undefined, tool: string): string {
  const ns = normalizeNamespace(namespace);
  return ns === SHARED_NAMESPACE ? tool : `${ns}\0${tool}`;
}

/** KV key for a tool skill record: namespaced, or the legacy global key
 *  for the shared fallback (never migrated, never rewritten). */
export function toolSkillKvKey(namespace: string | undefined, tool: string): string[] {
  const ns = normalizeNamespace(namespace);
  return ns === SHARED_NAMESPACE ? [TOOL_SKILL_PREFIX, tool] : [TOOL_SKILL_PREFIX, ns, tool];
}

/** L1 record for a namespace's tool. Returns undefined when the namespace
 *  has no record. */
export function getToolSkillRecord(namespace: string | undefined, tool: string): ToolSkillRecord | undefined {
  return TOOL_SKILLS.get(toolSkillKey(namespace, tool));
}

/** Raw skill records visible from a namespace (shared + its own, namespaced
 *  wins on a name collision), keyed by bare tool name. This is what
 *  `ctx.locals.tool_skills` carries: consumers such as router_capabilities
 *  run skillSummary() over the records themselves, so summaries won't do. */
export function toolSkillRecordsFor(namespace: string | undefined): Record<string, ToolSkillRecord> {
  const ns = normalizeNamespace(namespace);
  const out: Record<string, ToolSkillRecord> = {};
  const prefix = `${ns}\0`;
  for (const [key, record] of TOOL_SKILLS) {
    if (key.includes("\0")) {
      if (ns !== SHARED_NAMESPACE && key.startsWith(prefix)) out[key.slice(prefix.length)] = record;
    } else {
      out[key] = record;
    }
  }
  return out;
}





/** CAS-update one tool's skill record, with the same optimistic L1 write.
 *  Records are namespaced: the same tool name in two namespaces has two
 *  independent records. `namespace` defaults to "shared". */
export async function atomicUpdateToolSkill(
  tool: string,
  mutator: (current: ToolSkillRecord) => ToolSkillRecord,
  maxRetries = 3,
  namespace: string = SHARED_NAMESPACE,
): Promise<void> {
  const ns = normalizeNamespace(namespace);
  const key = toolSkillKvKey(ns, tool);
  const mapKey = toolSkillKey(ns, tool);
  const now = Date.now();
  const cached = TOOL_SKILLS.get(mapKey);
  const seeded = cached ?? emptyToolSkill(tool, now);
  const optimistic = mutator(seeded);
  TOOL_SKILLS.set(mapKey, optimistic);
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const entry = await kv.get<ToolSkillRecord>(key);
    const updated = mutator(entry.value ?? emptyToolSkill(tool, now));
    const res = await kv.atomic().set(key, updated).commit();
    if (res.ok) {
      TOOL_SKILLS.set(mapKey, updated);
      return;
    }
    await new Promise((r) => setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * operationalNumber("KONO_CAS_RETRY_JITTER_MS")));
  }
  console.warn(`[tools] skill CAS gave up for ${tool} after ${maxRetries} attempts`);
}





export async function recordToolExecution(tool: string, exec: ToolExecution, namespace: string = SHARED_NAMESPACE): Promise<void> {
  try {
    await atomicUpdateToolSkill(tool, (rec) =>
      observeToolSkill(rec, {
        ok: exec.ok,
        ms: exec.ms,
        repaired: exec.repaired ?? false,
        error: exec.ok ? null : exec.error,
        code: exec.ok ? null : exec.code,
      }, Date.now()), 3, namespace);
  } catch (err) {
    console.error("[tools] skill update failed:", err);
  }
}
