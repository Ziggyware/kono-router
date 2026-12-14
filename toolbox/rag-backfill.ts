// Backfill + reindex job engine (Packet 3).
//
//   POST /v1/rag/backfill  -> async job { job_id, status }
//   GET  /v1/rag/jobs/:id  -> progress + per-source counts
//   POST /v1/rag/collections/:name/reindex -> re-embed under current model
//
// Design (RAG_CHANGE_MAP D1/D2/D5/D7): sources IN ORDER; persisted
// checkpoint.next_source is the resume cursor; caller's namespace,
// ownerHash-gated chat/tool; bounded per run; one RagIngester; fresh
// flushes before stale deletes; failing source records + continues.
// Every await deadline-bounded; stall watchdog abandons units making
// no progress; independent heartbeat keeps updated_at honest.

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
  isBackfillTimeoutError,
  throwIfAborted,
  withBackfillDeadline,
} from "./rag-backfill-deadline.ts";
import {
  currentWatchdogEpoch,
  progressSignature,
  raceStall,
  runInWatchdogEpoch,
} from "./rag-backfill-watchdog.ts";
import {
  BACKFILL_JOB_INDEX_PREFIX,
  BACKFILL_SOURCES,
  DEFAULT_BACKFILL_HEARTBEAT_MS,
  DEFAULT_BACKFILL_MAX_RUN_BYTES,
  DEFAULT_BACKFILL_PAGE_SIZE,
  DEFAULT_BACKFILL_PROGRESS_INTERVAL_MS,
  DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  DEFAULT_BACKFILL_WATCHDOG_MS,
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

/** Boot-sweep index entry, best-effort + bounded. Written at create
 *  AND on every run: jobs created before the index existed (live job
 *  598600c8) were invisible to the sweep, so a process death orphaned
 *  them as a frozen "running" record forever (Dec 13 hang). */
async function ensureJobIndex(
  ctx: ToolContext,
  record: BackfillJobRecord,
): Promise<void> {
  if (!ctx.caps?.kv) return;
  await withBackfillDeadline(
    ctx.signal,
    "index backfill job",
    () =>
      ctx.caps!.kv!.set(
        [BACKFILL_JOB_INDEX_PREFIX, record.job_id],
        { namespace: record.namespace, created_at: record.created_at },
      ),
    5_000,
  ).catch((e) =>
    console.error(`rag backfill ${record.job_id} index write failed:`, e)
  );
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
  await ensureJobIndex(ctx, record);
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
  const readTimeoutMs = Math.max(
    1,
    Math.floor(opts.readTimeoutMs ?? DEFAULT_BACKFILL_READ_TIMEOUT_MS) ||
      DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  );
  // Wrap the embedder to report the model that embedded the chunks.
  // Hard timeout: on expiry the neural session is disposed/recreated
  // — an abandoned ONNX inference must not poison later batches.
  const baseEmbed = opts.embed ?? embedTexts;
  let lastModel = "unknown";
  const recordingEmbed: EmbedFn = async (texts) => {
    const res = await withBackfillDeadline(
      ctx.signal,
      "embed backfill chunks",
      () => baseEmbed(texts),
      readTimeoutMs,
      { onTimeout: () => unloadNeuralEmbed() },
    );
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
  const progressIntervalMs = Math.max(
    0,
    Math.floor(
      opts.progressIntervalMs ?? DEFAULT_BACKFILL_PROGRESS_INTERVAL_MS,
    ) || 0,
  );
  // Ingester gets job caps (KV handle — else chunks land in MEM and
  // search never sees them) and the job signal.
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
    opTimeoutMs: readTimeoutMs,
    batchSize: 16,
  });
  const watchdogMs = Math.max(
    10,
    Math.floor(opts.watchdogMs ?? DEFAULT_BACKFILL_WATCHDOG_MS) ||
      DEFAULT_BACKFILL_WATCHDOG_MS,
  );
  const maxRunBytes = Math.max(
    1024,
    Math.floor(opts.maxRunBytes ?? DEFAULT_BACKFILL_MAX_RUN_BYTES) ||
      DEFAULT_BACKFILL_MAX_RUN_BYTES,
  );
  const heartbeatMs = Math.max(
    50,
    Math.floor(opts.heartbeatMs ?? DEFAULT_BACKFILL_HEARTBEAT_MS) ||
      DEFAULT_BACKFILL_HEARTBEAT_MS,
  );
  let lastProgressSave = 0;
  let lastSkipReason = "";
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeatSaving = false;
  let heartbeatCtx:
    | { source: BackfillSource; stats: BackfillSourceStats; current?: string }
    | undefined;
  let lastProgress: { source: BackfillSource; stats: BackfillSourceStats } | undefined;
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
    watchdogMs,
    maxRunBytes,
    epoch: 0,
    watchdogSkips: 0,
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
      lastProgress = { source, stats };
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
      if (runner.watchdogSkips > 0) {
        record.progress.watchdog_skips = runner.watchdogSkips;
        if (lastSkipReason) record.progress.last_skip = lastSkipReason;
      }
      if (lastModel !== "unknown") record.embed_model = lastModel;
      const now = Date.now();
      if (
        !force && progressIntervalMs > 0 &&
        now - lastProgressSave < progressIntervalMs
      ) return;
      lastProgressSave = now;
      try {
        // Short bound + snapshot; a save timeout is recorded in
        // progress.save_error, never fatal to the loop.
        await saveJob(ctx, structuredClone(record), Math.min(readTimeoutMs, 5_000));
        if (record.progress) delete record.progress.save_error;
      } catch (e) {
        if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
        if (record.progress) {
          record.progress.save_error =
            String((e as Error)?.message ?? e).slice(0, 200);
        }
      }
    },
    setHeartbeatContext(source, stats, current) {
      heartbeatCtx = { source, stats, current };
    },
    startHeartbeat() {
      // Independent timer: updated_at/memory_mb refresh even while
      // a unit hangs; a frozen record means a dead process.
      if (heartbeatTimer !== undefined) return;
      heartbeatTimer = setInterval(() => {
        if (!heartbeatCtx || heartbeatSaving) return;
        heartbeatSaving = true;
        // Freshest source-reported stats win over the placeholder.
        const stats = lastProgress?.source === heartbeatCtx.source
          ? lastProgress.stats
          : heartbeatCtx.stats;
        runner.progress(
          heartbeatCtx.source,
          stats,
          true,
          heartbeatCtx.current,
        ).catch(() => {}).finally(() => {
          heartbeatSaving = false;
        });
      }, heartbeatMs);
    },
    stopHeartbeat() {
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
      heartbeatCtx = undefined;
    },
    heartbeat(source, stats, current) {
      runner.setHeartbeatContext(source, stats, current);
      runner.startHeartbeat();
      return () => {
        if (heartbeatCtx?.current === current) {
          heartbeatCtx = { source, stats };
        }
      };
    },
    async guardItem(source, stats, label, fn, guardOpts) {
      const epoch = runner.epoch;
      const result = await raceStall({
        label,
        stallMs: guardOpts?.stallMs ?? watchdogMs,
        signature: guardOpts?.signature ??
          (() => progressSignature(stats, record.chunks_added)),
        fn: () => runInWatchdogEpoch(epoch, fn),
      });
      if (!result.skipped) return { skipped: false, value: result.value };
      // Abandon + epoch-fence the zombie unit's late writes.
      runner.epoch++;
      runner.watchdogSkips++;
      lastSkipReason = result.reason;
      stats.errors.push(`${label}: ${result.reason}; skipped`);
      await runner.progress(source, stats, true).catch(() => {});
      return { skipped: true };
    },
    async emit(drafts) {
      const epoch = currentWatchdogEpoch();
      if (epoch !== undefined && epoch !== runner.epoch) {
        // Watchdog-abandoned unit finishing late: write nothing.
        return { indexed: 0, dupes: 0, failed: drafts.length };
      }
      runner.checkDeadline("index backfill chunks");
      const room = runner.remaining();
      if (room <= 0 || drafts.length === 0) {
        if (room <= 0 && drafts.length > 0) runner.boundedStop = true;
        return { indexed: 0, dupes: 0, failed: 0 };
      }
      const slice = drafts.slice(0, room);
      if (slice.length < drafts.length) runner.boundedStop = true;
      // Small slices, each flush under a labelled timeout.
      const total = { indexed: 0, dupes: 0, failed: 0 };
      let i = 0;
      while (i < slice.length) {
        runner.checkDeadline("index backfill chunks");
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
          // Timed-out slice: failed + move on; abandon the flush
          // singleton so the next slice starts fresh.
          ingester.abandonFlush();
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

function lastProgressStats(
  record: BackfillJobRecord,
  fallback: BackfillSourceStats,
): BackfillSourceStats {
  const p = record.progress;
  if (!p) return fallback;
  return {
    listed: p.listed,
    scanned: p.scanned,
    indexed: p.indexed,
    chunks: p.chunks,
    dupes: p.dupes,
    errors: fallback.errors,
  };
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

/** Run a job from its persisted cursor. Safe twice (content-addressed
 *  dupes). Job-signal deadline ends it "failed" with the cursor on the
 *  unfinished source; watchdog skips advance. Never throws job-level. */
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
  await ensureJobIndex(ctx, record);
  runner.startHeartbeat();

  // Chat/tool share one descriptor stream; descriptors cached so the
  // tool source replays instead of listing twice.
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
      const placeholder = EMPTY_STATS();
      runner.setHeartbeatContext(source, placeholder);
      await runner.progress(source, placeholder, true);
      let stats: BackfillSourceStats;
      try {
        const guarded = await runner.guardItem(
          source,
          placeholder,
          `backfill source ${source}`,
          async (): Promise<BackfillSourceStats> => {
            let stats: BackfillSourceStats;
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
            return stats;
          },
          {
            // Backstop (per-unit watchdogs fire first); longer than
            // the bounded 120s repo-index load's silent stretch.
            stallMs: Math.max(runner.watchdogMs * 3, 150_000),
            signature: () =>
              progressSignature(
                lastProgressStats(record, placeholder),
                record.chunks_added,
              ),
          },
        );
        if (guarded.skipped) {
          const partial = record.progress?.source === source
            ? record.progress
            : undefined;
          stats = {
            listed: partial?.listed ?? partial?.scanned ?? 0,
            scanned: partial?.scanned ?? 0,
            indexed: partial?.indexed ?? 0,
            chunks: partial?.chunks ?? 0,
            dupes: partial?.dupes ?? 0,
            errors: [`source ${source} abandoned by watchdog; advancing`],
          };
        } else {
          stats = guarded.value!;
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
  runner.stopHeartbeat();
  record.status = deadlineFailed || record.status === "failed"
    ? "failed"
    : "done";
  record.finished_at = Date.now();
  unloadNeuralEmbed(); // ~190-260 MB resident; don't hold the host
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
