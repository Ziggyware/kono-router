import { DEFAULT_BUILDER_MODEL_ID } from "../../constants.ts";
import type { Json } from "../../types.ts";
import { clamp as clampNum } from "../../math.ts";
import { honoApp } from "../../state.ts";
import { REPORT_CONTRACT, ROLE_MODEL, TEAM_ROLES, parseAgentReport, toolsForRole } from "../../toolbox/team.ts";
import type { SubagentResult, SubagentTask } from "../../toolbox/types.ts";
import { errText, toolNamespace } from "../../util.ts";
import { kv } from "../../state.ts";
import { activeRoleSkill } from "../../toolbox/skills.ts";
import type { Context } from "hono";

/** A sub-agent is an ordinary buffered tool-using completion through this same
 *  router, in the caller's session (shared workspace) with the caller's
 *  credentials, marked one level deeper so it cannot spawn further agents. */
export async function runSubagent(c: Context, t: SubagentTask, depth: number, model: string | undefined, runner: boolean, signal: AbortSignal): Promise<SubagentResult> {
  const t0 = performance.now();
  const headers = new Headers({ "content-type": "application/json", "x-kono-depth": String(depth) });
  for (const h of ["x-kono-session", "x-session-id", "authorization", "x-admin-secret", "x-api-key", "x-forwarded-for"]) {
    const v = c.req.header(h);
    if (v) headers.set(h, v);
  }
  const guidance = await activeRoleSkill(t.role, { kv, namespace: toolNamespace(c) }).catch(() => "");
  const builds = t.role === "builder" || t.role === "debugger";
  const body = {
    model: t.model || model || ROLE_MODEL[t.role] || DEFAULT_BUILDER_MODEL_ID,
    messages: [
      { role: "system", content: `${TEAM_ROLES[t.role] ?? TEAM_ROLES.builder}\n\n${guidance}\n\n${REPORT_CONTRACT}` },
      { role: "user", content: t.task },
    ],
    // The declared list is the permission: a read-only role has no write tool
    // to call, whatever the model decides it wants. `kono_tools` selects which
    // builtins the plane declares; an explicit `tools` array would be parsed as
    // caller-supplied declarations instead, which is not what a role scope is.
    kono_tools: toolsForRole(t.role),
    kono_rounds: Math.round(clampNum(Number(t.rounds) || 20, 1, 32)),
    kono_gate: builds,
    ...(runner ? { kono_runner: true } : {}),
    stream: false,
  };
  try {
    const res = await honoApp.fetch(new Request(new URL("/v1/chat/completions", c.req.url), { method: "POST", headers, body: JSON.stringify(body), signal }));
    const j = JSON.parse(await res.text()) as Json;
    const msg = ((j.choices as Json[] | undefined)?.[0]?.message ?? {}) as Json;
    const nk = (j.kono ?? {}) as Json;
    const err = (j.error as Json | undefined)?.message;
    const content = String(msg.content ?? "").slice(0, 12_000);
    const report = parseAgentReport(content);
    return {
      role: t.role,
      ok: !err && nk.degraded !== true,
      content,
      model: typeof j.model === "string" ? j.model : undefined,
      tool_rounds: typeof nk.tool_rounds === "number" ? nk.tool_rounds : 0,
      tools: Array.isArray(nk.tools_executed) ? (nk.tools_executed as Json[]).map((e) => `${e.tool}${e.ok ? "" : " ✗"}`).slice(0, 60) : [],
      ms: Math.round(performance.now() - t0),
      ...(report ? { report } : {}),
      ...(t.taskId ? { taskId: t.taskId } : {}),
      ...(err ? { error: String(err).slice(0, 300) } : {}),
    };
  } catch (e) {
    return { role: t.role, ok: false, content: "", ms: Math.round(performance.now() - t0), error: errText(e).slice(0, 300), ...(t.taskId ? { taskId: t.taskId } : {}) };
  }
}
