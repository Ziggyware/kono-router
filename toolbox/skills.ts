import type { Json, SubagentResult, ToolContext, ToolSpec } from "./types.ts";
import { store } from "./store.ts";

const SKILL_ROLES = ["builder", "debugger", "tester", "reviewer", "researcher"] as const;
type Role = typeof SKILL_ROLES[number];
const TTL = 30 * 24 * 60 * 60 * 1000;

/** Record observations, not agent-generated instructions or source text.
 * A self-reported success is evidence of a report, not verified correctness. */
export async function recordSkillObservations(reports: SubagentResult[], ctx: ToolContext): Promise<void> {
  const s = store(ctx.caps);
  for (const r of reports.slice(0, 5)) {
    if (!SKILL_ROLES.includes(r.role as Role)) continue;
    const observation = { role: r.role, at: ctx.now, ok: r.ok === true, reported_done: r.report?.done === true, reported_checks: Math.min(40, r.report?.checks?.length ?? 0) };
    await s.put(["skill_observations", r.role, crypto.randomUUID()], observation, TTL);
  }
}

export const skillTools: ToolSpec[] = [{
  name: "skill_catalog", kind: "memory", timeoutMs: 15000,
  description: "Inspect automatically updated role skill observations from agent_team in the current namespace. Reports are self-reported and not independent verification. Does not execute instructions or actions.",
  parameters: { type: "object", properties: { role: { type: "string", enum: [...SKILL_ROLES] } }, additionalProperties: false },
  run: async (args: Json, ctx: ToolContext) => {
    if (args.role !== undefined && !SKILL_ROLES.includes(args.role as Role)) throw new Error("Unknown skill role");
    const roles = args.role ? [args.role as Role] : SKILL_ROLES;
    const s = store(ctx.caps);
    const skills = [];
    for (const role of roles) {
      const rows = await s.list<{role:string;at:number;ok:boolean;reported_done:boolean;reported_checks:number}>(["skill_observations", role], { limit: 200 });
      const records = rows.map((r) => r.value).filter((v) => v && v.role === role && Number.isFinite(v.at) && typeof v.ok === "boolean" && typeof v.reported_done === "boolean" && typeof v.reported_checks === "number");
      skills.push({ role, observations: records.length, completed_calls: records.filter((v) => v.ok).length, self_reported_done: records.filter((v) => v.reported_done).length, with_reported_checks: records.filter((v) => v.reported_checks > 0).length, latest_in_sample: records.length ? Math.max(...records.map((v) => v.at)) : null, truncated: rows.length === 200 });
    }
    return { skills, retention_days: 30, limitation: "Counts reflect at most 200 stored observations per role, not necessarily the most recent; reports are self-reported and not independently verified." };
  },
}];
