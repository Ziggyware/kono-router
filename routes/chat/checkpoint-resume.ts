// Checkpoint resume-side operations: claiming a run for a new holder,
// operator reconciliation, resume message shaping, and the shared
// per-turn save path both chat loops use. Split from checkpoint.ts
// (save + types + storage via checkpoint-store.ts) for cohesive size;
// imports run one way (resume -> checkpoint/store), no cycle.
import { KV_STORAGE_STATUS } from "../../state.ts";
/** The checkpoint-save cap lives in the single deadline authority
 *  (engine/deadline.ts); re-exported here so the import surface for the
 *  resume path is unchanged. */
import { CHECKPOINT_SAVE_TIMEOUT_MS, checkpointSaveTimeoutMs } from "../../engine/deadline.ts";
export { CHECKPOINT_SAVE_TIMEOUT_MS, checkpointSaveTimeoutMs };
import { loadRunCheckpoint } from "./checkpoint-store.ts";
import { manifestToSummary, toManifest } from "./checkpoint-store.ts";
import {
  checkpointDue,
  RUN_CHECKPOINT_TTL_MS,
  saveRunCheckpoint,
} from "./checkpoint.ts";
import type {
  CheckpointSaveResult,
  CheckpointSummary,
  PendingToolCall,
  RunCheckpoint,
  RunStatus,
} from "./checkpoint.ts";

function toSummary(cp: RunCheckpoint): CheckpointSummary {
  return manifestToSummary(toManifest(cp, "", 0));
}

/** Await a checkpoint save, giving up after the save timeout. Returns
 * null on timeout; the save keeps running in the background (a late KV
 * write is harmless — it may even persist the checkpoint) and the race
 * holds a rejection handler on it, so a late failure can never surface
 * as an unhandled rejection after we gave up. */
