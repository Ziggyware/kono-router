// Boot-time backfill job survival (Packet G).
//
// Problem: a Render redeploy kills the process mid-backfill. The job
// record persists in KV with status "running" and a checkpoint cursor,
// but nothing resumed it — an operator had to POST resume by hand, and
// until then the record was an orphaned "running" lie (twice on
// 2026-12-13).
//
// Fix: createBackfillJob also writes a small global index entry
// (BACKFILL_JOB_INDEX_PREFIX) so boot can find jobs across namespaces
// without scanning every tenant key. On boot, sweepOrphanedBackfillJobs
// walks the index:
//   - done / failed / missing record  -> prune the index entry
//   - running + stale last activity   -> auto-resume from the cursor
//   - running + fresh                 -> leave it; schedule one recheck
//     (the old instance may still be draining during a deploy overlap,
//     or this process just started it — the registry guard below also
//     makes double-start inside one process impossible)
//   - corrupt record                  -> log, mark failed if possible,
//     prune; NEVER blocks boot
//
// Stale threshold: a live job saves progress at least every ~1s while a
// source runs; the longest legitimate silence is the bounded repo-index
// load (120s). 180s therefore means "the owning process is gone" with
// margin, while still resuming an orphan within ~3 minutes of boot
// (boot sweep + one scheduled recheck at lastActivity + staleMs).
//
// Only status "running" auto-resumes. "failed" is a deliberate bounded
// stop (deadline/cap); auto-resuming it on every redeploy could loop.
// "paused"/"cancelled" are operator stops (Dec 13: "Pause the backfill
// so chat gets the host") — the sweep must NEVER resurrect them; they
// are reported as held (paused stays indexed for the dashboard list,
// cancelled is pruned).
// Zero-config: on by default; KONO_BACKFILL_BOOT_RESUME=0 disables.

import { store } from "./store.ts";
import { runBackfillJob } from "./rag-backfill.ts";
import {
  BACKFILL_JOB_INDEX_PREFIX,
  BACKFILL_SOURCES,
  type BackfillJobRecord,
} from "./rag-backfill-types.ts";
import type { ToolContext } from "./types.ts";

export const BACKFILL_STALE_MS = 180_000;
const MAX_INDEX_SCAN = 200;
const MAX_CONCURRENT_RESUMES = 8;
const JOB_DEADLINE_MS = 30 * 60_000;
const SWEEP_OP_TIMEOUT_MS = 10_000;

/** Hard-bound one sweep store op: a wedged KV must not hang boot or
 *  the recheck chain (every backfill-path await is bounded). */
async function sweepBounded<T>(label: string, op: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(op),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`boot sweep ${label} timed out after ${SWEEP_OP_TIMEOUT_MS}ms`)),
          SWEEP_OP_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// --- in-process run registry (shared by routes/rag.ts and the sweep) --------
// One claim per job id per process: whoever claims first runs it; a
// second start attempt (manual resume POST, sweep recheck) is refused
// instead of double-running the same cursor.
const activeRuns = new Set<string>();

export function claimBackfillRun(jobId: string): boolean {
  if (activeRuns.has(jobId)) return false;
  activeRuns.add(jobId);
  return true;
}

export function releaseBackfillRun(jobId: string): void {
  activeRuns.delete(jobId);
}

export function isBackfillRunActive(jobId: string): boolean {
  return activeRuns.has(jobId);
}

// --- record validation -------------------------------------------------------

/** Last sign of life: progress heartbeat, else start, else creation. */
export function backfillLastActivity(record: BackfillJobRecord): number {
  return Math.max(
    record.progress?.updated_at ?? 0,
    record.started_at ?? 0,
    record.created_at ?? 0,
  );
}

/** Structural check before trusting a persisted record enough to resume
 *  it. Returns a reason string when corrupt, null when resumable-shaped. */
export function backfillRecordProblem(value: unknown): string | null {
  if (!value || typeof value !== "object") return "record is not an object";
  const r = value as Partial<BackfillJobRecord>;
  if (typeof r.job_id !== "string" || !r.job_id) return "missing job_id";
  if (
    r.status !== "running" && r.status !== "paused" &&
    r.status !== "cancelled" && r.status !== "done" && r.status !== "failed"
  ) {
    return `unknown status ${String(r.status)}`;
  }
  if (typeof r.namespace !== "string" || !r.namespace) return "missing namespace";
  if (
    !Array.isArray(r.sources) || r.sources.length === 0 ||
    r.sources.some((s) => !(BACKFILL_SOURCES as string[]).includes(s as string))
  ) return "invalid sources";
  const next = r.checkpoint?.next_source;
  if (!Number.isInteger(next) || (next as number) < 0 || (next as number) > r.sources.length) {
    return "invalid checkpoint cursor";
  }
  return null;
}

