// Bounded, in-request DAG orchestration over the existing scoped subagent runner.
import type { Json, SubagentResult, ToolSpec } from "./types.ts";
import { TEAM_ROLES } from "./team.ts";

type Step = { id: string; role: string; task: string; depends_on: string[]; model?: string };
type Outcome = { id: string; status: "done" | "failed" | "blocked"; reason?: string; report?: SubagentResult };

function parseSteps(input: unknown): Step[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 12) throw new Error("workflow requires 1 to 12 steps");
  const ids = new Set<string>();
  const steps = input.map((value): Step => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid step");
    const v = value as Json;
    if (typeof v.id !== "string" || !/^[a-zA-Z0-9_-]{1,40}$/.test(v.id) || ids.has(v.id)) throw new Error("invalid or duplicate step id");
    ids.add(v.id);
    if (typeof v.role !== "string" || !Object.hasOwn(TEAM_ROLES, v.role)) throw new Error(`invalid role for ${v.id}`);
    if (typeof v.task !== "string" || v.task.trim().length < 8 || v.task.length > 4000) throw new Error(`invalid task for ${v.id}`);
    if (v.model !== undefined && (typeof v.model !== "string" || !v.model || v.model.length > 120)) throw new Error(`invalid model for ${v.id}`);
    const deps = v.depends_on === undefined ? [] : v.depends_on;
    if (!Array.isArray(deps) || deps.length > 11 || deps.some((d) => typeof d !== "string") || new Set(deps).size !== deps.length) throw new Error(`invalid dependencies for ${v.id}`);
    return { id: v.id, role: v.role, task: v.task.trim(), depends_on: deps as string[], ...(v.model ? { model: v.model as string } : {}) };
  });
  for (const step of steps) for (const dep of step.depends_on) if (!ids.has(dep) || dep === step.id) throw new Error(`unknown or self dependency ${dep} for ${step.id}`);
  const visited = new Set<string>();
  const remaining = new Set(steps.map((s) => s.id));
  while (remaining.size) {
    const ready = steps.filter((s) => remaining.has(s.id) && s.depends_on.every((d) => visited.has(d)));
    if (!ready.length) throw new Error("workflow dependency cycle");
    for (const step of ready) { remaining.delete(step.id); visited.add(step.id); }
  }
  return steps;
}

export const workflowTools: ToolSpec[] = [{
  name: "agent_workflow", kind: "task", timeoutMs: 900_000,
  description: "Run a bounded DAG of role-scoped subagents in the shared workspace, with up to four concurrent steps. Dependencies run only after their prerequisites self-report done; failures block descendants. Tasks must be self-contained: prior reports are not forwarded. This is in-request execution, not durable scheduling or independent verification.",
  parameters: { type: "object", properties: { steps: { type: "array", minItems: 1, maxItems: 12, items: { type: "object", properties: { id: {type:"string", minLength:1, maxLength:40}, role: {type:"string", enum:Object.keys(TEAM_ROLES)}, task: {type:"string", minLength:8, maxLength:4000}, depends_on: {type:"array", maxItems:11, items:{type:"string"}}, model:{type:"string", minLength:1, maxLength:120} }, required:["id","role","task"], additionalProperties:false } } }, required:["steps"], additionalProperties:false },
  run: async (args, ctx) => {
    const spawn = ctx.caps?.subagent;
    if (!spawn) throw new Error("sub-agents cannot start workflows; do the work directly");
    const steps = parseSteps(args.steps);
    const results = new Map<string, Outcome>();
    ctx.event?.("agent_workflow", { phase: "start", steps: steps.length });
    while (results.size < steps.length) {
      if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error("workflow cancelled");
      for (const step of steps) {
        if (results.has(step.id)) continue;
        const failed = step.depends_on.filter((id) => results.has(id) && results.get(id)!.status !== "done");
        if (failed.length) results.set(step.id, { id: step.id, status: "blocked", reason: `prerequisites failed or blocked: ${failed.join(", ")}` });
      }
      const ready = steps.filter((s) => !results.has(s.id) && s.depends_on.every((id) => results.get(id)?.status === "done")).slice(0, 4);
      if (!ready.length) {
        if (results.size === steps.length) break;
        // Propagate blocking across multiple levels, including non-topological input.
        continue;
      }
      const wave = await Promise.all(ready.map(async (step): Promise<Outcome> => {
        ctx.event?.("agent_workflow.step", { id: step.id, role: step.role, phase: "start" });
        try {
          const timeoutMs = Math.max(1, Math.min(300_000, Math.floor(ctx.deadlineMs - performance.now())));
          const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]);
          const report = await spawn({ role: step.role, task: step.task, ...(step.model ? { model: step.model } : {}), timeoutMs }, signal);
          const done = report.ok === true && report.report?.done === true;
          ctx.event?.("agent_workflow.step", { id: step.id, phase: "end", ok: done, ms: report.ms });
          return { id: step.id, status: done ? "done" : "failed", ...(!done ? { reason: report.ok ? "missing or incomplete self-reported completion" : "agent execution failed" } : {}), report: { ...report, content: report.content.slice(0, 2000) } };
        } catch (e) {
          ctx.event?.("agent_workflow.step", { id: step.id, phase: "end", ok: false });
          return { id: step.id, status: "failed", reason: String(e instanceof Error ? e.message : e).slice(0, 300) };
        }
      }));
      for (const result of wave) results.set(result.id, result);
    }
    const outcomes = steps.map((s) => results.get(s.id)!);
    ctx.event?.("agent_workflow", { phase: "end", ok: outcomes.every((r) => r.status === "done") });
    return { ok: outcomes.every((r) => r.status === "done"), steps: outcomes, limitation: "Completion is self-reported, not independently verified; no durable resume or automatic rollback." };
  },
}];
