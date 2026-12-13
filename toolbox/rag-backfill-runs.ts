// Backfill sources: chat + tool, from stored run checkpoints (Packet 3).
// Split from toolbox/rag-backfill.ts to stay under the 24 KB cohesive
// ceiling. Runs are gated by ownerHash (another owner's run is counted,
// never indexed); tool calls are reconstructed from assistant tool_calls
// paired with the following role:"tool" result — a call without a result
// is an incomplete unit and is skipped.
import { kv } from "../state.ts";
import {
  isManifest,
  loadRunCheckpoint,
  RUN_CHECKPOINT_KEY,
  type Manifest,
} from "../routes/chat/checkpoint-store.ts";
import type { RunCheckpoint } from "../routes/chat/checkpoint.ts";
import { flattenMessageContent } from "../routes/chat/checkpoint-resume.ts";
import { buildChatChunks, buildToolChunk } from "./rag-ingest.ts";
import type { RagChunk } from "./rag-schema.ts";
import {
  DEFAULT_MAX_RUNS,
  EMPTY_STATS,
  type BackfillOptions,
  type BackfillRun,
  type BackfillSourceStats,
  type Runner,
} from "./rag-backfill-types.ts";

async function* defaultListRuns(): AsyncIterable<BackfillRun> {
  for await (const e of kv.list<Manifest>({ prefix: [RUN_CHECKPOINT_KEY] })) {
    if (e.key.length !== 2) continue; // chunk rows live below the manifest
    if (!isManifest(e.value)) continue;
    const runId = String(e.key[1]);
    const owner = e.value.owner;
    yield { runId, owner, load: () => loadRunCheckpoint(runId) };
  }
}

// --- chat + tool sources (from stored run checkpoints) ------------------------

export async function collectRuns(opts: BackfillOptions): Promise<BackfillRun[]> {
  const runs: BackfillRun[] = [];
  const maxRuns = opts.maxRuns ?? DEFAULT_MAX_RUNS;
  if (opts.listRuns) {
    const listed = await opts.listRuns();
    if (Symbol.asyncIterator in Object(listed)) {
      for await (const r of listed as AsyncIterable<BackfillRun>) {
        runs.push(r);
        if (runs.length >= maxRuns) break;
      }
    } else {
      runs.push(...(listed as BackfillRun[]).slice(0, maxRuns));
    }
    return runs;
  }
  for await (const r of defaultListRuns()) {
    runs.push(r);
    if (runs.length >= maxRuns) break;
  }
  return runs;
}

/** Reconstruct tool calls from checkpoint messages: assistant tool_calls
 *  paired with the following role:"tool" result. A call without a result
 *  is an incomplete unit (D3) and is skipped, never indexed half-built. */
export function reconstructToolCalls(
  messages: unknown[],
): Array<{ call: { id?: string; name: string; arguments?: unknown; round?: number }; result: { ok: boolean; text: string; ms: number } }> {
  const pending = new Map<string, { name: string; arguments?: unknown }>();
  const out: Array<{ call: { id?: string; name: string; arguments?: unknown }; result: { ok: boolean; text: string; ms: number } }> = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const t = tc as Record<string, unknown>;
        const fn = t.function as Record<string, unknown> | undefined;
        const name = typeof fn?.name === "string" ? fn.name : undefined;
        if (!name || typeof t.id !== "string") continue;
        let args: unknown;
        if (typeof fn?.arguments === "string") {
          try {
            args = JSON.parse(fn.arguments);
          } catch {
            args = fn.arguments;
          }
        }
        pending.set(t.id, { name, arguments: args });
      }
    } else if (m.role === "tool") {
      const id = typeof m.tool_call_id === "string" ? m.tool_call_id : undefined;
      if (!id || !pending.has(id)) continue;
      const call = pending.get(id)!;
      pending.delete(id);
      const flat = flattenMessageContent(m);
      const text = (flat?.content ?? "").slice(0, 64 * 1024);
      let ok = true;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && "error" in parsed) ok = false;
      } catch {
        // Non-JSON result text: a plain result is a success.
      }
      out.push({ call: { id, name: call.name, arguments: call.arguments }, result: { ok, text, ms: 0 } });
    }
  }
  return out;
}

export async function runChatSource(
  runner: Runner,
  runs: BackfillRun[],
): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const namespace = runner.record.namespace;
  const ownerHash = runner.record.ownerHash;
  for (const run of runs) {
    if (runner.remaining() <= 0) break;
    if (ownerHash && run.owner !== ownerHash) {
      stats.scanned++;
      continue; // another owner's run: counted, never indexed (D1)
    }
    stats.scanned++;
    let cp: RunCheckpoint | null;
    try {
      cp = await run.load();
    } catch (e) {
      stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      continue;
    }
    if (!cp || !Array.isArray(cp.messages)) continue;
    let drafts: RagChunk[];
    try {
      drafts = await buildChatChunks({
        namespace,
        runId: run.runId,
        ownerHash: run.owner,
        messages: cp.messages.map((m) => {
          const f = flattenMessageContent(m);
          return f ?? { role: "user", content: "" };
        }).filter((m) => m.content.trim()),
      });
    } catch (e) {
      stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      continue;
    }
    const res = await runner.emit(drafts);
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    if (res.failed > 0) stats.errors.push(`run ${run.runId}: ${res.failed} chunks failed to index`);
  }
  return stats;
}

export async function runToolSource(
  runner: Runner,
  runs: BackfillRun[],
): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const namespace = runner.record.namespace;
  const ownerHash = runner.record.ownerHash;
  for (const run of runs) {
    if (runner.remaining() <= 0) break;
    if (ownerHash && run.owner !== ownerHash) {
      stats.scanned++;
      continue;
    }
    stats.scanned++;
    let cp: RunCheckpoint | null;
    try {
      cp = await run.load();
    } catch (e) {
      stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      continue;
    }
    if (!cp || !Array.isArray(cp.messages)) continue;
    const calls = reconstructToolCalls(cp.messages);
    const drafts: RagChunk[] = [];
    for (const { call, result } of calls) {
      try {
        const chunk = await buildToolChunk({
          namespace,
          runId: run.runId,
          ownerHash: run.owner,
          call,
          result,
        });
        if (chunk) drafts.push(chunk);
      } catch (e) {
        stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
    const res = await runner.emit(drafts);
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    if (res.failed > 0) stats.errors.push(`run ${run.runId}: ${res.failed} chunks failed to index`);
  }
  return stats;
}