export interface BootSweepResult {
  scanned: number;
  resumed: string[];
  /** Paused/cancelled operator stops: pruned, never resumed. */
  held: string[];
  pruned: string[];
  fresh: string[];
  corrupt: string[];
  /** Earliest time a fresh-but-running job becomes stale (for recheck). */
  nextRecheckAt: number | null;
}

export interface BootSweepOptions {
  kv: Deno.Kv;
  now?: number;
  staleMs?: number;
  /** Test seam / alternate runner. Default: real runBackfillJob. */
  resume?: (record: BackfillJobRecord) => Promise<unknown>;
  log?: (message: string) => void;
}

async function defaultResume(kv: Deno.Kv, record: BackfillJobRecord): Promise<unknown> {
  const ctx: ToolContext = {
    signal: AbortSignal.timeout(JOB_DEADLINE_MS),
    now: Date.now(),
    deadlineMs: JOB_DEADLINE_MS,
    locals: {},
    caps: { kv, namespace: record.namespace },
  };
  return await runBackfillJob(ctx, record.job_id, {
    namespace: record.namespace,
    repoRoot: Deno.cwd(),
  });
}

/**
 * One sweep pass. Fail-safe by construction: every per-job error is
 * caught, logged, and turned into prune/skip — this function resolves
 * even when KV itself is broken, so boot is never blocked.
 * Resumed jobs run in the background (not awaited); the registry claim
 * is held until each finishes.
 */
export async function sweepOrphanedBackfillJobs(
  opts: BootSweepOptions,
): Promise<BootSweepResult> {
  const now = opts.now ?? Date.now();
  const staleMs = opts.staleMs ?? BACKFILL_STALE_MS;
  const log = opts.log ?? ((m: string) => console.log(m));
  const result: BootSweepResult = {
    scanned: 0,
    resumed: [],
    held: [],
    pruned: [],
    fresh: [],
    corrupt: [],
    nextRecheckAt: null,
  };

  let indexEntries: Array<{ key: Deno.KvKey; value: unknown }> = [];
  try {
    indexEntries = await sweepBounded("index scan", async () => {
      const out: Array<{ key: Deno.KvKey; value: unknown }> = [];
      for await (
        const entry of opts.kv.list(
          { prefix: [BACKFILL_JOB_INDEX_PREFIX] },
          { limit: MAX_INDEX_SCAN },
        )
      ) {
        out.push({ key: entry.key, value: entry.value });
      }
      return out;
    });
  } catch (e) {
    log(`rag backfill boot sweep: index scan failed, skipping (${String((e as Error)?.message ?? e).slice(0, 200)})`);
    return result;
  }

  for (const entry of indexEntries) {
    result.scanned++;
    const jobId = String(entry.key[entry.key.length - 1]);
    try {
      const indexValue = entry.value as { namespace?: unknown } | null;
      const namespace = typeof indexValue?.namespace === "string" && indexValue.namespace
        ? indexValue.namespace
        : null;
      if (!namespace) {
        result.corrupt.push(jobId);
        log(`rag backfill boot sweep: index entry ${jobId} has no namespace, pruning`);
        await sweepBounded("prune index", () => opts.kv.delete(entry.key)).catch(() => undefined);
        continue;
      }
      const jobStore = store({ kv: opts.kv, namespace });
      const record = await sweepBounded("load job record", () =>
        jobStore.get<BackfillJobRecord>(["rag", "jobs", jobId]));

      if (!record) {
        result.pruned.push(jobId);
        await sweepBounded("prune index", () => opts.kv.delete(entry.key)).catch(() => undefined);
        continue;
      }
      const problem = backfillRecordProblem(record);
      if (problem) {
        result.corrupt.push(jobId);
        log(`rag backfill boot sweep: job ${jobId} record corrupt (${problem}); marking failed and pruning`);
        // Mark failed when the record is at least addressable, so GET
        // /v1/rag/jobs/:id stops reporting a phantom "running".
        if (typeof record.job_id === "string" && record.job_id === jobId) {
          await sweepBounded("mark corrupt failed", () =>
            jobStore.put(["rag", "jobs", jobId], {
            ...record,
            status: "failed",
            finished_at: now,
            errors: [...(Array.isArray(record.errors) ? record.errors : []), `boot sweep: corrupt record (${problem})`],
            })).catch(() => undefined);
        }
        await sweepBounded("prune index", () => opts.kv.delete(entry.key)).catch(() => undefined);
        continue;
      }
      if (record.status !== "running") {
        if (record.status === "paused" || record.status === "cancelled") {
          result.held.push(jobId);
          log(`rag backfill boot sweep: job ${jobId} is ${record.status} (operator stop); not resuming`);
          // Paused stays indexed: the dashboard job list reads the
          // index, and a paused job must remain findable/resumable
          // after a restart. Cancelled is terminal; prune it.
          if (record.status === "paused") continue;
        }
        result.pruned.push(jobId);
        await sweepBounded("prune index", () => opts.kv.delete(entry.key)).catch(() => undefined);
        continue;
      }
      if (isBackfillRunActive(jobId)) {
        result.fresh.push(jobId);
        continue;
      }
      const lastActivity = backfillLastActivity(record);
      if (now - lastActivity < staleMs) {
        result.fresh.push(jobId);
        const recheckAt = lastActivity + staleMs;
        if (result.nextRecheckAt === null || recheckAt < result.nextRecheckAt) {
          result.nextRecheckAt = recheckAt;
        }
        continue;
      }
      if (result.resumed.length >= MAX_CONCURRENT_RESUMES) {
        // Leave indexed; the recheck pass picks it up.
        result.fresh.push(jobId);
        const recheckAt = now + staleMs;
        if (result.nextRecheckAt === null || recheckAt < result.nextRecheckAt) {
          result.nextRecheckAt = recheckAt;
        }
        continue;
      }
      if (!claimBackfillRun(jobId)) {
        result.fresh.push(jobId);
        continue;
      }
      result.resumed.push(jobId);
      log(
        `rag backfill boot sweep: resuming orphaned job ${jobId} (namespace ${record.namespace}, ` +
          `cursor ${record.checkpoint.next_source}/${record.sources.length}, last activity ${Math.round((now - lastActivity) / 1000)}s ago)`,
      );
      const resume = opts.resume ?? ((r: BackfillJobRecord) => defaultResume(opts.kv, r));
      void Promise.resolve()
        .then(() => resume(record))
        .catch((e) => log(`rag backfill boot sweep: resume of ${jobId} failed: ${String((e as Error)?.message ?? e).slice(0, 300)}`))
        .finally(() => releaseBackfillRun(jobId));
    } catch (e) {
      // One bad job never blocks the sweep or boot.
      log(`rag backfill boot sweep: job ${jobId} skipped (${String((e as Error)?.message ?? e).slice(0, 200)})`);
    }
  }
  return result;
}

