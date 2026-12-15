import { operationalNumber } from "../engine/operational-settings.ts";
// Multi-agent work: one call fans a job out to specialised sub-agents that run
// concurrently, each a complete tool-using agent loop in the same session (so
// they share the workspace), and returns every agent's report. The kernel
// supplies the runner (caps.subagent); sub-agents get none, so teams never nest.
//
// What makes the team modern rather than just parallel:
//   - each role is *capability-scoped*: the tool list declared to the agent is
//     the permission, so a reviewer cannot write files even if it tries;
//   - each role has a default lane (builders on code, reviewers on smart,
//     researchers on fast) so a team does not spend its budget on one model;
//   - every agent must end with a machine-readable report block, which is parsed
//     (not read as prose) and used to settle the task board and to brief the
//     verification pass;
//   - a builder team is verified by a reviewer in the same call unless one was
//     already part of the team;
//   - each agent has its own wall clock; one slow agent cannot hold the call.

import { DEFAULT_AGENT_MODEL_ID, DEFAULT_BUILDER_MODEL_ID, MODEL_LANES } from "../constants.ts";
import type { Json, SubagentReport, SubagentResult, ToolSpec } from "./types.ts";
import { ensureAssignedTask, settleBoardTask } from "./task-board.ts";
import { recordSkillObservations } from "./skills.ts";

export const TEAM_ROLES: Record<string, string> = {
  builder: "You are a builder agent on a team. Implement exactly your assigned part in the workspace with the fs tools: use code_overview/code_query/code_feature/code_file/code_symbol/code_routes/code_split_plan/code_dependencies/code_tests/code_audit/code_cycles and fs_outline/fs_read_symbol/fs_find_refs to navigate, check stale/fingerprint, then read source before editing; patch precisely and keep to your files unless the task says otherwise (teammates are editing other parts concurrently; a refused edit with a changed sha256 means re-read and re-apply). Run ws_check on your files and fix what it reports. Finish with a short report: files changed, what they do, anything left open.",
  tester: "You are a test engineer agent on a team. Use code_query/code_feature/code_file/code_symbol/code_dependencies/code_tests to locate existing behavior, then read the source before asserting expected outcomes. Write tests for the assigned behaviour into the workspace: tests/<flow>.test.json UI cases ({\"name\", \"steps\": [click/type/press/select/check/wait_for/expect/eval steps]}) for every user-visible flow; assert ARIA attributes, classes, checked/disabled state as well as text where relevant. Add *.test.js unit tests (test/expect) for non-trivial logic. Run app_test {all: true}. Do not change application code. Report each failing case with the step, message and likely cause.",
  reviewer: "You are a code reviewer agent on a team. Use code_query/code_feature/code_file/code_symbol/code_dependencies/code_tests/code_routes/code_audit/code_cycles and fs_outline/fs_read_symbol/fs_find_refs to locate relevant code, check stale/fingerprint, then inspect source and run ws_check and app_debug. Find real defects: logic errors, broken edge cases, unhandled errors, accessibility and security problems, mismatches with the request. Do not edit files. Report each finding as file:line — the problem — the concrete fix, most severe first; say plainly if you found nothing.",
  debugger: "You are a debugging agent on a team. Use code_query/code_feature/code_file/code_symbol/code_dependencies/code_tests/code_routes/code_audit/code_cycles and fs_outline/fs_read_symbol/fs_find_refs to locate the path, check stale/fingerprint, then reproduce the reported problem with app_debug and app_test. Apply the smallest correct fix with fs_patch, and confirm with app_debug (wait_ms) and app_test. Report the cause, the fix and the evidence it works.",
  researcher: "You are a research agent on a team. Use web_search and web_fetch to answer the assigned question with current, sourced facts (APIs, library usage, versions). Do not edit workspace files. Report concise findings with source URLs.",
};

/** Tool names each role is *declared*. Declaration is enforcement: the tool
 *  plane refuses a call to a name the request did not declare, so a read-only
 *  role has no write tool to misuse. */
