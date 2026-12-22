import { operationalNumber } from "../../engine/operational-settings.ts";
import { contentId } from "../../toolbox/util.ts";
import { recordToolExecution, toolSkillRecordsFor } from "../../engine/dispatch.ts";
import { hydrateToolSkills } from "../../hydrate.ts";
import type { Json } from "../../types.ts";
import { TOOL_SKILLS } from "../../state.ts";
import { executeToolCalls, isMutatingTool, listTools, normalizeToolName, partitionToolCalls, skillSummary, toolResultContent } from "../../tools.ts";
import type { ToolCaps, ToolExecution } from "../../tools.ts";
import type { Span } from "../../trace.ts";
import { logErr, traceAttrs } from "../../util.ts";
import { callKeyFor, detectToolSweep, guardCheck, guardFor, guardRecord, repeatedCallError, sweepRefusal, unchangedObserverNote } from "../../tool-plane/guard.ts";
import type { GuardEntry } from "../../tool-plane/guard.ts";

/** Look up a client-declared tool's schema so its arguments can be graded. */
export function declaredToolSchema(declared: unknown[], name: string): unknown {
  for (const entry of declared ?? []) {
    if (!entry || typeof entry !== "object") continue;
    const holder = entry as Json;
    const fn = (holder.function ?? holder) as Json;
    if (typeof fn.name !== "string") continue;
    if (fn.name === name || fn.name.toLowerCase() === name.toLowerCase()) {
      return fn.parameters ?? fn.input_schema ?? true;
    }
  }
  return undefined;
}



/** The declared tool names for a turn, normalized for comparison. Same
 *  name extraction as declaredToolSchema (a spec's function.name, or the
 *  entry's own name for a bare declaration), so the enforcement set is
 *  exactly the set the grader and the model were shown. */
export function declaredToolNames(declared: unknown[]): Set<string> {
  const names = new Set<string>();
  for (const entry of declared ?? []) {
    if (!entry || typeof entry !== "object") continue;
    const holder = entry as Json;
    const fn = (holder.function ?? holder) as Json;
    if (typeof fn.name === "string" && fn.name) names.add(normalizeToolName(fn.name));
  }
  return names;
}



// ---------------------------------------------------------------------------
// AGENT LOOP PLUMBING
// ---------------------------------------------------------------------------

export interface ToolRoundOutcome {
  /** True when the router owned every call and executed them itself. */
  loop: boolean;
  /** Consecutive successful read-only rounds returned identical results. */
  readLoop?: boolean;
  /** Router note to give the model when `readLoop` stops the loop for a reason other than repeated file reads. */
  loopNote?: string;
  /** `role:"tool"` messages to append, one per executed call, in call order. */
  messages: Array<{ role: string; content: unknown } & Json>;
  executed: Array<{ id: string; name: string; ok: boolean; ms: number; repaired: boolean; error?: string; code?: string; parallel_batch?: string; parallel_size?: number; started_at?: number; ended_at?: number }>;
}



/** Execute a completion's tool calls when — and only when — the plane owns all
 *  of them. Client-declared tools are handed straight back to the caller.
 *  Identical-call memory (REPEATED_CALL blocking, deterministic replay,
 *  twin dedupe) is the shared guard in tool-plane/guard.ts — the same state
 *  the REST entry (runTracedTool) reads and writes, keyed by the request
 *  signal, so a fix to the guard applies identically at both entries. */
