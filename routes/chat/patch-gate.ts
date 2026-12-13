/** Apply/reject hold gate for model-proposed patches (visibility-and-control packet).
 *
 * Today the agent executes fs_patch/fs_write the moment the model emits
 * them. With the gate on, a patch call is HELD instead:
 *
 *   1. preview — the call runs with dry_run:true, which returns the real
 *      diff without writing anything (toolbox/files/tools.ts);
 *   2. propose — the stream loop yields a `patch_proposal` SSE frame with
 *      that diff, and the chat UI shows Apply / Reject;
 *   3. decide — the user posts a decision to
 *      POST /v1/chat/runs/:id/patch-decision, recorded in KV;
 *   4. apply or reject — an applied call executes for real; a rejected
 *      call never executes, and the model gets a tool result saying the
 *      user rejected it so it can re-plan instead of retrying silently.
 *
 * The gate is OPT-IN per request (`kono_patch_approval: true` in the chat
 * body; the dashboard sends it when tools:auto is on). API clients that
 * do not send it are unaffected, and the buffered path never gates —
 * proposals need a live SSE stream to show. A decision timeout rejects
 * safely: a patch never lands on silence.
 *
 * Scope: fs_patch and fs_write only — the two tools with a verified
 * dry_run diff. fs_patch_symbol has no dry_run preview, so it stays
 * outside the gate until it gains one (see docs/TODO.md). */

import { patchDecisionMs } from "../../engine/deadline.ts";
import { kv } from "../../state.ts";
import { executeToolCalls, toolResultContent } from "../../tools.ts";
import type { ToolCaps } from "../../toolbox/types.ts";
import type { ToolRoundOutcome } from "../chat-dispatch.ts";

/** Tools whose calls are held for approval. */
export const PATCH_GATE_TOOLS: readonly string[] = ["fs_patch", "fs_write"];

/** Decisions live long enough to outlast one slow read; they are keyed by
 *  run + call id and never reused across runs. */
export const PATCH_DECISION_TTL_MS = 10 * 60_000;

export type PatchDecision = "apply" | "reject";

export interface PatchProposal {
  callId: string;
  name: string;
  path: string;
  diff: string;
  changed: boolean;
  created?: boolean;
}

export interface PatchCall {
  id: string;
  name: string;
  arguments: string;
}

/** True when this tool call writes a file through a previewable patch path. */
export function isPatchGateTool(name: string): boolean {
  return (PATCH_GATE_TOOLS as readonly string[]).includes(name);
}

/** Explicit opt-in only: the gate never engages unless the caller asked. */
export function patchGateEnabled(body: unknown): boolean {
  return !!body && typeof body === "object" && (body as Record<string, unknown>).kono_patch_approval === true;
}

export function patchDecisionKey(runId: string, callId: string): Deno.KvKey {
  return ["kono_patch_decision_v1", runId, callId];
}

export async function recordPatchDecision(runId: string, callId: string, decision: PatchDecision): Promise<void> {
  await kv.set(patchDecisionKey(runId, callId), { decision, at: Date.now() }, { expireIn: PATCH_DECISION_TTL_MS });
}

export async function readPatchDecision(runId: string, callId: string): Promise<PatchDecision | null> {
  const value = (await kv.get(patchDecisionKey(runId, callId))).value as { decision?: unknown } | null;
  return value?.decision === "apply" || value?.decision === "reject" ? value.decision : null;
}

/** Poll KV for the user's decision. A timeout, or an aborted signal, is a
 *  REJECT — the safe default — and the caller reports `timedOut` so the UI
 *  can say the patch timed out instead of pretending the user rejected it. */
export async function waitPatchDecision(
  runId: string,
  callId: string,
  opts: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<{ decision: PatchDecision; timedOut: boolean }> {
  const timeoutMs = opts.timeoutMs ?? patchDecisionMs();
  const pollMs = Math.max(5, Math.min(2_000, opts.pollMs ?? 500));
  const started = Date.now();
  // One abort race for the whole wait — not a fresh listener per poll.
  const aborted = new Promise<never>((_resolve, reject) => {
    if (opts.signal?.aborted) reject(opts.signal.reason instanceof Error ? opts.signal.reason : new Error("aborted"));
    else opts.signal?.addEventListener("abort", () => reject(opts.signal!.reason instanceof Error ? opts.signal!.reason : new Error("aborted")), { once: true });
  });
  // Prevent an unhandled rejection if the wait ends first: the abort side
  // is only ever awaited through the race below.
  aborted.catch(() => {});
  for (;;) {
    opts.signal?.throwIfAborted();
    const decision = await readPatchDecision(runId, callId).catch(() => null);
    if (decision) return { decision, timedOut: false };
    if (Date.now() - started >= timeoutMs) return { decision: "reject", timedOut: true };
    await Promise.race([
      new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, timeoutMs - (Date.now() - started))))),
      aborted,
    ]);
  }
}

