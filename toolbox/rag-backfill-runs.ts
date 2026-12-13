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
  isBackfillDeadlineError,
  nextWithBackfillDeadline,
} from "./rag-backfill-deadline.ts";
import {
  EMPTY_STATS,
  type BackfillRun,
  type BackfillSourceStats,
  type Runner,
} from "./rag-backfill-types.ts";

/** Stream checkpoint manifests one at a time, jumping over each run's
 *  chunk subtree with a range start. The old prefix list downloaded
 *  every chunk payload under the prefix before yielding anything —
 *  on Turso that single query is what hung the live backfill. Each
 *  list call here returns at most one manifest value. */
async function* defaultListRuns(runner: Runner): AsyncIterable<BackfillRun> {
  let start: string[] = [RUN_CHECKPOINT_KEY];
  for (;;) {
    const entry = await runner.bounded(
      "list checkpoint runs",
      async () => {
        for await (
          const e of kv.list<Manifest>(
            { prefix: [RUN_CHECKPOINT_KEY], start },
            { limit: 1 },
          )
        ) {
          return e;
        }
        return null;
      },
      runner.readTimeoutMs,
    );
    if (!entry || entry.key[0] !== RUN_CHECKPOINT_KEY) return;
    const runId = String(entry.key[1] ?? "");
    if (!runId) return;
    // Next scan starts after this run's whole subtree (manifest +
    // chunk rows), wherever this entry sat inside it.
    start = [RUN_CHECKPOINT_KEY, runId, "\uffff"];
    if (entry.key.length !== 2 || !isManifest(entry.value)) continue;
    const owner = entry.value.owner;
    yield { runId, owner, load: () => loadRunCheckpoint(runId) };
  }
}

// --- chat + tool sources (from stored run checkpoints) ------------------------

/** Paginated run stream: descriptors are produced (and, by the source
 *  loops, processed and emitted) incrementally, capped at maxRuns,
 *  with every listing step deadline-bounded. Nothing collects the
 *  whole run set before the first chunk can land. */
export async function* streamRuns(
  runner: Runner,
): AsyncIterable<BackfillRun> {
  let produced = 0;
  const take = (): boolean => produced < runner.maxRuns;
  if (runner.opts.listRuns) {
    const listed = await runner.bounded(
      "list checkpoint runs",
      () => Promise.resolve(runner.opts.listRuns!()),
      runner.readTimeoutMs,
    );
    if (Symbol.asyncIterator in Object(listed)) {
      const iterator = (listed as AsyncIterable<BackfillRun>)[
        Symbol.asyncIterator
      ]();
      while (take()) {
        const next = await nextWithBackfillDeadline(
          iterator,
          runner.ctx.signal,
          "list checkpoint runs",
          runner.readTimeoutMs,
        );
        if (next.done) return;
        produced++;
        yield next.value;
      }
      return;
    }
    for (const run of listed as BackfillRun[]) {
      if (!take()) return;
      runner.checkDeadline("list checkpoint runs");
      produced++;
      yield run;
    }
    return;
  }
  const iterator = defaultListRuns(runner)[Symbol.asyncIterator]();
  while (take()) {
    const next = await nextWithBackfillDeadline(
      iterator,
      runner.ctx.signal,
      "list checkpoint runs",
      runner.readTimeoutMs,
    );
    if (next.done) return;
    produced++;
    yield next.value;
  }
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
  runs: AsyncIterable<BackfillRun>,
): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const namespace = runner.record.namespace;
  const ownerHash = runner.record.ownerHash;
  const iterator = runs[Symbol.asyncIterator]();
  while (runner.remaining() > 0 && stats.scanned < runner.maxRuns) {
    const next = await nextWithBackfillDeadline(
      iterator,
      runner.ctx.signal,
      "list checkpoint runs",
      runner.readTimeoutMs,
    );
    if (next.done) break;
    const run = next.value;
    stats.scanned++;
    if (ownerHash && run.owner !== ownerHash) {
      await runner.progress("chat", stats);
      continue; // another owner's run: counted, never indexed (D1)
    }
    let cp: RunCheckpoint | null;
    try {
      cp = await runner.bounded(
        `load checkpoint run ${run.runId}`,
        () => run.load(),
        runner.readTimeoutMs,
      );
    } catch (e) {
      if (isBackfillDeadlineError(e)) throw e;
      stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      await runner.progress("chat", stats);
      continue;
    }
    if (!cp || !Array.isArray(cp.messages)) {
      await runner.progress("chat", stats);
      continue;
    }
    let drafts: RagChunk[];
    try {
      drafts = await runner.bounded("build chat chunks", () => buildChatChunks({
        namespace,
        runId: run.runId,
        ownerHash: run.owner,
        messages: cp.messages.map((m) => {
          const f = flattenMessageContent(m);
          return f ?? { role: "user", content: "" };
        }).filter((m) => m.content.trim()),
      }));
    } catch (e) {
      if (isBackfillDeadlineError(e)) throw e;
      stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      await runner.progress("chat", stats);
      continue;
    }
    const res = await runner.emit(drafts);
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    if (res.failed > 0) stats.errors.push(`run ${run.runId}: ${res.failed} chunks failed to index`);
    await runner.progress("chat", stats);
  }
  return stats;
}

export async function runToolSource(
  runner: Runner,
  runs: AsyncIterable<BackfillRun>,
): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const namespace = runner.record.namespace;
  const ownerHash = runner.record.ownerHash;
  const iterator = runs[Symbol.asyncIterator]();
  while (runner.remaining() > 0 && stats.scanned < runner.maxRuns) {
    const next = await nextWithBackfillDeadline(
      iterator,
      runner.ctx.signal,
      "list checkpoint runs",
      runner.readTimeoutMs,
    );
    if (next.done) break;
    const run = next.value;
    stats.scanned++;
    if (ownerHash && run.owner !== ownerHash) {
      await runner.progress("tool", stats);
      continue;
    }
    let cp: RunCheckpoint | null;
    try {
      cp = await runner.bounded(
        `load checkpoint run ${run.runId}`,
        () => run.load(),
        runner.readTimeoutMs,
      );
    } catch (e) {
      if (isBackfillDeadlineError(e)) throw e;
      stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      await runner.progress("tool", stats);
      continue;
    }
    if (!cp || !Array.isArray(cp.messages)) {
      await runner.progress("tool", stats);
      continue;
    }
    const calls = reconstructToolCalls(cp.messages);
    const drafts: RagChunk[] = [];
    for (const { call, result } of calls) {
      runner.checkDeadline("build tool chunks");
      try {
        const chunk = await runner.bounded("build tool chunks", () => buildToolChunk({
          namespace,
          runId: run.runId,
          ownerHash: run.owner,
          call,
          result,
        }));
        if (chunk) drafts.push(chunk);
      } catch (e) {
        if (isBackfillDeadlineError(e)) throw e;
        stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
    const res = await runner.emit(drafts);
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    if (res.failed > 0) stats.errors.push(`run ${run.runId}: ${res.failed} chunks failed to index`);
    await runner.progress("tool", stats);
  }
  return stats;
}