export async function executeOwnedToolCalls(
  calls: unknown[],
  opts: { span?: Span; admin?: boolean; signal?: AbortSignal; now?: number; clientNames?: string[]; caps?: ToolCaps; declaredTools?: unknown[]; runId?: string; researchQuality?: string } = {},
): Promise<ToolRoundOutcome> {
  opts.signal?.throwIfAborted();
  const { mine } = partitionToolCalls(calls, { clientNames: opts.clientNames, namespace: opts.caps?.namespace });
  if (mine.length === 0) return { loop: false, messages: [], executed: [] };

  const guard = guardFor(opts.signal);
  const skills = await hydrateToolSkills().catch(() => TOOL_SKILLS);
  opts.signal?.throwIfAborted();
  const locals: Json = { tool_skills: toolSkillRecordsFor(opts.caps?.namespace) as Json, ...(opts.researchQuality === "deep" ? { research_quality: "deep" } : {}) };
  const specs = new Map(listTools(opts.caps?.namespace).map((t) => [t.name, t]));

  type NormCall = (typeof mine)[number];
  type Plan =
    | { kind: "run"; call: NormCall }
    | { kind: "replay"; call: NormCall; content: string }
    | { kind: "blocked"; call: NormCall; entry: GuardEntry }
    | { kind: "not_declared"; call: NormCall }
    | { kind: "denied"; call: NormCall; reason: string }
    | { kind: "twin"; call: NormCall; of: string }
    | { kind: "sweep"; call: NormCall; tools: string[] };
  const plans: Plan[] = [];
  const toRun: NormCall[] = [];
  const roundKeys = new Map<string, string>();
  // Declared-set enforcement (Packet B): when the caller passes the turn's
  // declared tools, a call resolving to a tool outside that set is refused
  // here — before the guard, before execution — with TOOL_NOT_DECLARED.
  // Unknown names are NOT refused here: they fall through to UNKNOWN_TOOL
  // with its did-you-mean hint. No declaredTools means no enforcement.
  const allowed = opts.declaredTools ? declaredToolNames(opts.declaredTools) : undefined;
  // Delegation scope (Packet 2): when caps carry an allowed-tools set, a
  // call outside it is refused here — before execution, replay, or the
  // twin shortcut — so a delegated model can never run a tool its role was
  // not granted, even one it was never declared. Absent caps mean an
  // ordinary request: no scope applies.
  const allowedTools = opts.caps?.allowedTools
    ? new Set(opts.caps.allowedTools.map((n) => normalizeToolName(n)))
    : null;
  // Tool sweep: many distinct tools with throwaway arguments in one round is a
  // smoke test, not work. Refuse the whole round before anything executes.
  const sweep = detectToolSweep(mine.map((c) => ({ name: c.resolved ?? c.name, arguments: c.arguments })), operationalNumber("KONO_TOOL_SWEEP_MIN"));
  if (sweep.sweep) guard.sweeps++;
  for (const call of mine) {
    const name = call.resolved ?? call.name;
    if (sweep.sweep) { plans.push({ kind: "sweep", call, tools: sweep.tools }); continue; }
    if (allowedTools && !allowedTools.has(normalizeToolName(name))) {
      plans.push({ kind: "denied", call, reason: `tool "${name}" is outside this delegation's scope` });
      continue;
    }
    if (allowed && call.resolved && !allowed.has(normalizeToolName(call.resolved))) {
      plans.push({ kind: "not_declared", call });
      continue;
    }
    const spec = specs.get(name);
    const key = callKeyFor(name, call.arguments, spec?.observes ? spec.unchangedArgs : undefined);
    const twinOf = roundKeys.get(key);
    if (twinOf !== undefined) { plans.push({ kind: "twin", call, of: twinOf }); continue; }
    const decision = guardCheck(guard, name, call.arguments, spec ?? false);
    if (decision.decision === "blocked") { plans.push({ kind: "blocked", call, entry: decision.entry }); continue; }
    if (decision.decision === "replay") {
      const base = decision.entry.content
        ?? (decision.entry.execution ? toolResultContent(decision.entry.execution) : JSON.stringify({ error: "tool execution was skipped" }));
      const content = decision.unchanged ? `${base}\n${unchangedObserverNote(name)}` : base;
      plans.push({ kind: "replay", call, content });
      continue;
    }
    roundKeys.set(key, call.id);
    plans.push({ kind: "run", call });
    toRun.push(call);
  }

  const results = toRun.length > 0
    ? await executeToolCalls(
      toRun.map((call) => ({ id: call.id, name: call.resolved ?? call.name, arguments: call.arguments })),
      {
        admin: opts.admin ?? false,
        caps: opts.caps,
        locals,
        signal: opts.signal,
        now: opts.now,
        // Belt and braces: the planning loop already filtered undeclared
        // calls, so this only fires if a future plan path forgets to.
        ...(allowed ? { declared: allowed } : {}),
        runId: opts.runId,
        event: (name, attrs) => opts.span?.event(name, traceAttrs(attrs ?? {})),
      },
    )
    : [];
  opts.signal?.throwIfAborted();
  const byId = new Map(results.map((r) => [r.id, r]));

  const messages: Array<{ role: string; content: unknown } & Json> = [];
  const executed: ToolRoundOutcome["executed"] = [];
  const contentById = new Map<string, string>();
  for (const plan of plans) {
    const call = plan.call;
    const name = call.resolved ?? call.name;
    if (plan.kind === "not_declared") {
      // Refused before execution: no guard record, no telemetry, no
      // 3-failure note — the model sees the refusal and can correct course.
      // The code + error ride the tool message AND the executed entry, so
      // the client timeline renders its "Blocked by <mode>" row from either.
      const error = `TOOL_NOT_DECLARED: ${name} is not in this turn's declared tool set`;
      const content = JSON.stringify({ error, code: "TOOL_NOT_DECLARED" });
      messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content });
      contentById.set(call.id, content);
      executed.push({ id: call.id, name, ok: false, ms: 0, repaired: false, error, code: "TOOL_NOT_DECLARED" });
      console.log(`[tools] ${error} (declared ${allowed?.size ?? 0} tools)`);
      opts.span?.event("tool_not_declared", { tool: name });
      continue;
    }
    if (plan.kind === "denied") {
      const content = JSON.stringify({ error: plan.reason, code: "DELEGATION_SCOPE" });
      messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content });
      contentById.set(call.id, content);
      executed.push({ id: call.id, name, ok: false, ms: 0, repaired: false, error: plan.reason.slice(0, 200), code: "DELEGATION_SCOPE" });
      continue;
    }
    if (plan.kind === "sweep") {
      const error = sweepRefusal(plan.tools);
      const content = JSON.stringify({ error, code: "SWEEP_REFUSED" });
      messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content });
      contentById.set(call.id, content);
      executed.push({ id: call.id, name, ok: false, ms: 0, repaired: false, error: error.slice(0, 200), code: "SWEEP_REFUSED" });
      continue;
    }
    if (plan.kind === "replay") {
      messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: plan.content });
      contentById.set(call.id, plan.content);
      executed.push({ id: call.id, name, ok: true, ms: 0, repaired: false });
      continue;
    }
    if (plan.kind === "blocked") {
      const content = JSON.stringify({
        error: repeatedCallError(name, plan.entry),
        code: "REPEATED_CALL",
      });
      messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content });
      contentById.set(call.id, content);
      executed.push({ id: call.id, name, ok: false, ms: 0, repaired: false, error: "identical call already failed in this request", code: "REPEATED_CALL" });
      continue;
    }
    if (plan.kind === "twin") {
      const content = contentById.get(plan.of) ?? JSON.stringify({ error: "tool execution was skipped" });
      messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content });
      const src = executed.find((e) => e.id === plan.of);
      executed.push({ id: call.id, name, ok: src?.ok ?? false, ms: 0, repaired: src?.repaired ?? false, ...(src && !src.ok ? { error: src.error, code: src.code } : {}) });
      continue;
    }
    const result = byId.get(call.id);
    const execution: ToolExecution | undefined = result?.execution;
    let content = execution ? toolResultContent(execution) : JSON.stringify({ error: "tool execution was skipped" });
    if (execution) {
      const { failures } = guardRecord(guard, name, call.arguments, execution, { stateful: isMutatingTool(name), content, tool: specs.get(name) });
      if (!execution.ok && failures === 3) {
        const rec = skills.get(name);
        const summary = rec ? skillSummary(rec, Date.now()) : null;
        const top = summary?.top_errors?.[0];
        content += `\n[router] ${name} has failed 3 times in this request.${top ? ` Its most common measured failure is ${top.code} (×${top.count})${summary?.last_error ? ` — last: ${summary.last_error.slice(0, 120)}` : ""}.` : ""} Stop retrying the same approach: change the arguments materially, pick a different tool, or state the blocker.`;
      }
      executed.push({
        id: call.id,
        name: execution.tool ?? call.name,
        ok: execution.ok,
        ms: execution.ms,
        repaired: execution.repaired ?? false,
        ...(result?.batch ? { parallel_batch: result.batch.id, parallel_size: result.batch.size } : {}),
        ...(result ? { started_at: result.started_at, ended_at: result.ended_at } : {}),
        ...(execution.ok ? {} : { error: execution.error.slice(0, 200), code: execution.code }),
      });
      // Skill memory compounds in the background; a KV hiccup never fails a request.
      recordToolExecution(execution.tool ?? call.name, execution, opts.caps?.namespace).catch(logErr);
    }
    messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content });
    contentById.set(call.id, content);
  }
  let readLoop = false;
  if (executed.length && executed.every((entry) => entry.ok && entry.name === "fs_read")) {
    const signature = await contentId(messages.map((message) => String(message.content)).sort().join("\n"));
    guard.readRounds = signature === guard.readSignature ? guard.readRounds + 1 : 1;
    guard.readSignature = signature;
    readLoop = guard.readRounds >= operationalNumber("KONO_CHAT_REPEAT_READ_ROUNDS");
  } else { guard.readRounds = 0; guard.readSignature = undefined; }
  // No-progress rounds: nothing new executed (all replayed, blocked, refused or
  // twinned). A few in a row means the model is circling — stop the loop.
  guard.idleRounds = toRun.length === 0 ? guard.idleRounds + 1 : 0;
  const idleLimit = operationalNumber("KONO_TOOL_IDLE_ROUNDS");
  let loopNote: string | undefined;
  if (sweep.sweep && guard.sweeps >= 2) {
    loopNote = "[router] You keep calling many unrelated tools with throwaway arguments. None of those calls ran. Stop probing tools and answer now from what the task has already produced; state any remaining blocker honestly.";
  } else if (idleLimit > 0 && guard.idleRounds >= idleLimit) {
    loopNote = `[router] The last ${guard.idleRounds} tool rounds repeated calls that already ran (or were refused) and changed nothing. The earlier results are in the tool messages. Stop calling tools and answer now using them; state any remaining blocker honestly.`;
  }
  if (loopNote) readLoop = true;
  return { loop: true, messages, executed, ...(readLoop ? { readLoop: true } : {}), ...(loopNote ? { loopNote } : {}) };
}
