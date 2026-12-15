import { VALID_ROLES } from "../../constants.ts";
import type { Json } from "../../types.ts";
import { kv } from "../../state.ts";
import type { SubagentTask } from "../../toolbox/types.ts";
import { executeTool, isMutatingTool, normalizeToolName, resolveTool } from "../../tools.ts";
import type { ToolCaps, ToolExecution } from "../../tools.ts";
import type { Span } from "../../trace.ts";
import { logErr, toolNamespace, traceAttrs } from "../../util.ts";
import { verifyAdminCredentialSync, warmAdminPassword } from "../admin-password.ts";
import { runSubagent } from "../mesh.ts";
import { runSpecialist } from "../mesh/specialist.ts";
import { delegationScopeOf, inspectDelegation, isDelegationBearer, stashedDelegation } from "../mesh/delegation.ts";
import type { Context } from "hono";
import { recordToolExecution } from "./skills.ts";
import { guardCheck, guardFor, guardRecord, repeatedCallError, unchangedObserverNote } from "../../tool-plane/guard.ts";
import { wireToolCall } from "../../tool-plane/call-parser.ts";

/** Tool capabilities for a request: its session's store, and — one level deep
 *  only — the sub-agent runner behind agent_team.
 *
 *  Scoped delegation (Packet 2): depth comes from the delegation token, never
 *  from the `x-kono-depth` header alone. A request bearing a delegation token
 *  is depth 1 even if the header claims 0, so it never gets `subagent` /
 *  `specialist` injected. A validated row (stashed on the request by chat
 *  setup or runTracedTool) additionally pins the granted namespace and the
 *  role's tool list as `allowedTools`, which the execution layer enforces. */
export function toolCaps(c: Context, model?: string, runner = false): ToolCaps {
  const stash = stashedDelegation(c);
  const delegated = stash !== undefined || isDelegationBearer(c);
  const depth = stash?.depth ?? (delegated ? 1 : Number(c.req.header("x-kono-depth") ?? c.req.header("x-nokey-depth") ?? 0) || 0);
  return {
    kv,
    namespace: stash?.namespace ?? toolNamespace(c),
    ...(runner ? { runner: true } : {}),
    ...(stash ? { delegation: delegationScopeOf(stash), allowedTools: [...stash.roleToolList] } : {}),
    ...(depth < 1 ? { subagent: (t: SubagentTask, signal: AbortSignal) => runSubagent(c, t, depth + 1, model, runner, signal) } : {}),
    ...(depth < 1 ? { specialist: (req, signal) => runSpecialist(c, req, depth + 1, model, signal) } : {}),
  };
}





/** Admin context for tool routes: same fail-closed semantics as the
 *  requireAdmin guard. No admin credential (env ADMIN_SECRET or saved
 *  admin password) means the deployment has no admin tier at all —
 *  admin tools stay hidden and refuse to execute, and no request is
 *  treated as admin. Non-admin tools and routes are unaffected.
 *
 *  Delegated requests are likewise never admin: a delegation token
 *  carries no admin scope and the admin secret is never forwarded into a
 *  delegation. */
export function isAdminContext(c: Context): boolean {
  if (isDelegationBearer(c)) return false;
  // Shared verification: trimmed env ADMIN_SECRET or the saved admin
  // password (record warmed at boot / by admin routes; cold = closed).
  void warmAdminPassword();
  return verifyAdminCredentialSync(c.req.header("x-admin-secret") || "");
}





export function normalizeMessages(raw: unknown, promptFallback?: unknown): Array<{ role: string; content: unknown }> {
  const out: Array<{ role: string; content: unknown }> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const m = item as Json;
      const role = typeof m.role === "string" && VALID_ROLES.has(m.role.toLowerCase())
        ? m.role.toLowerCase()
        : "user";
      let content: unknown = m.content;
      if (content === undefined || content === null) {
        content = typeof m.text === "string" ? m.text : "";
      }
      if (content && typeof content === "object" && !Array.isArray(content)) {
        content = JSON.stringify(content);
      }
      const msg: { role: string; content: unknown } & Json = { role, content: typeof content === "string" ? content : content ?? "" };
      // Tool round-trips: every tool result must still pair with its assistant call.
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        msg.tool_calls = (m.tool_calls as Json[]).map(wireToolCall);
        if (msg.content === "") msg.content = null;
      }
      if (typeof m.tool_call_id === "string") msg.tool_call_id = m.tool_call_id;
      if (typeof m.name === "string") msg.name = m.name;
      out.push(msg);
    }
  }
  if (out.length === 0) {
    const fallback = typeof promptFallback === "string" && promptFallback.trim()
      ? promptFallback
      : "Please reply with a short acknowledgement.";
    out.push({ role: "user", content: fallback });
  }
  return out;
}





/** One direct tool execution: traced, executed with the caller's admin and
 *  session scope, and recorded (awaited, so a response's `totals` include it).
 *  The shared per-request guard (tool-plane/guard.ts — the same state the
 *  chat planner reads, keyed by the request signal) applies here too: an
 *  identical call that already failed in this request is not executed again
 *  (REPEATED_CALL), and a deterministic success replays without re-running
 *  or double-counting skill telemetry. Callers that pass no signal
 *  (compile, rag) get a throwaway guard and keep today's behavior.
 *
 *  Delegated requests resolve their token row here (chat requests already
 *  passed it in setup): a revoked/expired token refuses the call outright,
 *  and a call to a tool outside the token's role list is refused with
 *  DELEGATION_SCOPE instead of executing. */
