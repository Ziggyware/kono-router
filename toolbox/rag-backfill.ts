// Backfill + reindex job engine (Packet 3).
//
//   POST /v1/rag/backfill  -> async job { job_id, status }
//   GET  /v1/rag/jobs/:id  -> progress + per-source counts
//   POST /v1/rag/collections/:name/reindex -> re-embed under current model
//
// Design (RAG_CHANGE_MAP D1/D2/D5/D7):
// - A job runs sources IN ORDER, one source at a time, persisting its
//   record after every source — that persisted `checkpoint.next_source`
//   is the resume cursor. A resume re-runs only the remaining sources.
// - Backfill lands in the CALLER's namespace, never implicit shared.
//   Chat/tool backfill additionally gates runs by ownerHash: without a
//   matching owner the run is counted as skipped, never indexed.
// - Bounded per run: maxChunks (default 1000) counts NEW chunks; drafts
//   are sliced to the remaining budget before every flush, so a job can
//   never overshoot. maxFiles (default 200) bounds the VFS scan. When
//   the budget runs out the job finishes with bounded_stop: true.
// - Single write path: every source feeds drafts to ONE RagIngester via
//   ingestDrafts (Packet 1 batcher) — no second ingestion path.
// - Build-then-swap for changed files (Packet 2's known limitation was
//   delete-stale-BEFORE-building-fresh): fresh drafts are built AND
//   flushed first; stale chunk ids are deleted only after the flush
//   accounts for every fresh draft (indexed + dupes). A dead embedder
//   leaves the stale chunks in place as the fallback.
// - A failing source records its error and the job continues; it finishes
//   "done" with errors listed, never "failed" halfway (operator re-runs).
// - Eval has NO durable store: reports zero with a note, never silently.

import { kv } from "../state.ts";
import type { RagChunk } from "./rag-schema.ts";
import { unloadNeuralEmbed } from "./neural-embed.ts";
import {
  createRagIngester,
  type EmbedFn,
} from "./rag-ingest.ts";
import { createMemoryGuard } from "./rag-backfill-memory.ts";
import {
  runCatalogSource,
  runSkillsSource,
  runTraceSource,
} from "./rag-backfill-sources.ts";
import { embedTexts } from "./vector.ts";
import { store } from "./store.ts";
import {
  isBackfillDeadlineError,
  throwIfAborted,
  withBackfillDeadline,
} from "./rag-backfill-deadline.ts";
import {
  BACKFILL_JOB_INDEX_PREFIX,
  BACKFILL_SOURCES,
  DEFAULT_BACKFILL_PAGE_SIZE,
  DEFAULT_BACKFILL_PROGRESS_INTERVAL_MS,
  DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  DEFAULT_MAX_CHUNKS,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_RUNS,
  EMPTY_STATS,
  type BackfillJobRecord,
  type BackfillOptions,
  type BackfillPersistedOptions,
  type BackfillRun,
  type BackfillSource,
  type BackfillSourceStats,
  type Runner,
} from "./rag-backfill-types.ts";
import {
  runChatSource,
  runToolSource,
  streamRuns,
} from "./rag-backfill-runs.ts";
import {
  loadRepoIndex,
  runRepoCodeSource,
  runWorkspaceKind,
} from "./rag-backfill-workspace.ts";
import type { ToolContext } from "./types.ts";

// Re-exported so routes and tests import job types from one module.
export type {
  BackfillJobRecord,
  BackfillOptions,
  BackfillRun,
  BackfillSource,
  BackfillSourceStats,
} from "./rag-backfill-types.ts";
export { BACKFILL_SOURCES } from "./rag-backfill-types.ts";

const JOB_KEY = (jobId: string): string[] => ["rag", "jobs", jobId];
function jobStore(ctx: ToolContext) {
  return store(ctx.caps);
}

