import { operationalNumber } from "../engine/operational-settings.ts";
import type { Json, SubagentResult, ToolContext, ToolSpec } from "./types.ts";
import { store } from "./store.ts";

const SKILL_ROLES = ["builder", "debugger", "tester", "reviewer", "researcher"] as const;
type Role = typeof SKILL_ROLES[number];


/** Record observations, not agent-generated instructions or source text.
 * A self-reported success is evidence of a report, not verified correctness. */
export async function recordSkillObservations(reports: SubagentResult[], ctx: ToolContext): Promise<void> {
  const s = store(ctx.caps);
  for (const r of reports.slice(0, 5)) {
    if (!SKILL_ROLES.includes(r.role as Role)) continue;
    const observation = { role: r.role, at: ctx.now, ok: r.ok === true, reported_done: r.report?.done === true, reported_checks: Math.min(40, r.report?.checks?.length ?? 0) };
    await s.put(["skill_observations", r.role, crypto.randomUUID()], observation, operationalNumber("KONO_SKILL_OBSERVATION_RETENTION_MS"));
    await updateRoleSkill(r, ctx);
  }
}

export const skillTools: ToolSpec[] = [{
  name: "skill_catalog", parallelizable: true, kind: "memory", timeoutMs: 120_000,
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

// Only fixed, reviewed guidance may be promoted: reports never become prompt text.
const GUIDANCE = {
  baseline: "State what was verified and what remains uncertain.",
  checks: "Run appropriate independent checks where available; distinguish executed checks from plans and report concrete results.",
  blocked: "If work is blocked, identify the blocker and do not claim completion; report a concrete next step.",
} as const;
type GuidanceId = keyof typeof GUIDANCE;
type SkillVersion = { id: string; at: number; guidance: GuidanceId; reason: string };
type SkillState = { active: string; pinned: boolean; history: SkillVersion[]; recent: Array<{ ok: boolean; done: boolean; checked: boolean }> };
function isRole(role: string): role is Role { return SKILL_ROLES.includes(role as Role); }
function validState(value: SkillState | null): SkillState {
  if (!value || !Array.isArray(value.history) || !Array.isArray(value.recent) || typeof value.active !== 'string' || typeof value.pinned !== 'boolean' || value.history.length > 30 || value.recent.length > 10 || !value.history.every(v => v && typeof v.id === 'string' && Object.hasOwn(GUIDANCE, v.guidance) && typeof v.at === 'number' && typeof v.reason === 'string') || !value.recent.every(v => v && typeof v.ok === 'boolean' && typeof v.done === 'boolean' && typeof v.checked === 'boolean') || !value.history.some(v => v.id === value.active)) {
    return { active: 'baseline', pinned: false, history: [{id:'baseline', at:0, guidance:'baseline', reason:'built-in default'}], recent: [] };
  }
  return value;
}
export async function updateRoleSkill(result: SubagentResult, ctx: ToolContext): Promise<void> {
  if (!isRole(result.role)) return;
  const sample = { ok: result.ok === true, done: result.report?.done === true, checked: !!result.report?.checks?.length };
  const id = crypto.randomUUID();
  await store(ctx.caps).update<SkillState>(['role_skill', result.role], old => {
    const current = validState(old), recent = [...current.recent, sample].slice(-10);
    // A minimum sample avoids changing guidance on a single report. These
    // are advisory heuristics, not a measurement of skill effectiveness.
    if (current.pinned || recent.length < 3) return { ...current, recent };
    const guidance: GuidanceId = recent.filter(x => !x.ok || !x.done).length >= 3 ? 'blocked' : recent.filter(x => !x.checked).length >= 3 ? 'checks' : 'baseline';
    if (current.history.find(v => v.id === current.active)?.guidance === guidance) return { ...current, recent };
    const version: SkillVersion = { id, at: ctx.now, guidance, reason: 'bounded report pattern' };
    return { ...current, recent, active: id, history: [...current.history, version].slice(-30) };
  });
}
export async function activeRoleSkill(role: string, caps?: ToolContext['caps']): Promise<string> {
  if (!isRole(role)) return '';
  const state = validState(await store(caps).get<SkillState>(['role_skill', role]));
  const id = state.history.find(v => v.id === state.active)?.guidance ?? 'baseline';
  return GUIDANCE[id];
}
skillTools.push({
  name: 'skill_history', kind: 'memory', timeoutMs: 120_000,
  description: 'Inspect bounded, namespace-scoped role guidance versions and whether automatic updates are paused. Signals are self-reported, not validated outcomes.',
  parameters: {type:'object', properties:{role:{type:'string',enum:[...SKILL_ROLES]}},required:['role'],additionalProperties:false},
  run: async (args, ctx) => {
    if (typeof args.role !== 'string' || !isRole(args.role)) throw new Error('Unknown skill role');
    const state = validState(await store(ctx.caps).get<SkillState>(['role_skill',args.role]));
    return {role:args.role,active:state.active,pinned:state.pinned,history:state.history.map(v=>({...v,text:GUIDANCE[v.guidance]})),sample_size:state.recent.length,limitation:'Guidance is chosen from fixed templates based on self-reports; it does not verify correctness or prove improvement.'};
  },
}, {
  name: 'skill_rollback', kind: 'memory', timeoutMs: 120_000,
  description: 'Restore a retained role guidance version and pause automatic changes until skill_resume is called.',
  parameters: {type:'object',properties:{role:{type:'string',enum:[...SKILL_ROLES]},version:{type:'string',minLength:1,maxLength:100}},required:['role','version'],additionalProperties:false},
  run: async (args,ctx) => {
    if (typeof args.role !== 'string' || !isRole(args.role) || typeof args.version !== 'string') throw new Error('Invalid role or version');
    const version = args.version;
    const state = await store(ctx.caps).update<SkillState>(['role_skill',args.role],old=>{const s=validState(old);if (!s.history.some(v=>v.id===version)) throw new Error('Version not retained');return {...s,active:version,pinned:true};});
    return {role:args.role,active:state.active,pinned:true};
  },
}, {
  name: 'skill_resume', kind: 'memory', timeoutMs: 120_000,
  description: 'Resume automatic updates to a role guidance profile after rollback.',
  parameters:{type:'object',properties:{role:{type:'string',enum:[...SKILL_ROLES]}},required:['role'],additionalProperties:false},
  run:async(args,ctx)=>{
    if(typeof args.role !== 'string'||!isRole(args.role)) throw new Error('Unknown skill role');
    const state=await store(ctx.caps).update<SkillState>(['role_skill',args.role],old=>({...validState(old),pinned:false,recent:[]}));
    return {role:args.role,active:state.active,pinned:false};
  },
});
