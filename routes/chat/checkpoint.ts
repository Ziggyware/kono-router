/**
 * routes/chat/checkpoint.ts — durable per-run checkpoints for chat completions.
 *
 * Problem: mid-run state (messages[], toolRound, streamedText, the call-guard
 * seen set) lives only in the per-request in-memory loop and dies with the
 * request or a client disconnect. A resume today is prompt-replay from the
 * client: it re-sends history + retained text, text-only, and is blocked
 * while a tool call is pending.
 *
 * This module persists a run checkpoint in KV so a disconnected run can be
 * re-attached and continued without replaying completed work:
 *
 *   ["kono_run_v1", runId]                 manifest (small, CAS-swapped)
 *   ["kono_run_v1", runId, "chunks", gen, i]  payload chunks (<=30KB each)
 *
 * Chunking follows routes/conversations.ts (Deno KV values cap at 64 KiB):
 * immutable chunks are published first, then the small manifest is swapped
 * atomically; readers never see a partial write. TTL is 7 days, the same as
 * agent_runs. Claim fencing follows toolbox/durable-workflow.ts: a run
 * claimed by a live holder cannot be silently overwritten — a conflicting
 * save reports `ambiguous: true` and the operator reconciles explicitly.
 *
 * Guarantees:
 * - Completed work is never replayed: messages[] holds executed tool
 *   results verbatim, and resume restores them as-is.
 * - Pending tool calls (result unknown) are recorded as pending and are
 *   NEVER re-executed: on resume the model re-decides the call with a fresh
 *   call id, or the step is marked ambiguous.
 * - Deterministic call ids (`call_<toolRound>_<index>`) let resume match
 *   calls to their results; see tool-plane/partition.ts.
 * - When KV_STORAGE_STATUS reports a volatile backend (persistent:false),
 *   checkpoints are still written to the in-memory store but flagged
 *   `persistent: false` everywhere, so no caller can mistake them for
 *   durable saves.
 *
 * `saveRunCheckpoint` never throws: Packet A calls it from stall/deadline
 * hooks where an exception would break the loop. Failures are reported in
 * the returned result object.
 */
import { kv, KV_STORAGE_STATUS } from "../../state.ts";

export const RUN_CHECKPOINT_KEY = "kono_run_v1";
/** Same retention as agent_runs (routes/agent-run/route.ts). */
export const RUN_CHECKPOINT_TTL_MS = 7 * 86_400_000;
/** Chunk payloads well under the 64 KiB Deno KV value cap. */
export const RUN_CHECKPOINT_CHUNK_BYTES = 30_000;
export const RUN_CHECKPOINT_MAX_VALUE_BYTES = 60_000;
/** At most one checkpoint write per 5s while streaming (tool-round,
 *  stall/deadline and pre-failover saves are always written). */
export const RUN_CHECKPOINT_MIN_INTERVAL_MS = 5_000;
/** A turn that ends on finish_reason "length" continues as a new turn
 *  under the same run id; bounded so a pathological model cannot loop. */
export const MAX_LENGTH_TURNS = 8;
/** Tool-call batches stay at or under this size per round. */
export const MAX_TOOL_CALLS_PER_ROUND = 32;

export type RunStatus = "running" | "checkpointed" | "completed" | "failed";

export interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
  round: number;
  /** "pending" = result unknown, must never be re-executed blindly.
   *  "ambiguous" = interrupted while the outcome was unknowable; an
   *  operator (or the model re-deciding with a fresh call id) reconciles. */
  state: "pending" | "ambiguous";
  note?: string;
}

export interface RunCheckpoint {
  version: 1;
  runId: string;
  /** sha256 of auth/session/anon — same identity as routes/protocols/shared.ts ownerKey. */
  owner: string;
  /** Claim token of the live holder; empty when no holder owns the run. */
  claim: string | null;
  status: RunStatus;
  createdAt: number;
  updatedAt: number;
  /** Monotonic event sequence; SSE checkpoint/resume frames carry it. */
  seq: number;
  model?: string;
  /** FULL message history, including tool_call_ids and executed tool results. */
  messages: unknown[];
  toolRound: number;
  /** In-progress assistant text of the current turn (not yet in messages). */
  streamedText: string;
  /** UTF-8 byte offset of streamedText — resume continues exactly here. */
  streamedTextByteOffset: number;
  /** Tuple ids already tried this run (failover exclusion). */
  tried: string[];
  /** Tool call ids already seen/executed (call-guard seen map, serialized). */
  seenCalls: string[];
  pendingToolCalls: PendingToolCall[];
  stallRounds: number;
  gateRounds: number;
  lengthTurns: number;
  budgetRemainingMs?: number;
  lastEventSeq: number;
  /** True only when the backend can survive a restart. */
  persistent: boolean;
  /** Set when the run was interrupted with an unknowable outcome. */
  ambiguous?: boolean;
  ambiguousReason?: string;
  finishReason?: string;
}

