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
import { mintDelegation, revokeDelegation } from "./delegation.ts";

/** A sub-agent is an ordinary buffered tool-using completion through this same
 *  router, in the caller's session (shared workspace), marked one level deeper
 *  so it cannot spawn further agents.
 *
 *  Scoped delegation (Packet 2): the sub-agent NEVER inherits the caller's
 *  credentials. Each run mints a fresh `kono_del_` token scoped to the
 *  caller's namespace and the role's tool list (depth 1, no admin), carries
 *  that token as the Bearer, and revokes it in a `finally` when the run ends
 *  — success, failure, or parent abort. Only the session headers
 *  (`x-kono-session` / `x-session-id`, the workspace identity the delegation
 *  is explicitly scoped to) are forwarded; `authorization`,
 *  `x-admin-secret`, `x-api-key` and `x-forwarded-for` are never forwarded.
 *  If minting fails the run fails closed instead of falling back to the
 *  caller's credentials. */
export async function runSubagent(c: Context, t: SubagentTask, depth: number, model: string | undefined, runner: boolean, signal: AbortSignal): Promise<SubagentResult> {
  const t0 = performance.now();
  const finish = (r: SubagentResult): SubagentResult => ({ ...r, ms: Math.round(performance.now() - t0) });
  let token: string | undefined;
  let minted = false;
  try {
    if (t.delegationToken) {
      token = t.delegationToken;
    } else {
      const mintedToken = await mintDelegation({
        namespace: toolNamespace(c),
        roleToolList: toolsForRole(t.role),
        kind: "subagent",
        role: t.role,
        parentRunId: c.req.header("x-kono-run-id") || undefined,
      });
      token = mintedToken.token;
      minted = true;
    }
  } catch (e) {
    return finish({ role: t.role, ok: false, content: "", ms: 0, error: `delegation mint failed: ${errText(e).slice(0, 200)}`, ...(t.taskId ? { taskId: t.taskId } : {}) });
  }
  const headers = new Headers({ "content-type": "application/json", "x-kono-depth": String(depth), authorization: `Bearer ${token}` });
  for (const h of ["x-kono-session", "x-session-id"]) {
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
    return finish({
      role: t.role,
      ok: !err && nk.degraded !== true,
      content,
      model: typeof j.model === "string" ? j.model : undefined,
      tool_rounds: typeof nk.tool_rounds === "number" ? nk.tool_rounds : 0,
      tools: Array.isArray(nk.tools_executed) ? (nk.tools_executed as Json[]).map((e) => `${e.tool}${e.ok ? "" : " ✗"}`).slice(0, 60) : [],
      ms: 0,
      ...(report ? { report } : {}),
      ...(t.taskId ? { taskId: t.taskId } : {}),
      ...(err ? { error: String(err).slice(0, 300) } : {}),
    });
  } catch (e) {
    return finish({ role: t.role, ok: false, content: "", ms: 0, error: errText(e).slice(0, 300), ...(t.taskId ? { taskId: t.taskId } : {}) });
  } finally {
    // Only revoke tokens this run minted; a caller-supplied token belongs to
    // its owner. In-flight calls may finish; NEW requests with this token
    // are refused from here on.
    if (minted && token) await revokeDelegation(token).catch(() => {});
  }
}