/** Split one tool round into patch calls (held) and everything else. */
export function partitionPatchCalls<T extends { name: string }>(calls: T[]): { patch: T[]; other: T[] } {
  const patch: T[] = [];
  const other: T[] = [];
  for (const call of calls) (isPatchGateTool(call.name) ? patch : other).push(call);
  return { patch, other };
}

/** Run each patch call with dry_run:true and collect the real diffs.
 *  A call whose preview itself errors (bad anchor, missing file, stale
 *  hash) produces NO proposal: it is executed normally so the model sees
 *  the real error instead of an approval card for a patch that cannot land. */
export async function previewPatchCalls(
  calls: PatchCall[],
  opts: { caps?: ToolCaps; signal?: AbortSignal } = {},
): Promise<Map<string, PatchProposal>> {
  const proposals = new Map<string, PatchProposal>();
  if (calls.length === 0) return proposals;
  const dryCalls = calls.map((call) => {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
    } catch {
      args = {};
    }
    return { id: call.id, name: call.name, arguments: JSON.stringify({ ...args, dry_run: true }) };
  });
  const results = await executeToolCalls(dryCalls, { caps: opts.caps, signal: opts.signal });
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const execution = results[i]?.execution;
    if (!execution?.ok) continue;
    let preview: Record<string, unknown>;
    try {
      preview = JSON.parse(toolResultContent(execution)) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (preview?.dry_run !== true) continue;
    const path = typeof preview.path === "string" ? preview.path : "";
    const diff = typeof preview.diff === "string" ? preview.diff : "";
    if (!path) continue;
    proposals.set(call.id, {
      callId: call.id,
      name: call.name,
      path,
      diff,
      changed: preview.changed === true,
      ...(preview.created === true ? { created: true } : {}),
    });
  }
  return proposals;
}

/** Tool-result content for a rejected patch: the model must know the USER
 *  rejected it (not a tool error) so it re-plans instead of retrying. */
export function patchRejectionContent(name: string, path: string): string {
  return JSON.stringify({
    error: `The user rejected this ${name} patch for ${path}; it was NOT applied and the file is unchanged. Do not retry the same patch. Ask the user what to change, or propose a different approach.`,
    code: "PATCH_REJECTED",
  });
}

/** Splice rejection entries back into a tool-round outcome in original call
 *  order. Approved patch calls and non-patch calls keep the real outcome
 *  from executeOwnedToolCalls; rejected ones get a synthetic tool message
 *  and an executed entry with code PATCH_REJECTED. */
export function mergeGatedOutcome(
  outcome: ToolRoundOutcome,
  roundCalls: Array<{ id: string; name: string; arguments: string }>,
  decisions: Map<string, PatchDecision>,
): ToolRoundOutcome {
  const messageById = new Map(outcome.messages.map((m) => [String((m as Record<string, unknown>).tool_call_id ?? ""), m]));
  const executedById = new Map(outcome.executed.map((e) => [e.id, e]));
  const messages: ToolRoundOutcome["messages"] = [];
  const executed: ToolRoundOutcome["executed"] = [];
  for (const call of roundCalls) {
    const decision = decisions.get(call.id);
    if (decision === "reject") {
      const path = (() => {
        try {
          return String((JSON.parse(call.arguments || "{}") as Record<string, unknown>).path ?? "");
        } catch {
          return "";
        }
      })();
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: patchRejectionContent(call.name, path),
      });
      executed.push({ id: call.id, name: call.name, ok: false, ms: 0, repaired: false, error: "patch rejected by the user", code: "PATCH_REJECTED" });
      continue;
    }
    const message = messageById.get(call.id);
    if (message) messages.push(message);
    const entry = executedById.get(call.id);
    if (entry) executed.push(entry);
  }
  return { loop: outcome.loop, messages, executed, ...(outcome.readLoop ? { readLoop: true } : {}) };
}