/**
 * Boot hook: sweep now, and if any running job was still fresh (deploy
 * overlap), recheck once it crosses the stale threshold. Fire-and-forget;
 * returns the first sweep's promise for tests/logging.
 */
export function startBackfillBootSweep(kv: Deno.Kv): Promise<BootSweepResult> {
  if (Deno.env.get("KONO_BACKFILL_BOOT_RESUME") === "0") {
    return Promise.resolve({
      scanned: 0, resumed: [], held: [], pruned: [], fresh: [], corrupt: [], nextRecheckAt: null,
    });
  }
  const sweep = sweepOrphanedBackfillJobs({ kv }).catch((e) => {
    console.error("rag backfill boot sweep failed:", e);
    return {
      scanned: 0, resumed: [], held: [], pruned: [], fresh: [], corrupt: [], nextRecheckAt: null,
    } as BootSweepResult;
  });
  // Chain rechecks: one recheck was not enough — a job fresh at boot
  // (deploy overlap), resumed by the recheck, then orphaned again by
  // another death had no further sweep watching it. Chain while any
  // running job remains fresh, capped so the timer cannot live
  // forever in a process that never sees the job finish.
  const scheduleRecheck = (result: BootSweepResult, depth: number) => {
    if (result.nextRecheckAt === null || depth >= 48) return;
    const delay = Math.max(1_000, result.nextRecheckAt - Date.now());
    const timer = setTimeout(() => {
      void sweepOrphanedBackfillJobs({ kv })
        .then((next) => scheduleRecheck(next, depth + 1))
        .catch((e) =>
          console.error("rag backfill boot sweep recheck failed:", e)
        );
    }, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
  };
  void sweep.then((result) => scheduleRecheck(result, 0));
  return sweep;
}
