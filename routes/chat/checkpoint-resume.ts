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
import {
  ingestChatTurn,
  type ChatMessageInput,
} from "../../toolbox/rag-ingest.ts";
import { parseStructuredToolCall } from "../../tool-plane/call-parser.ts";
import type {
  CheckpointSaveResult,
  CheckpointSummary,
  PendingToolCall,
  RunCheckpoint,
  RunStatus,
} from "./checkpoint.ts";

// --- RAG indexing hook (Packet 3) -------------------------------------------
// checkpointTurn() is the one save path both chat loops use, so it is the
// one place a chat turn can be indexed without a second pipeline. The hook
// is fire-and-forget: it only enqueues (Packet 1's ingester never throws),
// and a dead embedder or bad input must never fail a turn or a save.
//
// Packet 1 skipped non-string message content; the wiring here FLATTENS
// it first: OpenAI part arrays join their text parts, assistant tool_calls
// render as `tool_calls: name(args)`, image/audio parts are dropped
// (nothing textual to index). RAG output is never re-indexed: the ingester
// drops it via its origin/text loop guard.

export interface FlattenedChatMessage {
  role: string;
  content: string;
  origin?: string;
}

const MAX_TOOL_CALL_ARGS_CHARS = 500;

/** Flatten one checkpoint message to indexable text, or null when it
 *  carries nothing textual (blank content, image-only parts). */
export function flattenMessageContent(
  message: unknown,
): FlattenedChatMessage | null {
  if (!message || typeof message !== "object") return null;
  const m = message as Record<string, unknown>;
  const role = typeof m.role === "string" && m.role ? m.role : "user";
  const origin = typeof m.origin === "string" ? m.origin : undefined;
  const content = m.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
      else if (p.type === "refusal" && typeof p.refusal === "string") {
        parts.push(p.refusal);
      }
      // image_url / input_audio / file parts carry no indexable text.
    }
    text = parts.join("");
  } else if (content !== null && content !== undefined) {
    text = String(content);
  }
  if (!text.trim()) {
    // Assistant messages with tool_calls and no text still name the call:
    // render `tool_calls: name(args), name(args)`.
    const calls = m.tool_calls;
    if (Array.isArray(calls) && calls.length > 0) {
      const rendered: string[] = [];
      for (const rawCall of calls) {
        // Canonical native-dialect parse, render policy: first string name
        // (nested, then flat), "unknown" when neither, arguments as text.
        const call = parseStructuredToolCall(rawCall, {
          requirePlainObject: false,
          requireName: false,
          nameKeys: ["nested-function.name", "name"],
          nameSelection: "first-string",
          nameFallback: "unknown",
          argumentKeys: ["nested-function.arguments"],
          defaultArguments: "",
        });
        if (!call) continue;
        const args = typeof call.arguments === "string" ? call.arguments : "";
        rendered.push(
          `${call.name}(${args.slice(0, MAX_TOOL_CALL_ARGS_CHARS)})`,
        );
      }
      if (rendered.length > 0) text = `tool_calls: ${rendered.join(", ")}`;
    }
  }
  if (!text.trim()) return null;
  return { role, content: text, ...(origin ? { origin } : {}) };
}

/** Enqueue one saved turn for RAG indexing. Fire-and-forget: returns void
 *  synchronously, never throws. Messages are flattened first (see above);
 *  namespace defaults to "shared" (the request's toolNamespace when the
 *  caller passes it); ownerHash is the conversation owner's hash for
 *  audit (D1 — never a key by itself). */