export const ROLE_TOOLS: Record<string, string[]> = {
  builder: ["fs_read", "fs_semantic", "fs_outline", "fs_read_symbol", "fs_find_refs", "fs_patch_symbol", "fs_write", "fs_patch", "fs_list", "fs_grep", "fs_move", "fs_delete", "ws_check", "app_debug", "app_test", "task", "web_search", "web_fetch", "memory_recall", "code_overview", "code_feature", "code_file", "code_query", "code_symbol", "code_routes", "code_split_plan", "code_dependencies", "code_tests", "code_audit", "code_cycles"],
  debugger: ["fs_read", "fs_semantic", "fs_outline", "fs_read_symbol", "fs_find_refs", "fs_patch_symbol", "fs_write", "fs_patch", "fs_list", "fs_grep", "ws_check", "app_debug", "app_test", "task", "web_search", "memory_recall", "code_overview", "code_feature", "code_file", "code_query", "code_symbol", "code_routes", "code_split_plan", "code_dependencies", "code_tests", "code_audit", "code_cycles"],
  tester: ["eval_cases", "fs_read", "fs_semantic", "fs_outline", "fs_read_symbol", "fs_find_refs", "fs_patch_symbol", "fs_write", "fs_patch", "fs_list", "fs_grep", "app_test", "app_debug", "ws_check", "task", "memory_recall", "code_overview", "code_feature", "code_file", "code_query", "code_symbol", "code_routes", "code_split_plan", "code_dependencies", "code_tests", "code_audit", "code_cycles"],
  reviewer: ["eval_cases", "fs_read", "fs_semantic", "fs_outline", "fs_read_symbol", "fs_find_refs", "fs_list", "fs_grep", "ws_check", "app_debug", "app_test", "task", "memory_recall", "code_overview", "code_feature", "code_file", "code_query", "code_symbol", "code_routes", "code_split_plan", "code_dependencies", "code_tests", "code_audit", "code_cycles"],
  researcher: ["eval_cases", "web_search", "web_fetch", "http_request", "rag_search", "memory_recall", "task"],
};

/** Default lane per role: spend the cheap models on reading and the strong ones
 *  on building and reviewing. A caller-supplied model always wins. */
export const ROLE_MODEL: Record<string, string> = {
  builder: DEFAULT_BUILDER_MODEL_ID,
  debugger: DEFAULT_BUILDER_MODEL_ID,
  tester: DEFAULT_BUILDER_MODEL_ID,
  reviewer: DEFAULT_AGENT_MODEL_ID,
  researcher: MODEL_LANES.fast,
};

/** The report contract appended to every role prompt. Parsed, not read. */
export const REPORT_CONTRACT =
  "End your reply with exactly one fenced block:\n```report\n{\"files\": [\"path\"], \"checks\": [\"what you ran and its result\"], \"open\": [], \"done\": true}\n```\nList real paths you changed (or read, if you cannot write), the checks you actually ran, and anything unfinished. Nothing after the block.";

/** Which tools a role may hold. Unknown roles fall back to the builder set. */
export function toolsForRole(role: string): string[] {
  return ROLE_TOOLS[role] ?? ROLE_TOOLS.builder;
}

/** Parse the report block. Accepts a fenced ```report/```json block or a bare
 *  trailing object; returns null rather than guessing from prose. */
export function parseAgentReport(content: string): SubagentReport | null {
  const text = typeof content === "string" ? content : "";
  const pick = (raw: string): SubagentReport | null => {
    try {
      const j = JSON.parse(raw.trim()) as Record<string, unknown>;
      if (!j || typeof j !== "object") return null;
      if (!Array.isArray(j.files) && !Array.isArray(j.checks) && typeof j.done !== "boolean") return null;
      const list = (v: unknown): string[] | undefined =>
        Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 40).map((x) => (x as string).slice(0, 300)) : undefined;
      return {
        ...(list(j.files) ? { files: list(j.files) } : {}),
        ...(list(j.checks) ? { checks: list(j.checks) } : {}),
        ...(list(j.open) ? { open: list(j.open) } : {}),
        ...(typeof j.done === "boolean" ? { done: j.done } : {}),
      };
    } catch {
      return null;
    }
  };
  const fences = [...text.matchAll(/```(?:report|json)?\s*\n([\s\S]*?)```/g)];
  for (let i = fences.length - 1; i >= 0; i--) {
    const parsed = pick(fences[i][1]);
    if (parsed) return parsed;
  }
  const brace = text.lastIndexOf("{");
  if (brace >= 0) {
    const end = text.lastIndexOf("}");
    if (end > brace) return pick(text.slice(brace, end + 1));
  }
  return null;
}