/** What a chat loop hands to saveRunCheckpoint. Everything except runId
 *  is optional so Packet A's hook can save a partial snapshot. */
export interface CheckpointSaveInput {
  runId: string;
  owner: string;
  model?: string;
  /**
   * Alias for `model`, as carried by the ChatRequestState spread from
   * Packet A's stall call site (routes/chat/dispatch.ts onStall passes
   * `{ ...state, claim, budgetRemainingMs }`, and state names the model
   * `reqModel`). `model` wins when both are given; without this alias a
   * stall-first checkpoint would record no model and a later resume
   * would fall back to the default model instead of the requested one.
   */
  reqModel?: string;
  status?: RunStatus;
  messages?: unknown[];
  toolRound?: number;
  streamedText?: string;
  tried?: Iterable<string>;
  seenCalls?: Iterable<string>;
  pendingToolCalls?: PendingToolCall[];
  stallRounds?: number;
  gateRounds?: number;
  lengthTurns?: number;
  budgetRemainingMs?: number;
  lastEventSeq?: number;
  /** Claim token of the holder saving; minted when omitted on first save. */
  claim?: string;
  createdAt?: number;
  finishReason?: string;
  ambiguous?: boolean;
  ambiguousReason?: string;
  /**
   * Operator reconciliation only (reconcileRunCheckpoint): bypasses the
   * live-claim fence, because reconcile IS the explicit, noted override
   * of a live claim. Never set from a chat loop or a resume — a normal
   * save that hits a live claim must fail ambiguous instead.
   */
  forceReconcile?: boolean;
}

export interface CheckpointSaveResult {
  ok: boolean;
  runId: string;
  seq: number;
  persistent: boolean;
  status: RunStatus;
  claim: string | null;
  /** True when another live holder owns the run — do NOT overwrite. */
  ambiguous?: boolean;
  reason?: string;
}

export interface CheckpointSummary {
  runId: string;
  status: RunStatus;
  owner: string;
  createdAt: number;
  updatedAt: number;
  seq: number;
  lastEventSeq: number;
  model?: string;
  toolRound: number;
  messageCount: number;
  streamedTextBytes: number;
  pendingToolCalls: PendingToolCall[];
  triedCount: number;
  seenCallCount: number;
  stallRounds: number;
  gateRounds: number;
  lengthTurns: number;
  persistent: boolean;
  ambiguous?: boolean;
  ambiguousReason?: string;
  finishReason?: string;
}

type Manifest = {
  chunkedRun: true;
  version: 1;
  runId: string;
  owner: string;
  claim: string | null;
  status: RunStatus;
  createdAt: number;
  updatedAt: number;
  generation: string;
  chunks: number;
  seq: number;
  lastEventSeq: number;
  model?: string;
  toolRound: number;
  messageCount: number;
  streamedTextBytes: number;
  pendingToolCalls: PendingToolCall[];
  triedCount: number;
  seenCallCount: number;
  stallRounds: number;
  gateRounds: number;
  lengthTurns: number;
  persistent: boolean;
  ambiguous?: boolean;
  ambiguousReason?: string;
  finishReason?: string;
};

const runKey = (runId: string): Deno.KvKey => [RUN_CHECKPOINT_KEY, runId];
const chunkKey = (runId: string, generation: string, i: number): Deno.KvKey =>
  [RUN_CHECKPOINT_KEY, runId, "chunks", generation, i];

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Storage durability for this host. When persistent is false the resume
 *  endpoint must say so and must not promise durability. */
export function checkpointPersistence(): { persistent: boolean; backend: string; durability: string; warning: string | null } {
  return {
    persistent: KV_STORAGE_STATUS.persistent,
    backend: KV_STORAGE_STATUS.backend,
    durability: KV_STORAGE_STATUS.durability,
    warning: KV_STORAGE_STATUS.warning,
  };
}

/** Per-turn output budget (tokens). New env KONO_TURN_OUTPUT_BUDGET_TOKENS,
 *  default 8192, clamped to 1..32768 (the max_tokens ceiling). */