export function hookCheckpointTurnForRag(args: {
  namespace?: string;
  runId: string;
  ownerHash?: string;
  conversationId?: string;
  messages: unknown[];
}): void {
  try {
    if (!args || typeof args !== "object") return;
    if (typeof args.runId !== "string" || !args.runId) return;
    if (!Array.isArray(args.messages) || args.messages.length === 0) return;
    const flattened: ChatMessageInput[] = [];
    for (const m of args.messages) {
      const f = flattenMessageContent(m);
      if (f) flattened.push(f);
    }
    if (flattened.length === 0) return;
    ingestChatTurn({
      namespace: args.namespace?.trim() || "shared",
      runId: args.runId,
      ...(args.ownerHash ? { ownerHash: args.ownerHash } : {}),
      ...(args.conversationId
        ? { conversationId: args.conversationId }
        : {}),
      messages: flattened,
    });
  } catch {
    // Indexing must never fail a turn or a checkpoint save.
  }
}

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
    const fresh = Date.now() - cp.updatedAt < 15_000;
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
 * Release a claim whose continuation never got started (the internal
 * resume call was rejected before any turn saved progress: edge/host
 * 429, gateway 502/503, network throw). Without this the run sits
 * "running" under a fresh claim with no live holder, and every retry
 * for the next 60s is refused `run_claimed` — the exact lockout that
 * turned one transient rate-limit into a dead turn.
 *
 * Guarded three ways so it can never roll back real work: the caller
 * must present the claim it took, the run must still be that claim's
 * "running" record, and the checkpoint seq must be unchanged since
 * the claim (any save by the continuation advances seq, after which
 * the checkpoint belongs to the turn, not the claim). Returns true
 * only when the run was actually returned to "checkpointed".
 */
export async function releaseRunClaim(runId: string, owner: string, claim: string, expectedSeq: number): Promise<boolean> {
  const cp = await loadRunCheckpoint(runId);
  if (!cp || cp.owner !== owner || !claim || cp.claim !== claim) return false;
  if (cp.status !== "running" || cp.seq !== expectedSeq) return false;
  const saved = await saveRunCheckpoint({
    runId, owner, claim,
    status: "checkpointed",
    messages: cp.messages, toolRound: cp.toolRound, streamedText: cp.streamedText,
    tried: cp.tried, seenCalls: cp.seenCalls, pendingToolCalls: cp.pendingToolCalls,
    stallRounds: cp.stallRounds, gateRounds: cp.gateRounds, lengthTurns: cp.lengthTurns,
    lastEventSeq: cp.lastEventSeq, createdAt: cp.createdAt,
    ...(cp.model ? { model: cp.model } : {}),
    ...(cp.ambiguous !== undefined ? { ambiguous: cp.ambiguous } : {}),
    ...(cp.ambiguousReason ? { ambiguousReason: cp.ambiguousReason } : {}),
  });
  return saved.ok;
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
  /** Tool namespace the turn ran in (x-kono-session); defaults to
   *  "shared" for RAG scoping when the caller does not pass it. */
  namespace?: string;
  /** Conversation id when the caller knows it (chat loops do not track
   *  one today, so this is usually absent — runId links the turn). */
  conversationId?: string;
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
  const doSave = () => saveRunCheckpoint({
    runId: args.runId, owner: args.owner, claim: args.claim, model: args.model,
    status: args.status, messages: args.messages, toolRound: args.toolRound,
    streamedText: args.streamedText, tried: args.tried, seenCalls: args.seenCalls,
    pendingToolCalls: args.pendingToolCalls, stallRounds: args.stallRounds,
    gateRounds: args.gateRounds, lengthTurns: args.lengthTurns,
    budgetRemainingMs: args.budgetRemainingMs, lastEventSeq: args.lastEventSeq,
    finishReason: args.finishReason,
  });
  // One retry on timeout: the save is seq-fenced/idempotent, and a KV
  // stall that ate the first window often clears for the second.
  let saved = await checkpointSaveWithTimeout(doSave());
  if (saved === null) saved = await checkpointSaveWithTimeout(doSave());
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
  // Index the turn only once it is durably saved: a failed save must not
  // index messages the checkpoint does not hold, and the throttled path
  // above returns early (the next real save indexes the fuller history —
  // content-addressed ids make re-indexing free). Fire-and-forget.
  if (result.ok) {
    hookCheckpointTurnForRag({
      namespace: args.namespace,
      runId: args.runId,
      ownerHash: args.owner,
      conversationId: args.conversationId,
      messages: args.messages,
    });
  }
  return { result, savedAtMs: result.ok ? now : args.lastSavedAtMs };
}

export function checkpointSummary(cp: RunCheckpoint): CheckpointSummary {
  return toSummary(cp);
}