export async function checkpointSaveWithTimeout<T>(save: Promise<T>): Promise<T | null> {
  const ms = checkpointSaveTimeoutMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      save.then(
        (value) => { clearTimeout(timer); return value as T | null; },
        (err: unknown) => { clearTimeout(timer); throw err; },
      ),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Claim a run for a new holder (resume). Refuses while another holder's
 * claim is live on a running run; returns the checkpoint with the new
 * claim, or null when the run does not exist.
 */
export async function claimRunCheckpoint(runId: string, owner: string): Promise<{ checkpoint: RunCheckpoint; claim: string } | { ambiguous: true; reason: string } | null> {
  const cp = await loadRunCheckpoint(runId);
  if (!cp) return null;
  if (cp.owner !== owner) return null; // indistinguishable from unknown — no existence leak
  if (cp.claim && cp.status === "running" && cp.updatedAt > Date.now() - RUN_CHECKPOINT_TTL_MS) {
    // A claim is only live while its holder is plausibly still running.
    // A checkpointed/completed/failed run, or a stale running claim, is
    // claimable; a fresh running claim is not — the old holder may still
    // be executing side-effecting tools.
    const fresh = Date.now() - cp.updatedAt < 60_000;
    if (fresh) return { ambiguous: true, reason: "run is claimed by a live holder; wait or reconcile" };
  }
  const claim = crypto.randomUUID();
  const saved = await saveRunCheckpoint({
    runId, owner, claim,
    status: cp.status === "completed" || cp.status === "failed" ? cp.status : "running",
    messages: cp.messages, toolRound: cp.toolRound, streamedText: cp.streamedText,
    tried: cp.tried, seenCalls: cp.seenCalls, pendingToolCalls: cp.pendingToolCalls,
    stallRounds: cp.stallRounds, gateRounds: cp.gateRounds, lengthTurns: cp.lengthTurns,
    lastEventSeq: cp.lastEventSeq, createdAt: cp.createdAt,
  });
  if (!saved.ok) return { ambiguous: true, reason: saved.reason ?? "claim failed" };
  const reloaded = await loadRunCheckpoint(runId);
  if (!reloaded) return null;
  return { checkpoint: reloaded, claim };
}

/**
 * Operator reconciliation for an interrupted run (durable_workflow pattern):
 * only after verifying the old holder has stopped. Clears the live claim
 * and marks the run ambiguous with the operator's note, so the next resume
 * knows the outcome of in-flight work was unknowable.
 */
export async function reconcileRunCheckpoint(runId: string, owner: string, note: string): Promise<RunCheckpoint | null> {
  if (!note.trim() || note.length > 300) throw new Error("Reconciliation requires a note (1-300 chars)");
  const cp = await loadRunCheckpoint(runId);
  if (!cp || cp.owner !== owner) return null;
  const saved = await saveRunCheckpoint({
    runId, owner, claim: crypto.randomUUID(),
    status: "checkpointed",
    messages: cp.messages, toolRound: cp.toolRound, streamedText: cp.streamedText,
    tried: cp.tried, seenCalls: cp.seenCalls,
    pendingToolCalls: cp.pendingToolCalls.map((p) => ({ ...p, state: "ambiguous" as const })),
    stallRounds: cp.stallRounds, gateRounds: cp.gateRounds, lengthTurns: cp.lengthTurns,
    lastEventSeq: cp.lastEventSeq, createdAt: cp.createdAt,
    ambiguous: true, ambiguousReason: `Operator reconciliation: ${note}`,
    // Reconcile is the explicit override of a live claim — the only
    // caller allowed to bypass the fence, and only with a recorded note.
    forceReconcile: true,
  });
  if (!saved.ok) throw new Error(saved.reason ?? "reconcile failed");
  return await loadRunCheckpoint(runId);
}

/** Messages safe to hand back to the model on resume: executed tool
 *  results verbatim; pending calls are NOT re-issued — they are returned
 *  separately so the caller can ask the model to re-decide them with fresh
 *  call ids, or mark the step ambiguous. */
export function resumeMessages(cp: RunCheckpoint): { messages: unknown[]; pending: PendingToolCall[] } {
  return { messages: structuredClone(cp.messages), pending: structuredClone(cp.pendingToolCalls) };
}

/**
 * The one save path both chat loops (stream + buffered) use, so they
 * cannot diverge. Tool-round, stall/deadline and pre-failover saves pass
 * force:true and always write; streaming saves are throttled to one per
 * 5s and return the previous saved-at timestamp when skipped.
 */
export async function checkpointTurn(args: {
  runId: string;
  owner: string;
  claim: string;
  model: string;
  messages: unknown[];
  toolRound: number;
  streamedText: string;
  tried: Iterable<string>;
  seenCalls?: Iterable<string>;
  pendingToolCalls?: PendingToolCall[];
  stallRounds: number;
  gateRounds: number;
  lengthTurns: number;
  budgetRemainingMs?: number;
  lastEventSeq: number;
  status: RunStatus;
  finishReason?: string;
  force?: boolean;
  lastSavedAtMs?: number;
  nowMs?: number;
}): Promise<{ result: CheckpointSaveResult; savedAtMs: number | undefined }> {
  const now = args.nowMs ?? Date.now();
  if (!args.force && !checkpointDue(args.lastSavedAtMs, now)) {
    return {
      result: {
        ok: false, runId: args.runId, seq: args.lastEventSeq,
        persistent: KV_STORAGE_STATUS.persistent, status: args.status,
        claim: args.claim, reason: "throttled: at most one checkpoint per 5s while streaming",
      },
      savedAtMs: args.lastSavedAtMs,
    };
  }
  // The save itself is bounded (see CHECKPOINT_SAVE_TIMEOUT_MS): a KV
  // store stalled behind lock contention must degrade to "save failed"
  // instead of hanging the chat loop that awaited it.
  const ms = checkpointSaveTimeoutMs();
  const saved = await checkpointSaveWithTimeout(saveRunCheckpoint({
    runId: args.runId, owner: args.owner, claim: args.claim, model: args.model,
    status: args.status, messages: args.messages, toolRound: args.toolRound,
    streamedText: args.streamedText, tried: args.tried, seenCalls: args.seenCalls,
    pendingToolCalls: args.pendingToolCalls, stallRounds: args.stallRounds,
    gateRounds: args.gateRounds, lengthTurns: args.lengthTurns,
    budgetRemainingMs: args.budgetRemainingMs, lastEventSeq: args.lastEventSeq,
    finishReason: args.finishReason,
  }));
  if (saved === null) {
    return {
      result: {
        ok: false, runId: args.runId, seq: args.lastEventSeq,
        persistent: KV_STORAGE_STATUS.persistent, status: args.status,
        claim: args.claim,
        reason: `checkpoint save timed out after ${ms}ms (KV store stalled)`,
      },
      savedAtMs: args.lastSavedAtMs,
    };
  }
  const result = saved;
  return { result, savedAtMs: result.ok ? now : args.lastSavedAtMs };
}

export function checkpointSummary(cp: RunCheckpoint): CheckpointSummary {
  return toSummary(cp);
}