function normalizeCap(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

function persistedOptions(opts: BackfillOptions): BackfillPersistedOptions {
  const options: BackfillPersistedOptions = {};
  const maxChunks = normalizeCap(opts.maxChunks);
  const maxFiles = normalizeCap(opts.maxFiles);
  const maxRuns = normalizeCap(opts.maxRuns);
  if (maxChunks !== undefined) options.maxChunks = maxChunks;
  if (maxFiles !== undefined) options.maxFiles = maxFiles;
  if (maxRuns !== undefined) options.maxRuns = maxRuns;
  return options;
}

/** Effective caps: the persisted creation caps bind every later run;
 *  a runtime cap can only narrow them, never widen a resumed job. */
function effectiveCap(
  persisted: number | undefined,
  runtime: number | undefined,
  fallback: number,
): number {
  const caps = [normalizeCap(persisted), normalizeCap(runtime)]
    .filter((v): v is number => v !== undefined);
  return caps.length ? Math.min(...caps) : fallback;
}

export async function createBackfillJob(
  ctx: ToolContext,
  opts: BackfillOptions,
): Promise<BackfillJobRecord> {
  const sources = (opts.sources ?? BACKFILL_SOURCES).filter((s) =>
    (BACKFILL_SOURCES as string[]).includes(s)
  );
  if (sources.length === 0) throw new Error("at least one backfill source is required");
  const options = persistedOptions(opts);
  const record: BackfillJobRecord = {
    job_id: crypto.randomUUID(),
    status: "running",
    namespace: opts.namespace,
    sources,
    ...(opts.ownerHash ? { ownerHash: opts.ownerHash } : {}),
    ...(Object.keys(options).length ? { options } : {}),
    created_at: Date.now(),
    started_at: Date.now(),
    embed_model: "pending",
    files_scanned: 0,
    files_indexed: 0,
    chunks_added: 0,
    dupes_skipped: 0,
    errors: [],
    per_source: {},
    checkpoint: { next_source: 0 },
  };
  await withBackfillDeadline(
    ctx.signal,
    "create backfill job",
    () => jobStore(ctx).put(JOB_KEY(record.job_id), record),
    opts.readTimeoutMs ?? DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  );
  // Global index entry for the boot sweep (Packet G): without it an
  // orphaned "running" record is invisible after a redeploy. Best-effort:
  // the job still runs now if this write fails, it just won't auto-resume.
  if (ctx.caps?.kv) {
    await ctx.caps.kv.set(
      [BACKFILL_JOB_INDEX_PREFIX, record.job_id],
      { namespace: record.namespace, created_at: record.created_at },
    ).catch((e) => console.error(`rag backfill ${record.job_id} index write failed:`, e));
  }
  return record;
}

export async function getBackfillJob(
  ctx: ToolContext,
  jobId: string,
): Promise<BackfillJobRecord | null> {
  return await withBackfillDeadline(
    ctx.signal,
    "load backfill job",
    () => jobStore(ctx).get<BackfillJobRecord>(JOB_KEY(jobId)),
    DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  );
}

async function saveJob(
  ctx: ToolContext,
  record: BackfillJobRecord,
  timeoutMs = DEFAULT_BACKFILL_READ_TIMEOUT_MS,
): Promise<void> {
  await withBackfillDeadline(
    ctx.signal,
    "save backfill job progress",
    () => jobStore(ctx).put(JOB_KEY(record.job_id), record),
    timeoutMs,
  );
}

// --- job runner ---------------------------------------------------------------

function makeRunner(
  ctx: ToolContext,
  record: BackfillJobRecord,
  opts: BackfillOptions,
): Runner {
  // Wrap the embedder once so the job record can report the model that
  // actually embedded its chunks (the ingester does not surface it).
  const baseEmbed = opts.embed ?? embedTexts;
  let lastModel = "unknown";
  const recordingEmbed: EmbedFn = async (texts) => {
    const res = await baseEmbed(texts);
    lastModel = res.model;
    return res;
  };
  const maxChunks = effectiveCap(
    record.options?.maxChunks,
    opts.maxChunks,
    DEFAULT_MAX_CHUNKS,
  );
  const maxFiles = effectiveCap(
    record.options?.maxFiles,
    opts.maxFiles,
    DEFAULT_MAX_FILES,
  );
  const maxRuns = effectiveCap(
    record.options?.maxRuns,
    opts.maxRuns,
    DEFAULT_MAX_RUNS,
  );
  const pageSize = Math.max(
    1,
    Math.floor(opts.pageSize ?? DEFAULT_BACKFILL_PAGE_SIZE) ||
      DEFAULT_BACKFILL_PAGE_SIZE,
  );
  const readTimeoutMs = Math.max(
    1,
    Math.floor(opts.readTimeoutMs ?? DEFAULT_BACKFILL_READ_TIMEOUT_MS) ||
      DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  );
  const progressIntervalMs = Math.max(
    0,
    Math.floor(
      opts.progressIntervalMs ?? DEFAULT_BACKFILL_PROGRESS_INTERVAL_MS,
    ) || 0,
  );
  // The ingester gets the job's caps (notably the KV handle): without
  // them it writes to the in-isolate MEM map and search never sees the
  // backfilled chunks (Packet 3 fix, proven by the HTTP backfill test).
  // It also gets the job signal so a deadline stops embed/write work
  // between batches instead of only abandoning the await.
  const runTimeoutMs = Math.max(
    1,
    Math.floor(opts.runTimeoutMs ?? readTimeoutMs) || readTimeoutMs,
  );
  const memoryGuard = createMemoryGuard({
    ceilingBytes: opts.memoryCeilingBytes,
    sampler: opts.memorySampler,
  });
  const ingester = createRagIngester({
    embed: recordingEmbed,
    caps: ctx.caps,
    signal: ctx.signal,
    cacheExisting: true,
    // Every list/embed/write step inside flush gets the per-read
    // budget; small embed batches keep one slow batch from looking
    // like a frozen job and bound the work a timeout abandons.
    opTimeoutMs: readTimeoutMs,
    batchSize: 16,
  });
  let lastProgressSave = 0;
  const runner: Runner = {
    ctx,
    record,
    opts,
    ingester,
    maxChunks,
    maxFiles,
    maxRuns,
    pageSize,
    readTimeoutMs,
    runTimeoutMs,
    boundedStop: false,
    model: () => lastModel,
    remaining() {
      return Math.max(0, maxChunks - record.chunks_added);
    },
    checkDeadline(label) {
      throwIfAborted(ctx.signal, label);
    },
    bounded(label, operation, timeoutMs) {
      return withBackfillDeadline(ctx.signal, label, operation, timeoutMs);
    },
    async progress(source, stats, force = false, current?: string) {
      record.current_source = source;
      record.progress = {
        source,
        listed: Math.max(stats.listed ?? 0, stats.scanned),
        scanned: stats.scanned,
        indexed: stats.indexed,
        chunks: stats.chunks,
        dupes: stats.dupes,
        ...(current ? { current } : {}),
        memory_mb: Math.round(memoryGuard.state().reading.rssBytes / 1048576),
        memory_pressure: memoryGuard.state().pressure,
        updated_at: Date.now(),
      };
      if (lastModel !== "unknown") record.embed_model = lastModel;
      const now = Date.now();
      if (
        !force && progressIntervalMs > 0 &&
        now - lastProgressSave < progressIntervalMs
      ) return;
      lastProgressSave = now;
      await saveJob(ctx, record, readTimeoutMs);
    },
    heartbeat(source, stats, current) {
      // A slow unit of work must be visible live: force-save progress
      // (naming the unit) every 2s until stopped. Save failures are
      // swallowed here — the unit's own bounded steps surface errors.
      let saving = false;
      const timer = setInterval(() => {
        if (saving) return;
        saving = true;
        runner.progress(source, stats, true, current)
          .catch(() => {})
          .finally(() => {
            saving = false;
          });
      }, 2_000);
      return () => clearInterval(timer);
    },
    async emit(drafts) {
      runner.checkDeadline("index backfill chunks");
      const room = runner.remaining();
      if (room <= 0 || drafts.length === 0) {
        if (room <= 0 && drafts.length > 0) runner.boundedStop = true;
        return { indexed: 0, dupes: 0, failed: 0 };
      }
      const slice = drafts.slice(0, room);
      if (slice.length < drafts.length) runner.boundedStop = true;
      // Emit in small slices, each flush under a labelled timeout:
      // the old single unbounded flush (list/embed/write racing only
      // the job signal) is what froze the live job at scanned=1.
      const total = { indexed: 0, dupes: 0, failed: 0 };
      let i = 0;
      while (i < slice.length) {
        runner.checkDeadline("index backfill chunks");
        // Heap guard: shrink the slice under pressure, pause/yield
        // over the ceiling — the job slows, the host stays alive.
        const guard = await memoryGuard.relieve();
        const step = Math.min(guard.sliceSize, slice.length - i);
        ingester.ingestDrafts(slice.slice(i, i + step));
        try {
          const stats = await runner.bounded(
            "index backfill chunks",
            () => ingester.flush(),
            runTimeoutMs,
          );
          total.indexed += stats.indexed;
          total.dupes += stats.duplicatesSkipped;
          total.failed += stats.failed;
          record.chunks_added += stats.indexed;
          record.dupes_skipped += stats.duplicatesSkipped;
        } catch (e) {
          if (isBackfillDeadlineError(e) && e.timeoutMs === undefined) throw e;
          // Timed-out slice: count its chunks failed and move on; the
          // ingester's own sub-step timeouts drain the abandoned work.
          total.failed += step;
          if (!isBackfillDeadlineError(e)) {
            total.failed += 0; // non-deadline flush errors count the same
          }
        }
        i += step;
        if (runner.remaining() <= 0) {
          runner.boundedStop = true;
          break;
        }
      }
      return total;
    },
  };
  return runner;
}

function noteSource(
  record: BackfillJobRecord,
  source: BackfillSource,
  stats: BackfillSourceStats,
): void {
  record.per_source[source] = stats;
  record.errors.push(...stats.errors);
}

// --- run / resume ---------------------------------------------------------------

/** Run a job from its persisted checkpoint cursor to completion. Safe to
 *  call twice: sources already past the cursor are skipped, and
 *  re-indexing is content-addressed (dupes). A deadline/per-read timeout
 *  ends the job "failed" with bounded_stop, partial source stats, and
 *  the cursor still on the unfinished source so resume retries it.
 *  Never throws for a job-level failure: it is recorded on the record. */
export async function runBackfillJob(
  ctx: ToolContext,
  jobId: string,
  opts: BackfillOptions,
): Promise<BackfillJobRecord> {
  const record = await getBackfillJob(ctx, jobId);
  if (!record) throw new Error(`unknown backfill job ${jobId}`);
  if (record.status === "done") return record;
  const effectiveOpts: BackfillOptions = {
    ...opts,
    namespace: record.namespace,
    ...(record.ownerHash ? { ownerHash: record.ownerHash } : {}),
  };
  const runner = makeRunner(ctx, record, effectiveOpts);
  record.status = "running";
  record.started_at = Date.now();
  delete record.finished_at;
  delete record.bounded_stop;

  // Chat and tool share one descriptor stream. Descriptors (not
  // checkpoint payloads) are cached as they stream so the tool source
  // replays them instead of listing the store a second time.
  const runCache: BackfillRun[] = [];
  let runCacheComplete = false;
  async function* runStream(): AsyncIterable<BackfillRun> {
    if (runCacheComplete) {
      yield* runCache;
      return;
    }
    for await (const run of streamRuns(runner)) {
      runCache.push(run);
      yield run;
    }
    runCacheComplete = true;
  }

  let deadlineFailed = false;
  try {
    for (let i = record.checkpoint.next_source; i < record.sources.length; i++) {
      const source = record.sources[i];
      runner.checkDeadline(`start backfill source ${source}`);
      if (runner.remaining() <= 0) {
        runner.boundedStop = true;
        break;
      }
      await runner.progress(source, EMPTY_STATS(), true);
      let stats: BackfillSourceStats;
      try {
        switch (source) {
          case "chat":
            stats = await runChatSource(runner, runStream());
            if (runCache.length >= runner.maxRuns) runCacheComplete = true;
            break;
          case "tool":
            stats = await runToolSource(runner, runStream());
            if (runCache.length >= runner.maxRuns) runCacheComplete = true;
            break;
          case "code": {
            stats = await runWorkspaceKind(runner, "code");
            // Repo index second, same source (VFS files + CODE_INDEX data).
            const data = effectiveOpts.codeIndexData ??
              (effectiveOpts.repoRoot
                ? await runner.bounded(
                  "load repo code index",
                  () => loadRepoIndex(effectiveOpts.repoRoot!),
                  Math.max(runner.readTimeoutMs, 120_000),
                ).catch((e) => {
                  if (isBackfillDeadlineError(e)) throw e;
                  stats.errors.push(`repo index load failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
                  return null;
                })
                : null);
            if (data) {
              const repoStats = await runRepoCodeSource(runner, data);
              stats.scanned += repoStats.scanned;
              stats.indexed += repoStats.indexed;
              stats.chunks += repoStats.chunks;
              stats.dupes += repoStats.dupes;
              stats.errors.push(...repoStats.errors);
            }
            break;
          }
          case "docs":
            stats = await runWorkspaceKind(runner, "doc");
            break;
          case "trace":
            stats = await runTraceSource(runner);
            break;
          case "eval":
            stats = {
              ...EMPTY_STATS(),
              note: "no durable eval store: evals are computed on the fly, so there is nothing to backfill",
            };
            break;
          case "catalog":
            stats = await runCatalogSource(runner);
            break;
          case "skills":
            stats = await runSkillsSource(runner);
            break;
          default:
            stats = { ...EMPTY_STATS(), errors: [`unknown source ${String(source)}`] };
        }
      } catch (e) {
        if (isBackfillDeadlineError(e)) {
          const partial = record.progress?.source === source
            ? record.progress
            : undefined;
          stats = {
            listed: partial?.listed ?? partial?.scanned ?? 0,
            scanned: partial?.scanned ?? 0,
            indexed: partial?.indexed ?? 0,
            chunks: partial?.chunks ?? 0,
            dupes: partial?.dupes ?? 0,
            errors: [e.message],
          };
          noteSource(record, source, stats);
          runner.boundedStop = true;
          deadlineFailed = true;
          break;
        }
        stats = { ...EMPTY_STATS(), errors: [`${source}: ${String((e as Error)?.message ?? e).slice(0, 200)}`] };
      }
      noteSource(record, source, stats);
      record.checkpoint.next_source = i + 1;
      await runner.progress(source, stats, true);
    }
  } catch (e) {
    if (isBackfillDeadlineError(e)) {
      deadlineFailed = true;
      runner.boundedStop = true;
      record.errors.push(e.message);
    } else {
      record.status = "failed";
      record.errors.push(`job failed: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
    }
  }
  record.status = deadlineFailed || record.status === "failed"
    ? "failed"
    : "done";
  record.finished_at = Date.now();
  // Embedder runtime is ~190-260 MB resident; a finished job must
  // not leave it holding a 512 MB host (Dec 13 OOM restarts).
  unloadNeuralEmbed();
  record.bounded_stop = runner.boundedStop || undefined;
  if (runner.model() !== "unknown") record.embed_model = runner.model();
  delete record.current_source;
  try {
    // Final save gets its own short budget: the job signal may already
    // be expired, and the failed/bounded record still has to land.
    await withBackfillDeadline(
      new AbortController().signal,
      "save finished backfill job",
      () => jobStore(ctx).put(JOB_KEY(record.job_id), record),
      5_000,
    );
  } catch (e) {
    console.error(`rag backfill ${record.job_id} final save failed:`, e);
  }
  return record;
}

/** Resume an interrupted job: identical to running it — the persisted
 *  cursor skips finished sources, and persisted caps still bind. */
export async function resumeBackfillJob(
  ctx: ToolContext,
  jobId: string,
  opts: BackfillOptions,
): Promise<BackfillJobRecord> {
  return await runBackfillJob(ctx, jobId, opts);
}