export function turnOutputBudget(): number {
  const raw = Deno.env.get("KONO_TURN_OUTPUT_BUDGET_TOKENS");
  const n = raw?.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return 8192;
  return Math.max(1, Math.min(32_768, Math.round(n)));
}

/** Clamp a requested max_tokens to the per-turn budget. A caller asking
 *  for less keeps the smaller value; a turn never exceeds the budget. */
export function effectiveTurnBudget(requestedMaxTokens: number | undefined): number {
  const budget = turnOutputBudget();
  if (requestedMaxTokens === undefined) return budget;
  return Math.max(1, Math.min(budget, Math.round(requestedMaxTokens)));
}

export function isLengthFinish(finish: string | null | undefined): boolean {
  return finish === "length";
}

/** True when a turn ended on the output budget: it checkpoints and
 *  continues as a NEW turn (new upstream call) under the same run id —
 *  it never extends the same response. */
export function shouldContinueAsNewTurn(finish: string | null | undefined, lengthTurns: number): boolean {
  return isLengthFinish(finish) && lengthTurns < MAX_LENGTH_TURNS;
}

/** Streaming throttle: at most one checkpoint write per 5s. */
export function checkpointDue(lastSavedAtMs: number | undefined, nowMs = Date.now()): boolean {
  if (lastSavedAtMs === undefined) return true;
  return nowMs - lastSavedAtMs >= RUN_CHECKPOINT_MIN_INTERVAL_MS;
}

/** Deterministic call id when upstream omits one. Stable within a run,
 *  so resume can match a call to its recorded result. */
export function synthesizeCallId(toolRound: number, index: number): string {
  return `call_${Math.max(0, Math.floor(toolRound))}_${Math.max(0, Math.floor(index))}`;
}

/** Split a tool-call batch to the per-round cap. The remainder is NOT
 *  dropped: callers record it as pendingToolCalls so the model can
 *  re-decide it on the next round instead of silently losing the call. */
export function capToolBatch<T>(calls: T[]): { batch: T[]; deferred: T[] } {
  return {
    batch: calls.slice(0, MAX_TOOL_CALLS_PER_ROUND),
    deferred: calls.slice(MAX_TOOL_CALLS_PER_ROUND),
  };
}

/** SSE frame for checkpoint/resume events. Shape matches the chat chunk
 *  envelope (id/object/created/model/kono/choices) so clients can
 *  re-attach on the seq + byte offset without parsing a new format. */
