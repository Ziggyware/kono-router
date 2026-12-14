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
  RUN_CHECKPOINT_CHUNK_BYTES,
  RUN_CHECKPOINT_KEY,
  type Manifest,
} from "../routes/chat/checkpoint-store.ts";
import type { RunCheckpoint } from "../routes/chat/checkpoint.ts";
import { flattenMessageContent } from "../routes/chat/checkpoint-resume.ts";
import { parseStructuredToolCall } from "../tool-plane/call-parser.ts";
import { buildChatChunks, buildToolChunk } from "./rag-ingest.ts";
import type { RagChunk } from "./rag-schema.ts";
import {
  isBackfillDeadlineError,
  isBackfillTimeoutError,
  nextWithBackfillDeadline,
} from "./rag-backfill-deadline.ts";
import {
  BACKFILL_RUN_LIST_PAGE_SIZE,
  EMPTY_STATS,
  type BackfillRun,
  type BackfillSource,
  type BackfillSourceStats,
  type Runner,
} from "./rag-backfill-types.ts";

/** Stream checkpoint manifests in batched pages, jumping over each
 *  page's chunk subtrees with a range start. The original prefix list
 *  downloaded every chunk payload under the prefix in one query; its
 *  replacement fetched ONE manifest per query, so ~1,297 run subtrees
 *  meant ~1,297 sequential round trips and no progress saved while
 *  listing (the Dec 13 live job sat at scanned 0 for minutes). Now
 *  each query returns up to BACKFILL_RUN_LIST_PAGE_SIZE rows:
 *  `keyLength: 2` makes the Turso backend filter to manifest rows
 *  server-side (chunk payloads never leave the store), and backends
 *  that ignore the option (Deno KV) still stay correct — chunk rows
 *  in a page are filtered here and the cursor jumps past the last
 *  run subtree the page touched, so nothing is skipped or repeated.
 *  Every page fetch is deadline-bounded and labelled with its page
 *  number, and listing progress is reported after each page, before
 *  that page's runs are processed. */
/** Outer iterator-step wrappers wait this long past the per-page
 *  read timeout before declaring the listing hung. */
const LIST_NEXT_GRACE_MS = 5_000;

