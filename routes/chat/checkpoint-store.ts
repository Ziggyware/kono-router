// Checkpoint storage layer: KV keys, manifest, chunk IO and the atomic
// publish swap. Split from checkpoint.ts (save/claim logic) to keep both
// modules under the cohesive-size ceiling; checkpoint.ts re-exports the
// public load functions so existing imports are unchanged. This module
// imports types only from checkpoint.ts — no runtime cycle.
import { kv, kvDeleteMany, kvSetMany } from "../../state.ts";
import type { CheckpointSummary, PendingToolCall, RunCheckpoint, RunStatus } from "./checkpoint.ts";

export const RUN_CHECKPOINT_KEY = "kono_run_v1";
/** Same retention as agent_runs (routes/agent-run/route.ts). */
export const RUN_CHECKPOINT_TTL_MS = 7 * 86_400_000;
/** Chunk payloads well under the 64 KiB Deno KV value cap. */
export const RUN_CHECKPOINT_CHUNK_BYTES = 30_000;
export const RUN_CHECKPOINT_MAX_VALUE_BYTES = 60_000;

export type Manifest = {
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

export const runKey = (runId: string): Deno.KvKey => [RUN_CHECKPOINT_KEY, runId];
export const chunkKey = (runId: string, generation: string, i: number): Deno.KvKey =>
  [RUN_CHECKPOINT_KEY, runId, "chunks", generation, i];

export function isManifest(value: unknown): value is Manifest {
  return !!value && typeof value === "object" &&
    (value as Manifest).chunkedRun === true &&
    (value as Manifest).version === 1;
}

export async function removeChunks(runId: string, manifest: Manifest): Promise<void> {
  await kvDeleteMany(Array.from({ length: manifest.chunks }, (_, i) => chunkKey(runId, manifest.generation, i)));
}

export function toManifest(cp: RunCheckpoint, generation: string, chunks: number): Manifest {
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

export type PublishResult = { ok: true } | { ok: false; reason: string; live?: Manifest };

/** Write payload chunks, then swap the manifest in atomically with
 *  live-claim fencing re-checked against the current manifest. Older
 *  generations are removed after a successful swap (and on failure,
 *  unless another holder already replaced ours). */
export async function publishManifest(args: {
  runId: string;
  manifest: Manifest;
  bytes: Uint8Array;
  claim: string;
  forceReconcile?: boolean;
  prevManifest: Manifest | null;
}): Promise<PublishResult> {
  const { runId, manifest, bytes, claim, forceReconcile, prevManifest } = args;
  try {
    await kvSetMany(Array.from({ length: manifest.chunks }, (_, i) => {
      const part = bytes.subarray(i * RUN_CHECKPOINT_CHUNK_BYTES, (i + 1) * RUN_CHECKPOINT_CHUNK_BYTES);
      let binary = "";
      for (let j = 0; j < part.length; j += 0x8000) binary += String.fromCharCode(...part.subarray(j, j + 0x8000));
      return { key: chunkKey(runId, manifest.generation, i), value: btoa(binary), expireIn: RUN_CHECKPOINT_TTL_MS };
    }));
    for (let attempt = 0; attempt < 10; attempt++) {
      const current = await kv.get(runKey(runId));
      // Re-check fencing against the live manifest, not the stale read:
      // another holder may have claimed between our read and this swap.
      // (Operator reconcile bypasses the fence — see forceReconcile.)
      const live = isManifest(current.value) ? current.value : null;
      if (!forceReconcile && live && live.claim && live.claim !== claim && live.status === "running" && Date.now() - live.updatedAt < 60_000) {
        await removeChunks(runId, manifest);
        return { ok: false, reason: "run claimed by another live holder; reconcile before overwriting", live };
      }
      const result = await kv.atomic().check(current).set(runKey(runId), manifest, { expireIn: RUN_CHECKPOINT_TTL_MS }).commit();
      if (result.ok) {
        if (prevManifest) await removeChunks(runId, prevManifest).catch(() => {});
        return { ok: true };
      }
    }
    await removeChunks(runId, manifest);
    return { ok: false, reason: "checkpoint CAS conflict; retry" };
  } catch (e) {
    const current = (await kv.get(runKey(runId)).catch(() => null))?.value;
    if (!isManifest(current) || current.generation !== manifest.generation) await removeChunks(runId, manifest).catch(() => {});
    throw e;
  }
}

export async function loadPayload(runId: string, manifest: Manifest): Promise<RunCheckpoint> {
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