export function checkpointSseFrame(opts: {
  type: "checkpoint" | "resume";
  runId: string;
  seq: number;
  completionId: string;
  created: number;
  model: string;
  streamedTextByteOffset?: number;
  status?: RunStatus;
  pendingToolCalls?: PendingToolCall[];
  ambiguous?: boolean;
}): string {
  const payload = {
    id: opts.completionId,
    object: "chat.completion.chunk",
    created: opts.created,
    model: opts.model,
    provider: "kono-router",
    kono: {
      type: opts.type,
      runId: opts.runId,
      run_id: opts.runId,
      seq: opts.seq,
      ...(opts.streamedTextByteOffset !== undefined ? { streamed_text_byte_offset: opts.streamedTextByteOffset } : {}),
      ...(opts.status ? { status: opts.status } : {}),
      ...(opts.pendingToolCalls !== undefined ? { pending_tool_calls: opts.pendingToolCalls } : {}),
      ...(opts.ambiguous !== undefined ? { ambiguous: opts.ambiguous } : {}),
    },
    choices: [],
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function isManifest(value: unknown): value is Manifest {
  return !!value && typeof value === "object" &&
    (value as Manifest).chunkedRun === true &&
    (value as Manifest).version === 1;
}

async function removeChunks(runId: string, manifest: Manifest): Promise<void> {
  await Promise.all(Array.from({ length: manifest.chunks }, (_, i) => kv.delete(chunkKey(runId, manifest.generation, i))));
}

function toManifest(cp: RunCheckpoint, generation: string, chunks: number): Manifest {
  return {
    chunkedRun: true,
    version: 1,
    runId: cp.runId,
    owner: cp.owner,
    claim: cp.claim,
    status: cp.status,
    createdAt: cp.createdAt,
    updatedAt: cp.updatedAt,
    generation,
    chunks,
    seq: cp.seq,
    lastEventSeq: cp.lastEventSeq,
    ...(cp.model ? { model: cp.model } : {}),
    toolRound: cp.toolRound,
    messageCount: cp.messages.length,
    streamedTextBytes: cp.streamedTextByteOffset,
    pendingToolCalls: cp.pendingToolCalls,
    triedCount: cp.tried.length,
    seenCallCount: cp.seenCalls.length,
    stallRounds: cp.stallRounds,
    gateRounds: cp.gateRounds,
    lengthTurns: cp.lengthTurns,
    persistent: cp.persistent,
    ...(cp.ambiguous !== undefined ? { ambiguous: cp.ambiguous } : {}),
    ...(cp.ambiguousReason ? { ambiguousReason: cp.ambiguousReason } : {}),
    ...(cp.finishReason ? { finishReason: cp.finishReason } : {}),
  };
}

export function manifestToSummary(m: Manifest): CheckpointSummary {
  return {
    runId: m.runId,
    status: m.status,
    owner: m.owner,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    seq: m.seq,
    lastEventSeq: m.lastEventSeq,
    ...(m.model ? { model: m.model } : {}),
    toolRound: m.toolRound,
    messageCount: m.messageCount,
    streamedTextBytes: m.streamedTextBytes,
    pendingToolCalls: m.pendingToolCalls,
    triedCount: m.triedCount,
    seenCallCount: m.seenCallCount,
    stallRounds: m.stallRounds,
    gateRounds: m.gateRounds,
    lengthTurns: m.lengthTurns,
    persistent: m.persistent,
    ...(m.ambiguous !== undefined ? { ambiguous: m.ambiguous } : {}),
    ...(m.ambiguousReason ? { ambiguousReason: m.ambiguousReason } : {}),
    ...(m.finishReason ? { finishReason: m.finishReason } : {}),
  };
}

function toSummary(cp: RunCheckpoint): CheckpointSummary {
  return manifestToSummary(toManifest(cp, "", 0));
}

/**
 * Persist a run checkpoint. Never throws; failures surface in the result.
 *
 * Claim fencing (durable_workflow pattern): when a manifest exists with a
 * different live claim and status "running", the save is refused with
 * ambiguous:true and nothing is overwritten. Pass the same claim on every
 * save from one holder; a new holder must reconcile first.
 */
export async function saveRunCheckpoint(input: CheckpointSaveInput): Promise<CheckpointSaveResult> {
  const runId = String(input.runId ?? "").trim();
  if (!runId) return { ok: false, runId: "", seq: 0, persistent: KV_STORAGE_STATUS.persistent, status: "failed", claim: null, reason: "missing runId" };
  if (runId.length > 128) return { ok: false, runId, seq: 0, persistent: KV_STORAGE_STATUS.persistent, status: "failed", claim: null, reason: "runId too long" };
  const now = Date.now();
  try {
    const previous = await kv.get(runKey(runId));
    const prevManifest = isManifest(previous.value) ? previous.value : null;
    const prevPayload = prevManifest ? await loadPayload(runId, prevManifest).catch(() => null) : null;
    const claim = input.claim ?? prevManifest?.claim ?? crypto.randomUUID();
    // Fencing: a different live holder owns this running run. A claim is
    // live only while its holder plausibly still runs (updated <60s ago);
    // a stale running claim is an interrupted holder, takeable on resume.
    // (liveClaim holds the manifest so the refusal below is null-safe.)
    const liveClaim = prevManifest && prevManifest.claim && prevManifest.claim !== claim &&
        prevManifest.status === "running" && Date.now() - prevManifest.updatedAt < 60_000
      ? prevManifest
      : null;
    // forceReconcile is operator reconciliation only: the explicit, noted
    // override of a live claim. Every other save is refused here.
    if (liveClaim && !input.forceReconcile) {
      return {
        ok: false, runId, seq: liveClaim.seq, persistent: KV_STORAGE_STATUS.persistent,
        status: liveClaim.status, claim: liveClaim.claim,
        ambiguous: true, reason: "run claimed by another live holder; reconcile before overwriting",
      };
    }
    const streamedText = input.streamedText ?? prevPayload?.streamedText ?? "";
    const budgetRemainingMs = input.budgetRemainingMs ?? prevPayload?.budgetRemainingMs;
    // Model: explicit `model` wins, then the ChatRequestState spread's
    // `reqModel` (Packet A stall call site), then the previous save.
    const model = input.model ?? input.reqModel ?? prevPayload?.model;
    // Append-only run state: tried/seen are sets that only grow within a
    // run, so a save unions with the previous record instead of replacing
    // it — a resumed turn starts with empty local sets and counters at
    // zero, and its saves must ADD to the record, never rewind it (a wipe
    // would forget which tools already executed and let a later resume
    // re-execute them). Counters are likewise monotonic: max(prev, new).
    const tried = input.tried
      ? [...new Set([...(prevPayload?.tried ?? []), ...input.tried])]
      : (prevPayload?.tried ?? []);
    const seenCalls = input.seenCalls
      ? [...new Set([...(prevPayload?.seenCalls ?? []), ...input.seenCalls])]
      : (prevPayload?.seenCalls ?? []);
    const messages = input.messages ?? prevPayload?.messages ?? [];
    // Pending calls merge by id: previous pending entries survive unless
    // their result is now recorded (a tool message with their id, or the
    // id entered the seen set). Incoming entries win on conflict (fresh
    // state from the holder). A pending call the model re-decided under a
    // fresh id lingers as pending — safe: it is re-surfaced for
    // re-decision, never re-executed, never silently dropped.
    const resolvedIds = new Set(seenCalls);
    for (const m of messages) {
      const rec = m as Record<string, unknown> | null;
      if (rec && rec.role === "tool" && typeof rec.tool_call_id === "string") resolvedIds.add(rec.tool_call_id);
    }
    const pendingById = new Map<string, PendingToolCall>();
    for (const p of prevPayload?.pendingToolCalls ?? []) {
      if (!resolvedIds.has(p.id)) pendingById.set(p.id, p);
    }
    for (const p of input.pendingToolCalls ?? []) pendingById.set(p.id, p);
    const pendingToolCalls = [...pendingById.values()];
    const maxCounter = (next: number | undefined, prev: number | undefined) =>
      Math.max(next ?? 0, prev ?? 0);
    const cp: RunCheckpoint = {
      version: 1,
      runId,
      owner: input.owner,
      claim,
      status: input.status ?? prevPayload?.status ?? "running",
      createdAt: input.createdAt ?? prevPayload?.createdAt ?? now,
      updatedAt: now,
      seq: (prevManifest?.seq ?? prevPayload?.seq ?? 0) + 1,
      ...(model ? { model } : {}),
      messages,
      toolRound: maxCounter(input.toolRound, prevPayload?.toolRound),
      streamedText,
      streamedTextByteOffset: utf8ByteLength(streamedText),
      tried,
      seenCalls,
      pendingToolCalls,
      stallRounds: maxCounter(input.stallRounds, prevPayload?.stallRounds),
      gateRounds: maxCounter(input.gateRounds, prevPayload?.gateRounds),
      lengthTurns: maxCounter(input.lengthTurns, prevPayload?.lengthTurns),
      ...(budgetRemainingMs !== undefined ? { budgetRemainingMs } : {}),
      lastEventSeq: input.lastEventSeq ?? prevPayload?.lastEventSeq ?? (prevManifest?.seq ?? 0) + 1,
      persistent: KV_STORAGE_STATUS.persistent,
      ...(input.ambiguous ?? prevPayload?.ambiguous !== undefined ? { ambiguous: input.ambiguous ?? prevPayload?.ambiguous } : {}),
      ...(input.ambiguousReason ?? prevPayload?.ambiguousReason ? { ambiguousReason: input.ambiguousReason ?? prevPayload?.ambiguousReason } : {}),
      ...(input.finishReason ?? prevPayload?.finishReason ? { finishReason: input.finishReason ?? prevPayload?.finishReason } : {}),
    };
    const bytes = new TextEncoder().encode(JSON.stringify(cp));
    if (bytes.length > 60_000 * 1024) {
      return { ok: false, runId, seq: cp.seq, persistent: cp.persistent, status: cp.status, claim, reason: "checkpoint exceeds storage budget" };
    }
    const generation = crypto.randomUUID();
    const chunkCount = Math.max(1, Math.ceil(bytes.length / RUN_CHECKPOINT_CHUNK_BYTES));
    const manifest = toManifest(cp, generation, chunkCount);
    try {
      for (let i = 0; i < chunkCount; i++) {
        const part = bytes.subarray(i * RUN_CHECKPOINT_CHUNK_BYTES, (i + 1) * RUN_CHECKPOINT_CHUNK_BYTES);
        let binary = "";
        for (let j = 0; j < part.length; j += 0x8000) binary += String.fromCharCode(...part.subarray(j, j + 0x8000));
        await kv.set(chunkKey(runId, generation, i), btoa(binary), { expireIn: RUN_CHECKPOINT_TTL_MS });
      }
      for (let attempt = 0; attempt < 10; attempt++) {
        const current = await kv.get(runKey(runId));
        // Re-check fencing against the live manifest, not the stale read:
        // another holder may have claimed between our read and this swap.
        // (Operator reconcile bypasses the fence — see forceReconcile.)
        const live = isManifest(current.value) ? current.value : null;
        if (!input.forceReconcile && live && live.claim && live.claim !== claim && live.status === "running" && Date.now() - live.updatedAt < 60_000) {
          await removeChunks(runId, manifest);
          return {
            ok: false, runId, seq: live.seq, persistent: KV_STORAGE_STATUS.persistent,
            status: live.status, claim: live.claim,
            ambiguous: true, reason: "run claimed by another live holder; reconcile before overwriting",
          };
        }
        const result = await kv.atomic().check(current).set(runKey(runId), manifest, { expireIn: RUN_CHECKPOINT_TTL_MS }).commit();
        if (result.ok) {
          if (prevManifest) await removeChunks(runId, prevManifest).catch(() => {});
          return { ok: true, runId, seq: cp.seq, persistent: cp.persistent, status: cp.status, claim };
        }
      }
      await removeChunks(runId, manifest);
      return { ok: false, runId, seq: cp.seq, persistent: cp.persistent, status: cp.status, claim, reason: "checkpoint CAS conflict; retry" };
    } catch (e) {
      const current = (await kv.get(runKey(runId)).catch(() => null))?.value;
      if (!isManifest(current) || current.generation !== generation) await removeChunks(runId, manifest).catch(() => {});
      throw e;
    }
  } catch (e) {
    console.error("[checkpoint] save failed:", e instanceof Error ? e.message : String(e));
    return {
      ok: false, runId, seq: 0, persistent: KV_STORAGE_STATUS.persistent,
      status: input.status ?? "failed", claim: input.claim ?? null,
      reason: e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200),
    };
  }
}

async function loadPayload(runId: string, manifest: Manifest): Promise<RunCheckpoint> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const value = (await kv.get(runKey(runId))).value;
    const m = isManifest(value) ? value : manifest;
    const parts: Deno.KvEntryMaybe<unknown>[] = [];
    for (let i = 0; i < m.chunks; i += 10) {
      parts.push(...await kv.getMany(Array.from({ length: Math.min(10, m.chunks - i) }, (_, j) => chunkKey(runId, m.generation, i + j))));
    }
    if (parts.every((part) => typeof part.value === "string")) {
      const bytes = parts.map((part) => Uint8Array.from(atob(part.value as string), (ch) => ch.charCodeAt(0)));
      const all = new Uint8Array(bytes.reduce((n, part) => n + part.length, 0));
      let offset = 0;
      for (const part of bytes) { all.set(part, offset); offset += part.length; }
      const parsed = JSON.parse(new TextDecoder().decode(all)) as RunCheckpoint;
      if (parsed && parsed.version === 1 && parsed.runId === runId) return parsed;
      throw new Error("Checkpoint payload invalid");
    }
  }
  throw new Error("Checkpoint storage is incomplete");
}

