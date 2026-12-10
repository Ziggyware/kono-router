import { operationalNumber } from "../operational-settings.ts";
import { TOOL_SKILL_PREFIX } from "../../constants.ts";
export { TOOL_SKILL_PREFIX };
/** Upstream dispatch, wire hygiene and SSE parsing — see engine/dispatch/*.ts. */

import { TOOL_SKILLS, kv } from "../../state.ts";
import { emptyToolSkill, observeToolSkill } from "../../tools.ts";
import type { ToolExecution, ToolSkillRecord } from "../../tools.ts";





/** CAS-update one tool's skill record, with the same optimistic L1 write. */
export async function atomicUpdateToolSkill(
  tool: string,
  mutator: (current: ToolSkillRecord) => ToolSkillRecord,
  maxRetries = 3,
): Promise<void> {
  const key = [TOOL_SKILL_PREFIX, tool];
  const now = Date.now();
  const cached = TOOL_SKILLS.get(tool);
  const seeded = cached ?? emptyToolSkill(tool, now);
  const optimistic = mutator(seeded);
  TOOL_SKILLS.set(tool, optimistic);
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const entry = await kv.get<ToolSkillRecord>(key);
    const updated = mutator(entry.value ?? emptyToolSkill(tool, now));
    const res = await kv.atomic().set(key, updated).commit();
    if (res.ok) {
      TOOL_SKILLS.set(tool, updated);
      return;
    }
    await new Promise((r) => setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * operationalNumber("KONO_CAS_RETRY_JITTER_MS")));
  }
  console.warn(`[tools] skill CAS gave up for ${tool} after ${maxRetries} attempts`);
}





export async function recordToolExecution(tool: string, exec: ToolExecution): Promise<void> {
  try {
    await atomicUpdateToolSkill(tool, (rec) =>
      observeToolSkill(rec, {
        ok: exec.ok,
        ms: exec.ms,
        repaired: exec.repaired ?? false,
        error: exec.ok ? null : exec.error,
        code: exec.ok ? null : exec.code,
      }, Date.now()));
  } catch (err) {
    console.error("[tools] skill update failed:", err);
  }
}