async function* defaultListRuns(runner: Runner): AsyncIterable<BackfillRun> {
  // No start on the first page: Deno KV rejects a start key equal to
  // the prefix ("not in the keyspace defined by prefix"); the Turso
  // adapter's range math accepted it, which hid this locally.
  let start: string[] | undefined;
  let listed = 0;
  let page = 0;
  let prevLastRunId = "";
  const seen = new Set<string>();
  for (;;) {
    if (listed >= runner.maxRuns) return;
    page++;
    const pageLimit = BACKFILL_RUN_LIST_PAGE_SIZE;
    let entries: Array<{ key: readonly unknown[]; value: Manifest }>;
    try {
      entries = await runner.bounded(
        `list checkpoint runs page ${page}`,
        async () => {
          const out: Array<{ key: readonly unknown[]; value: Manifest }> = [];
          for await (
            const e of kv.list<Manifest>(
              start
                ? { prefix: [RUN_CHECKPOINT_KEY], start }
                : { prefix: [RUN_CHECKPOINT_KEY] },
              {
                limit: pageLimit,
                batchSize: pageLimit,
                keyLength: 2,
              } as Deno.KvListOptions & { keyLength: number },
            )
          ) {
            out.push(e);
          }
          return out;
        },
        runner.readTimeoutMs,
      );
    } catch (e) {
      if (isBackfillDeadlineError(e)) throw e;
      throw new Error(
        `list checkpoint runs page ${page} failed: ${
          String((e as Error)?.message ?? e).slice(0, 200)
        }`,
      );
    }
    if (entries.length === 0) return;
    const runs: BackfillRun[] = [];
    let lastRunId = "";
    for (const entry of entries) {
      if (entry.key[0] !== RUN_CHECKPOINT_KEY) continue;
      const runId = String(entry.key[1] ?? "");
      if (!runId) continue;
      // Entries arrive in key order, so the last run id seen is the
      // furthest subtree this page touched (manifest or chunks).
      lastRunId = runId;
      if (entry.key.length !== 2 || !isManifest(entry.value)) continue;
      if (seen.has(runId)) continue;
      seen.add(runId);
      if (listed + runs.length >= runner.maxRuns) continue;
      const owner = entry.value.owner;
      runs.push({
        runId,
        owner,
        load: () => loadRunCheckpoint(runId),
        // Size known before load: oversize runs skip without ever
        // downloading/parsing the whole payload into memory.
        bytes: entry.value.chunks * RUN_CHECKPOINT_CHUNK_BYTES +
          (entry.value.streamedTextBytes ?? 0),
      });
    }
    if (!lastRunId) return;
    if (lastRunId === prevLastRunId && runs.length === 0) {
      // The cursor did not move (a backend ignoring `start`): surface
      // it in the job errors instead of grinding the same page until
      // the job deadline.
      throw new Error(
        `list checkpoint runs page ${page} made no progress: cursor stuck at run ${lastRunId}`,
      );
    }
    prevLastRunId = lastRunId;
    // Next page starts after this page's last run subtree (manifest +
    // chunk rows), wherever the page ended inside it.
    start = [RUN_CHECKPOINT_KEY, lastRunId, "\uffff"];
    listed += runs.length;
    if (runs.length > 0) await runner.onRunsListed?.(listed);
    for (const run of runs) yield run;
    // A short page is the end of the range on every backend (the
    // limit was not reached); a full page may have more behind it.
    if (entries.length < pageLimit) return;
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
        await runner.onRunsListed?.(produced);
        yield next.value;
      }
      return;
    }
    for (const run of listed as BackfillRun[]) {
      if (!take()) return;
      runner.checkDeadline("list checkpoint runs");
      produced++;
      await runner.onRunsListed?.(produced);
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
      // Grace over the inner per-page timeout so a slow page surfaces
      // with its page label, not this generic wrapper label.
      runner.readTimeoutMs + LIST_NEXT_GRACE_MS,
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
        // Canonical native-dialect parse, reconstruction policy: nested
        // function fields only, string id required, arguments JSON-decoded
        // when they arrive as text (indexing presentation, not repair).
        const call = parseStructuredToolCall(tc, {
          requirePlainObject: false,
          nameKeys: ["nested-function.name"],
          argumentKeys: ["nested-function.arguments"],
          defaultArguments: undefined,
        });
        if (!call || typeof call.id !== "string") continue;
        let args: unknown;
        if (typeof call.arguments === "string") {
          try {
            args = JSON.parse(call.arguments);
          } catch {
            args = call.arguments;
          }
        }
        pending.set(call.id, { name: call.name, arguments: args });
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


/** Wire listing progress into a source's stats: the first listing
 *  page saves progress immediately (forced), later pages ride the
 *  runner's progress throttle. Returns the unwire function. */
function wireListingProgress(
  runner: Runner,
  source: BackfillSource,
  stats: BackfillSourceStats,
): () => void {
  let forced = false;
  runner.onRunsListed = async (listed) => {
    stats.listed = listed;
    await runner.progress(source, stats, !forced);
    forced = true;
  };
  return () => {
    runner.onRunsListed = undefined;
    stats.listed = Math.max(stats.listed ?? 0, stats.scanned);
  };
}

/** Estimated in-memory bytes of a loaded checkpoint's messages,
 *  counting with early exit past `cap` (never stringify the whole
 *  run to measure it). Covers runs whose listing carried no size. */
export function checkpointMessageBytes(
  messages: unknown[],
  cap: number,
): number {
  let bytes = 0;
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    const content = m.content;
    if (typeof content === "string") bytes += content.length * 2;
    else if (Array.isArray(content)) {
      for (const part of content) {
        const text = (part as Record<string, unknown>)?.text;
        if (typeof text === "string") bytes += text.length * 2;
      }
    }
    if (Array.isArray(m.tool_calls)) {
      bytes += JSON.stringify(m.tool_calls).length * 2;
    }
    if (bytes > cap) return bytes;
  }
  return bytes;
}