/** Load the full checkpoint payload, or null when no run exists. */
export async function loadRunCheckpoint(runId: string): Promise<RunCheckpoint | null> {
  const value = (await kv.get(runKey(runId))).value;
  if (!isManifest(value)) return null;
  return await loadPayload(runId, value);
}

/** Manifest-only summary (no payload read) for GET /v1/chat/runs/:id. */
export async function loadRunSummary(runId: string): Promise<CheckpointSummary | null> {
  const value = (await kv.get(runKey(runId))).value;
  if (!isManifest(value)) return null;
  return manifestToSummary(value);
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
  const result = await saveRunCheckpoint({
    runId: args.runId, owner: args.owner, claim: args.claim, model: args.model,
    status: args.status, messages: args.messages, toolRound: args.toolRound,
    streamedText: args.streamedText, tried: args.tried, seenCalls: args.seenCalls,
    pendingToolCalls: args.pendingToolCalls, stallRounds: args.stallRounds,
    gateRounds: args.gateRounds, lengthTurns: args.lengthTurns,
    budgetRemainingMs: args.budgetRemainingMs, lastEventSeq: args.lastEventSeq,
    finishReason: args.finishReason,
  });
  return { result, savedAtMs: result.ok ? now : args.lastSavedAtMs };
}

export function checkpointSummary(cp: RunCheckpoint): CheckpointSummary {
  return toSummary(cp);
}
