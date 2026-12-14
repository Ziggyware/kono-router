// Backfill job persistence (Packet 3, split for the 24 KB ceiling):
// create/load/save job records, creation-cap persistence, and the
// boot-sweep index entry. The runner (rag-backfill.ts) and operator
// control (rag-backfill-control.ts) share these; routes/tests keep
// importing create/get via rag-backfill.ts re-exports.
import { withBackfillDeadline } from "./rag-backfill-deadline.ts";
import {
  BACKFILL_JOB_INDEX_PREFIX,
  BACKFILL_JOB_KEY,
  BACKFILL_SOURCES,
  DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  type BackfillJobRecord,
  type BackfillOptions,
  type BackfillPersistedOptions,
} from "./rag-backfill-types.ts";
import { store } from "./store.ts";
import type { ToolContext } from "./types.ts";

export const JOB_KEY = BACKFILL_JOB_KEY;
export function jobStore(ctx: ToolContext) {
  return store(ctx.caps);
}

/** Boot-sweep index entry, best-effort + bounded. Written at create
 *  AND on every run: jobs created before the index existed (live job
 *  598600c8) were invisible to the sweep, so a process death orphaned
 *  them as a frozen "running" record forever (Dec 13 hang). */
export async function ensureJobIndex(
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
export function effectiveCap(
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

export async function saveJob(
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


/** Recent jobs in one namespace, newest first, via the boot-sweep
 *  index. Lets the dashboard find (and pause) a job it did not start
 *  in this page session — the Dec 13 live job predated the pause UI.
 *  Bounded scan; unreadable/missing records are skipped, never fatal. */
export async function listBackfillJobs(
  ctx: ToolContext,
  namespace: string,
  limit = 10,
): Promise<BackfillJobRecord[]> {
  if (!ctx.caps?.kv) return [];
  const entries = await withBackfillDeadline(
    ctx.signal,
    "list backfill jobs",
    async () => {
      const out: Array<{ jobId: string; namespace: string }> = [];
      for await (
        const entry of ctx.caps!.kv!.list(
          { prefix: [BACKFILL_JOB_INDEX_PREFIX] },
          { limit: 200 },
        )
      ) {
        const value = entry.value as { namespace?: unknown } | null;
        if (value?.namespace === namespace) {
          out.push({
            jobId: String(entry.key[entry.key.length - 1]),
            namespace,
          });
        }
      }
      return out;
    },
    DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  ).catch(() => [] as Array<{ jobId: string; namespace: string }>);
  const records: BackfillJobRecord[] = [];
  for (const { jobId } of entries) {
    const record = await getBackfillJob(ctx, jobId).catch(() => null);
    if (record && record.namespace === namespace) records.push(record);
  }
  records.sort((a, b) => b.created_at - a.created_at);
  return records.slice(0, Math.max(1, Math.min(50, limit)));
}