export async function runTracedTool(
  c: Context,
  parent: Span,
  call: { id: string; name: string; arguments: unknown },
  o: { locals: Json; timeoutMs?: number; signal?: AbortSignal; declared?: Iterable<string> },
): Promise<ToolExecution> {
  const span = parent.child("tool", { name: call.name, id: call.id });
  // Keep one inspectable request/response pair per tool span. The trace panel
  // is admin-only and caps bodies; this links a call's exact arguments to its
  // result/error instead of forcing operators to infer it from parent events.
  span.io("request", { id: call.id, name: call.name, arguments: call.arguments });
  const inspection = await inspectDelegation(c);
  if (inspection.status === "invalid") {
    const refused: ToolExecution = {
      ok: false,
      tool: call.name,
      code: "DELEGATION_REVOKED",
      error: `Delegation token ${inspection.reason}`,
      ms: 0,
    };
    span.io("response", { ok: false, code: refused.code, error: refused.error });
    span.end("error", { ms: 0, code: refused.code });
    return refused;
  }
  const caps = toolCaps(c);
  if (caps.allowedTools) {
    const canonical = resolveTool(call.name, caps.namespace).tool?.name ?? normalizeToolName(call.name);
    const allowed = new Set(caps.allowedTools.map((n) => normalizeToolName(n)));
    if (!allowed.has(normalizeToolName(canonical))) {
      const refused: ToolExecution = {
        ok: false,
        tool: canonical,
        code: "DELEGATION_SCOPE",
        error: `tool "${canonical}" is outside this delegation's scope`,
        ms: 0,
      };
      span.io("response", { ok: false, code: refused.code, error: refused.error });
      span.end("error", { ms: 0, code: refused.code });
      return refused;
    }
  }
  const guard = o.signal ? guardFor(o.signal) : undefined;
  let executed = true;
  let execution: ToolExecution;
  if (guard) {
    const { tool } = resolveTool(call.name);
    const decision = guardCheck(guard, call.name, call.arguments, tool ?? false);
    if (decision.decision === "blocked") {
      execution = {
        ok: false,
        tool: tool?.name ?? call.name,
        code: "REPEATED_CALL",
        error: repeatedCallError(call.name, decision.entry),
        ms: 0,
      };
      executed = false;
    } else if (decision.decision === "replay") {
      execution = decision.entry.execution!;
      if (decision.unchanged && execution.ok) {
        const r = execution.result;
        execution = { ...execution, result: r && typeof r === "object" && !Array.isArray(r)
          ? { ...(r as Record<string, unknown>), unchanged_note: unchangedObserverNote(tool?.name ?? call.name) }
          : r };
      }
      executed = false;
    } else {
      execution = await executeTool(call.name, call.arguments, {
        admin: isAdminContext(c),
        locals: o.locals,
        caps,
        timeoutMs: o.timeoutMs,
        signal: o.signal,
        now: Date.now(),
        declared: o.declared,
        event: (name, attrs) => span.event(name, traceAttrs(attrs ?? {})),
      });
      // A declared-set refusal executed nothing: it must not be recorded as
      // a guard failure (an identical retry would otherwise escalate to
      // REPEATED_CALL instead of repeating the honest refusal). Every other
      // outcome records exactly as before — successes included, or
      // deterministic replay loses its record.
      if (execution.ok || execution.code !== "TOOL_NOT_DECLARED") {
        guardRecord(guard, call.name, call.arguments, execution, { stateful: isMutatingTool(call.name), tool: tool ?? undefined });
      }
    }
  } else {
    execution = await executeTool(call.name, call.arguments, {
      admin: isAdminContext(c),
      locals: o.locals,
      caps,
      timeoutMs: o.timeoutMs,
      signal: o.signal,
      now: Date.now(),
      declared: o.declared,
      event: (name, attrs) => span.event(name, traceAttrs(attrs ?? {})),
    });
  }
  // A refused call executed nothing, so it never enters skill telemetry either.
  if (!execution.ok && execution.code === "TOOL_NOT_DECLARED") executed = false;
  span.io("response", execution.ok
    ? { ok: true, result: execution.result, repaired: execution.repaired, repairs: execution.repairs, truncated: execution.truncated }
    : { ok: false, code: execution.code, error: execution.error, issues: execution.issues });
  span.end(execution.ok ? "ok" : "error", {
    ms: execution.ms,
    strategy: execution.strategy ?? "",
    repairs: (execution.repairs ?? []).join(",").slice(0, 160),
    ...(execution.ok ? { bytes: execution.bytes, truncated: execution.truncated } : { code: execution.code }),
  });
  // app_runner is internal housekeeping (the dashboard's job pump), not a
  // model-chosen tool: its executions never enter skill telemetry, where
  // polling would otherwise drown the real signal. Blocked and replayed
  // calls executed nothing, so they never enter telemetry either.
  if (executed && (execution.tool ?? call.name) !== "app_runner") {
    await recordToolExecution(execution.tool ?? call.name, execution, caps.namespace).catch(logErr);
  }
  return execution;
}