/** Oversize gate shared by chat/tool: skip + record, never load or
 *  parse an unbounded run on a 512 MB host. Returns true if skipped. */
function skipOversize(
  runner: Runner,
  stats: BackfillSourceStats,
  run: BackfillRun,
  loadedBytes?: number,
): boolean {
  const bytes = loadedBytes ?? run.bytes;
  if (bytes === undefined || bytes <= runner.maxRunBytes) return false;
  stats.errors.push(
    `run ${run.runId}: skipped, ~${Math.round(bytes / 1024)} KiB over ` +
      `${Math.round(runner.maxRunBytes / 1024)} KiB per-run cap`,
  );
  return true;
}

async function runChatSourceInner(
  runner: Runner,
  runs: AsyncIterable<BackfillRun>,
  stats: BackfillSourceStats,
): Promise<BackfillSourceStats> {
  const namespace = runner.record.namespace;
  const ownerHash = runner.record.ownerHash;
  const iterator = runs[Symbol.asyncIterator]();
  let stopHeartbeat: (() => void) | undefined;
  let watchdogStreak = 0;
  try {
  while (runner.remaining() > 0 && stats.scanned < runner.maxRuns) {
    const next = await nextWithBackfillDeadline(
      iterator,
      runner.ctx.signal,
      "list checkpoint runs",
      runner.readTimeoutMs + LIST_NEXT_GRACE_MS,
    );
    if (next.done) break;
    const run = next.value;
    stats.scanned++;
    stopHeartbeat?.();
    stopHeartbeat = runner.heartbeat("chat", stats, run.runId);
    const guarded = await runner.guardItem(
      "chat",
      stats,
      `run ${run.runId}`,
      () => processChatRun(runner, stats, run, namespace, ownerHash),
    );
    if (guarded.skipped) {
      watchdogStreak++;
      if (watchdogStreak >= 3) {
        stats.note =
          "advanced after 3 consecutive watchdog skips (chat source)";
        break;
      }
      continue;
    }
    watchdogStreak = 0;
  }
  } finally {
    stopHeartbeat?.();
  }
  return stats;
}

async function processChatRun(
  runner: Runner,
  stats: BackfillSourceStats,
  run: BackfillRun,
  namespace: string,
  ownerHash: string | undefined,
): Promise<void> {
    // Save scanned BEFORE loading/embedding this run (forced for the
    // first run): a slow first checkpoint must not leave the job
    // record at scanned 0 while work is visibly under way.
    await runner.progress("chat", stats, stats.scanned === 1);
    if (ownerHash && run.owner !== ownerHash) {
      await runner.progress("chat", stats);
      return; // another owner's run: counted, never indexed (D1)
    }
    if (skipOversize(runner, stats, run)) {
      await runner.progress("chat", stats);
      return;
    }
    let cp: RunCheckpoint | null;
    try {
      cp = await runner.bounded(
        `load checkpoint run ${run.runId}`,
        () => run.load(),
        runner.readTimeoutMs,
      );
    } catch (e) {
      if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
      stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      await runner.progress("chat", stats);
      return;
    }
    if (!cp || !Array.isArray(cp.messages)) {
      await runner.progress("chat", stats);
      return;
    }
    if (
      skipOversize(
        runner,
        stats,
        run,
        checkpointMessageBytes(cp.messages, runner.maxRunBytes),
      )
    ) {
      await runner.progress("chat", stats);
      return;
    }
    let drafts: RagChunk[];
    try {
      drafts = await runner.bounded(`build chat chunks run ${run.runId}`, () => buildChatChunks({
        namespace,
        runId: run.runId,
        ownerHash: run.owner,
        messages: cp.messages.map((m) => {
          const f = flattenMessageContent(m);
          return f ?? { role: "user", content: "" };
        }).filter((m) => m.content.trim()),
      }), runner.runTimeoutMs);
    } catch (e) {
      if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
      stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      await runner.progress("chat", stats);
      return;
    }
    const res = await runner.emit(drafts);
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    if (res.failed > 0) stats.errors.push(`run ${run.runId}: ${res.failed} chunks failed to index`);
    await runner.progress("chat", stats);
}

