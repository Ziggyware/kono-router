import type { Json } from "../../types.ts";
import { clamp as clampNum } from "../../math.ts";
import { honoApp } from "../../state.ts";
import { TEAM_ROLES } from "../../toolbox/team.ts";
import type { SubagentResult, SubagentTask } from "../../toolbox/types.ts";
import { errText } from "../../util.ts";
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
  const builds = t.role === "builder" || t.role === "debugger";
  const body = {
    model: t.model || model || "free:code",
    messages: [{ role: "system", content: TEAM_ROLES[t.role] ?? TEAM_ROLES.builder }, { role: "user", content: t.task }],
    tools: "auto",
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
    return {
      role: t.role,
      ok: !err && nk.degraded !== true,
      content: String(msg.content ?? "").slice(0, 12_000),
      model: typeof j.model === "string" ? j.model : undefined,
      tool_rounds: typeof nk.tool_rounds === "number" ? nk.tool_rounds : 0,
      tools: Array.isArray(nk.tools_executed) ? (nk.tools_executed as Json[]).map((e) => `${e.tool}${e.ok ? "" : " ✗"}`).slice(0, 60) : [],
      ms: Math.round(performance.now() - t0),
      ...(err ? { error: String(err).slice(0, 300) } : {}),
    };
  } catch (e) {
    return { role: t.role, ok: false, content: "", ms: Math.round(performance.now() - t0), error: errText(e).slice(0, 300) };
  }
}