/** The reviewer brief built from what the builders reported. */
export function reviewBrief(built: SubagentResult[]): string {
  const files = [...new Set(built.flatMap((r) => r.report?.files ?? []))].slice(0, 24);
  const checks = built.flatMap((r) => (r.report?.checks ?? []).map((c) => `${r.role}: ${c}`)).slice(0, 12);
  const open = built.flatMap((r) => (r.report?.open ?? []).map((o) => `${r.role}: ${o}`)).slice(0, 12);
  return [
    "Verify the work just completed by the builders on this team. Do not edit files.",
    files.length ? `Files reported changed: ${files.join(", ")}.` : "The builders reported no files; find what actually changed before judging.",
    checks.length ? `Checks they claim to have run: ${checks.join("; ")}.` : "They reported no checks; run ws_check and app_debug yourself.",
    open.length ? `They flagged open: ${open.join("; ")}.` : "",
    "Read each file, run ws_check and app_debug, and judge the result against the assignment. Report defects as file:line — problem — fix, most severe first; say plainly if you found nothing.",
  ].filter(Boolean).join(" ");
}

export const teamTools: ToolSpec[] = [
  {
    name: "agent_team",
    kind: "task",
    aliases: ["spawn_agents", "delegate", "subagents", "parallel_agents", "team"],
    timeoutMs: 900_000,
    description:
      "Assign parts of the plan to specialised sub-agents and run them concurrently (up to 4, each a full tool-using agent sharing the workspace). Roles are capability-scoped — builder and debugger write code, tester writes tests, reviewer and researcher are read-only, researcher uses the web. Give each agent a self-contained task: goal, files owned, acceptance test; Every agent is automatically created/assigned on the task board, marked active before it starts, and settled done/blocked from its report; pass task_id to bind it to an existing step. Every agent returns a parsed report (files, checks, open, done) instead of prose. Unless the team already contains a reviewer, builders are verified by an automatic reviewer pass whose verdict is returned with the team. Use it whenever the plan has two or more independent steps.",
    parameters: {
      type: "object",
      properties: {
        agents: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          items: {
            type: "object",
            properties: {
              role: { type: "string", enum: Object.keys(TEAM_ROLES) },
              task: { type: "string", description: "Self-contained assignment: goal, files/areas owned, constraints, how done is judged." },
              model: { type: "string", description: `Optional model or lane; defaults to the role's lane (builder/tester ${ROLE_MODEL.builder}, reviewer ${ROLE_MODEL.reviewer}, researcher ${ROLE_MODEL.researcher}).` },
              task_id: { type: "string", description: "Optional existing task-board id; when omitted one is created. It is assigned to this agent, marked active, then settled done/blocked." },
            },
            required: ["role", "task"],
            additionalProperties: false,
          },
        },
        verify: { type: "boolean", default: true, description: "Run a reviewer pass over the builders' output when no reviewer is in the team." },
      },
      required: ["agents"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const spawn = ctx.caps?.subagent;
      if (!spawn) throw new Error("sub-agents cannot start their own teams; do the work directly");
      const agents = (args.agents as Json[]).slice(0, 4).map((a) => ({
        role: String(a.role),
        task: String(a.task ?? "").trim(),
        ...(typeof a.model === "string" && a.model ? { model: a.model } : {}),
        ...(typeof a.task_id === "string" && a.task_id ? { taskId: a.task_id } : {}),
      }));
      for (const a of agents) {
        if (!TEAM_ROLES[a.role]) throw new Error(`unknown role ${a.role}; use ${Object.keys(TEAM_ROLES).join(", ")}`);
        if (a.task.length < 8) throw new Error(`${a.role}: task is empty — give each agent a self-contained assignment`);
      }

      // Tracking is automatic: create/resolve, assign, and activate every
      // agent's board task before any agent starts.
      if (ctx.caps) {
        for (let i = 0; i < agents.length; i++) {
          const a = agents[i];
          const tracked = await ensureAssignedTask(ctx.caps, {
            id: a.taskId, title: a.task.split("\n")[0], assignee: `${a.role}-${i + 1}`, status: "active", notes: a.task, now: ctx.now,
          });
          agents[i] = { ...a, taskId: tracked.id };
        }
      }
      // One wall clock per agent, plus the caller's cancellation.
      const runOne = async (a: (typeof agents)[number]): Promise<SubagentResult> => {
        ctx.event?.("agent_team.agent", { role: a.role, phase: "start" });
        const ms = operationalNumber("KONO_TEAM_AGENT_MS");
        const timeout = AbortSignal.timeout(ms);
        const anyFn = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
        const signal = anyFn ? anyFn([ctx.signal, timeout]) : timeout;
        const result = await spawn({ ...a, timeoutMs: ms }, signal);
        ctx.event?.("agent_team.agent", { role: a.role, phase: "end", ok: result.ok, ms: result.ms });
        return { ...result, ...(a.taskId ? { taskId: a.taskId } : {}) };
      };

      ctx.event?.("agent_team", { agents: agents.map((a) => a.role).join(",") });
      const settled = await Promise.allSettled(agents.map(runOne));
      const reports: SubagentResult[] = settled.map((r, i) =>
        r.status === "fulfilled"
          ? r.value
          : { role: agents[i].role, ok: false, content: "", ms: 0, error: String((r.reason as Error)?.message ?? r.reason).slice(0, 300), ...(agents[i].taskId ? { taskId: agents[i].taskId } : {}) }
      );

      // Settle the plan from each report (deps/acceptance still gate done).
      const settledSteps: Array<{ id: string; title: string; status: string; assignee?: string }> = [];
      if (ctx.caps) {
        for (const r of reports) {
          if (!r.taskId) continue;
          const settled = await settleBoardTask(ctx.caps, r.taskId, {
            ok: r.ok && (r.report?.done ?? true), assignee: r.role,
            checks: r.report?.checks, error: r.error, open: r.report?.open,
          }).catch(() => null);
          if (settled) settledSteps.push(settled);
        }
      }

      // Self-verification: a builder team without a reviewer gets one.
      const builders = reports.filter((r) => (r.role === "builder" || r.role === "debugger") && r.ok);
      const hasReviewer = agents.some((a) => a.role === "reviewer");
      let verification: SubagentResult | undefined;
      if (args.verify !== false && !hasReviewer && builders.length > 0) {
        ctx.event?.("agent_team.agent", { role: "reviewer", phase: "start" });
        const reviewTask = ctx.caps ? await ensureAssignedTask(ctx.caps, { title: "Verify team output", assignee: "reviewer", status: "active", now: ctx.now }).catch(() => null) : null;
        verification = await spawn({ role: "reviewer", task: reviewBrief(builders), ...(reviewTask ? { taskId: reviewTask.id } : {}) }, ctx.signal);
        if (ctx.caps && reviewTask) {
          const settled = await settleBoardTask(ctx.caps, reviewTask.id, { ok: verification.ok && (verification.report?.done ?? true), assignee: "reviewer", checks: verification.report?.checks, error: verification.error, open: verification.report?.open }).catch(() => null);
          if (settled) settledSteps.push(settled);
        }
        ctx.event?.("agent_team.agent", { role: "reviewer", phase: "end", ok: verification.ok, ms: verification.ms });
      }

      // Record bounded role telemetry automatically; it contains no task text,
      // and a storage failure must not turn a completed team run into a failure.
      await recordSkillObservations([...reports, ...(verification ? [verification] : [])], ctx).catch(() => {});
      return {
        agents: reports.length,
        ok: reports.every((r) => r.ok) && (verification ? verification.ok : true),
        reports,
        ...(settledSteps.length ? { settled: settledSteps } : {}),
        ...(verification ? { verification: { ok: verification.ok, model: verification.model, report: verification.report ?? null, content: verification.content.slice(0, 4_000) } } : {}),
        next: verification && verification.ok ? "verified — integrate and finish" : "read the reports, fix what failed, then rerun the checks",
      };
    },
  },
];