async function runToolSourceInner(
  runner: Runner,
  runs: AsyncIterable<BackfillRun>,
  stats: BackfillSourceStats,
): Promise<BackfillSourceStats> {
  const namespace = runner.record.namespace;
  const ownerHash = runner.record.ownerHash;
  const iterator = runs[Symbol.asyncIterator]();
  let stopHeartbeat: (() => void) | undefined;
  let watchdogStreak = 0;
  try {
  while (runner.remaining() > 0 && stats.scanned < runner.maxRuns) {
    const next = await nextWithBackfillDeadline(
      iterator,
      runner.ctx.signal,
      "list checkpoint runs",
      runner.readTimeoutMs + LIST_NEXT_GRACE_MS,
    );
    if (next.done) break;
    const run = next.value;
    stats.scanned++;
    stopHeartbeat?.();
    stopHeartbeat = runner.heartbeat("tool", stats, run.runId);
    const guarded = await runner.guardItem(
      "tool",
      stats,
      `run ${run.runId}`,
      () => processToolRun(runner, stats, run, namespace, ownerHash),
    );
    if (guarded.skipped) {
      watchdogStreak++;
      if (watchdogStreak >= 3) {
        stats.note =
          "advanced after 3 consecutive watchdog skips (tool source)";
        break;
      }
      continue;
    }
    watchdogStreak = 0;
  }
  } finally {
    stopHeartbeat?.();
  }
  return stats;
}

async function processToolRun(
  runner: Runner,
  stats: BackfillSourceStats,
  run: BackfillRun,
  namespace: string,
  ownerHash: string | undefined,
): Promise<void> {
    await runner.progress("tool", stats, stats.scanned === 1);
    if (ownerHash && run.owner !== ownerHash) {
      await runner.progress("tool", stats);
      return;
    }
    if (skipOversize(runner, stats, run)) {
      await runner.progress("tool", stats);
      return;
    }
    let cp: RunCheckpoint | null;
    try {
      cp = await runner.bounded(
        `load checkpoint run ${run.runId}`,
        () => run.load(),
        runner.readTimeoutMs,
      );
    } catch (e) {
      if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
      stats.errors.push(`run ${run.runId}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      await runner.progress("tool", stats);
      return;
    }
    if (!cp || !Array.isArray(cp.messages)) {
      await runner.progress("tool", stats);
      return;
    }
    if (
      skipOversize(
        runner,
        stats,
        run,
        checkpointMessageBytes(cp.messages, runner.maxRunBytes),
      )
    ) {
      await runner.progress("tool", stats);
      return;
    }
    const calls = reconstructToolCalls(cp.messages);
    const drafts: RagChunk[] = [];
    for (const { call, result } of calls) {
      runner.checkDeadline("build tool chunks");
      try {
        const chunk = await runner.bounded(`build tool chunks run ${run.runId}`, () => buildToolChunk({
          namespace,
          runId: run.runId,
          ownerHash: run.owner,
          call,
          result,
        }), runner.runTimeoutMs);
        if (chunk) drafts.push(chunk);
      } catch (e) {
        if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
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

export async function runChatSource(
  runner: Runner,
  runs: AsyncIterable<BackfillRun>,
): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const unwire = wireListingProgress(runner, "chat", stats);
  try {
    return await runChatSourceInner(runner, runs, stats);
  } finally {
    unwire();
  }
}

export async function runToolSource(
  runner: Runner,
  runs: AsyncIterable<BackfillRun>,
): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const unwire = wireListingProgress(runner, "tool", stats);
  try {
    return await runToolSourceInner(runner, runs, stats);
  } finally {
    unwire();
  }
}
