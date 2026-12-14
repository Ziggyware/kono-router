// Shared backfill job types (Packet 3). Split from toolbox/rag-backfill.ts
// to stay under the 24 KB cohesive ceiling; the job engine, the run
// (chat/tool) sources and the workspace (code/docs) sources all share
// these — this module has no runtime imports from them, so no cycle.
import type { CodeIndexData } from "../code-index/types.ts";
import type { Manifest } from "./files/store.ts";
import type { ToolSkillRecord } from "../tool-plane/skills.ts";
import type { RunCheckpoint } from "../routes/chat/checkpoint.ts";
import type { EmbedFn, RagIngester } from "./rag-ingest.ts";
import type { RagChunk } from "./rag-schema.ts";
import type { ToolContext } from "./types.ts";

export type BackfillSource =
  | "chat"
  | "tool"
  | "code"
  | "docs"
  | "trace"
  | "eval"
  | "catalog"
  | "skills";

export const BACKFILL_SOURCES: BackfillSource[] = [
  "chat",
  "tool",
  "code",
  "docs",
  "trace",
  "eval",
  "catalog",
  "skills",
];

export interface BackfillSourceStats {
  /** Valid run manifests discovered by listing so far (chat/tool).
   *  Runs ahead of `scanned` by up to one listing page, so listing
   *  progress is visible before processing catches up. */
  listed?: number;
  scanned: number;
  indexed: number;
  chunks: number;
  dupes: number;
  errors: string[];
  note?: string;
}

export interface BackfillPersistedOptions {
  maxChunks?: number;
  maxFiles?: number;
  maxRuns?: number;
}

export interface BackfillProgress {
  source: BackfillSource;
  listed?: number;
  scanned: number;
  indexed: number;
  chunks: number;
  dupes: number;
  /** Unit of work in flight (run id / file path), heartbeat-saved so a
   *  slow unit is visible live instead of a frozen record. */
  current?: string;
  /** Process memory at last progress save (MB RSS) + guard verdict:
   *  memory pressure is visible live, never a silent OOM. */
  memory_mb?: number;
  memory_pressure?: "ok" | "shrink" | "pause";
  /** Watchdog skips so far this job + the most recent skip reason:
   *  a unit abandoned for making no progress is visible live, never
   *  a silent freeze (Dec 13 hang). */
  watchdog_skips?: number;
  last_skip?: string;
  /** Last progress-save failure, when saves are wedged but the job
   *  loop is alive; cleared by the next landed save. */
  save_error?: string;
  /** True while embedding windows are yielded to an active chat run
   *  (chat-priority guard): the job is alive but deliberately idle so
   *  chat gets the host. Cleared when the window proceeds. */
  yielding_to_chat?: boolean;
  updated_at: number;
}

export interface BackfillJobRecord {
  job_id: string;
  status: "running" | "paused" | "cancelled" | "done" | "failed";
  namespace: string;
  sources: BackfillSource[];
  ownerHash?: string;
  /** Caps chosen at creation. Persisted so the background runner and a
   *  later resume enforce the same budget even when they pass no caps. */
  options?: BackfillPersistedOptions;
  created_at: number;
  started_at: number;
  finished_at?: number;
  /** Operator pause stamp; status "paused" is never auto-resumed. */
  paused_at?: number;
  /** Operator cancel stamp; "cancelled" is terminal, never resumed. */
  cancelled_at?: number;
  embed_model: string;
  files_scanned: number;
  files_indexed: number;
  chunks_added: number;
  dupes_skipped: number;
  errors: string[];
  per_source: Partial<Record<BackfillSource, BackfillSourceStats>>;
  checkpoint: { next_source: number };
  bounded_stop?: boolean;
  /** Intra-source progress: set at source start and throttled saves
   *  while it runs, so a long source is observable before it finishes. */
  current_source?: BackfillSource;
  progress?: BackfillProgress;
}

export interface BackfillRun {
  runId: string;
  owner: string;
  load: () => Promise<RunCheckpoint | null>;
  /** Estimated stored payload bytes (manifest chunks x chunk size),
   *  when listing knows it: oversize runs are skipped BEFORE load,
   *  never parsed whole into a 512 MB host. */
  bytes?: number;
}

export interface BackfillOptions {
  namespace: string;
  sources?: BackfillSource[];
  ownerHash?: string;
  /** New-chunk budget for this run (default 1000). */
  maxChunks?: number;
  /** Files scanned per VFS source (default 200). */
  maxFiles?: number;
  /** Max checkpoint runs scanned (default 500). */
  maxRuns?: number;
  /** Runs/files processed between progress saves (default 25). */
  pageSize?: number;
  /** Per-read timeout for store listings/loads (default 30s). The job
   *  AbortSignal always applies on top of this. */
  readTimeoutMs?: number;
  /** Per-run load+chunk+emit budget (default: readTimeoutMs, 30s).
   *  A run that exceeds it is skipped and named in job errors; one
   *  poison run never stalls or kills the job. */
  runTimeoutMs?: number;
  /** Minimum interval between intra-source progress saves (default 1s;
   *  0 saves every progress call). */
  progressIntervalMs?: number;
  /** Heap-guard ceiling in bytes (default 384 MB RSS, env
   *  KONO_BACKFILL_MEMORY_CEILING_MB): over it the job shrinks its
   *  emit slice and pauses/yields instead of OOMing the host. */
  memoryCeilingBytes?: number;
  /** Test seam: override the process-memory sampler. */
  memorySampler?: () => { rssBytes: number; heapUsedBytes: number };
  /** Stall watchdog budget (default 90s): a unit/source whose
   *  progress fields do not change for this long is abandoned,
   *  recorded as a skip, and the job moves on. Test seam: small
   *  values prove the watchdog without waiting out the default. */
  watchdogMs?: number;
  /** Per-run input byte cap (default 8 MiB): runs over it are
   *  skipped and recorded, before load when listing knows the size. */
  maxRunBytes?: number;
  /** Independent heartbeat interval (default 2s): progress
   *  updated_at/memory_mb refresh on this timer even while a unit
   *  hangs, so a frozen record is diagnosable from outside. */
  heartbeatMs?: number;
  /** Chat-priority guard (default on, env KONO_BACKFILL_YIELD_TO_CHAT):
   *  embedding windows wait while a chat run is active. */
  yieldToChat?: boolean;
  /** Idle tail after the last chat run before windows resume
   *  (default 30s, env KONO_BACKFILL_CHAT_IDLE_MS). */
  chatIdleMs?: number;
  /** Yield poll interval (default 250ms). Test seam. */
  yieldPollMs?: number;
  /** Test seams: fake chat activity for the yield guard. */
  chatActive?: () => boolean;
  lastChatEndedAt?: () => number;
  embed?: EmbedFn;
  /** Repo root for the CODE_INDEX path (default: none — VFS only). */
  repoRoot?: string;
  /** CODE_INDEX data, when the caller already loaded it (test seam). */
  codeIndexData?: CodeIndexData;
  /** Test seams: override the durable-source listings. */
  listRuns?: () => Promise<BackfillRun[]> | AsyncIterable<BackfillRun>;
  catalogRows?: () => Promise<Array<{ provider: string; models: string[] }>>;
  skillRecords?: () => Promise<ToolSkillRecord[]>;
  workspaceManifests?: () => Promise<Manifest[]>;
}

/** Global KV index of backfill jobs: [prefix, jobId] -> { namespace }.
 *  Job records live in per-namespace stores; this index lets the boot
 *  sweep (toolbox/rag-backfill-boot.ts) find orphaned "running" jobs
 *  after a redeploy without scanning every tenant key. */
export const BACKFILL_JOB_INDEX_PREFIX = "rag-backfill-job-index";

/** Store key of one job record inside its namespace store. */
export const BACKFILL_JOB_KEY = (jobId: string): string[] => ["rag", "jobs", jobId];

export const DEFAULT_MAX_CHUNKS = 1000;
export const DEFAULT_MAX_FILES = 200;
export const DEFAULT_MAX_RUNS = 500;
export const DEFAULT_BACKFILL_PAGE_SIZE = 25;
export const DEFAULT_BACKFILL_READ_TIMEOUT_MS = 30_000;
export const DEFAULT_BACKFILL_PROGRESS_INTERVAL_MS = 1_000;
export const DEFAULT_BACKFILL_WATCHDOG_MS = 90_000;
export const DEFAULT_BACKFILL_MAX_RUN_BYTES = 8 * 1024 * 1024;
export const DEFAULT_BACKFILL_HEARTBEAT_MS = 2_000;
/** Manifests fetched per checkpoint-listing query. One page query
 *  replaces the old one-query-per-run-subtree scan (~1,297 sequential
 *  round trips on the live store, with no progress saved meanwhile). */
export const BACKFILL_RUN_LIST_PAGE_SIZE = 100;
export const EMPTY_STATS = (): BackfillSourceStats => ({
  scanned: 0,
  indexed: 0,
  chunks: 0,
  dupes: 0,
  errors: [],
});

export interface Runner {
  ctx: ToolContext;
  record: BackfillJobRecord;
  opts: BackfillOptions;
  ingester: RagIngester;
  maxChunks: number;
  maxFiles: number;
  maxRuns: number;
  pageSize: number;
  readTimeoutMs: number;
  runTimeoutMs: number;
  watchdogMs: number;
  maxRunBytes: number;
  /** Watchdog epoch: bumped on every skip so abandoned work from a
   *  stale epoch cannot emit/write late. */
  epoch: number;
  watchdogSkips: number;
  boundedStop: boolean;
  /** Yield polls so far; folded into watchdog signatures so a job
   *  deliberately yielded to chat is never watchdog-skipped. */
  yieldTicks: number;
  yieldingToChat: boolean;
  /** Freshest stats reported via progress(), for pause/cancel records. */
  lastStats?: { source: BackfillSource; stats: BackfillSourceStats };
  /** Throw BackfillControlError when pause/cancel was requested. */
  checkControl(): void;
  /** Chat-priority gate before an embedding window / source start. */
  yieldGate(): Promise<void>;
  /** Set by the chat/tool source while it consumes the run stream:
   *  called with the cumulative listed-manifest count after every
   *  listing page, before that page's runs are processed. */
  onRunsListed?: (listed: number) => Promise<void>;
  model(): string;
  remaining(): number;
  checkDeadline(label: string): void;
  bounded<T>(
    label: string,
    operation: () => Promise<T>,
    timeoutMs?: number,
  ): Promise<T>;
  progress(
    source: BackfillSource,
    stats: BackfillSourceStats,
    force?: boolean,
    current?: string,
  ): Promise<void>;
  /** Force-save progress every ~2s while a unit of work runs, with the
   *  unit named in progress.current. Returns the stop function. */
  heartbeat(
    source: BackfillSource,
    stats: BackfillSourceStats,
    current: string,
  ): () => void;
  /** Point the job-level independent heartbeat at a source (the
   *  per-unit heartbeat() refines `current`). The timer runs for the
   *  whole job, independent of the source loop's awaits. */
  setHeartbeatContext(
    source: BackfillSource,
    stats: BackfillSourceStats,
    current?: string,
  ): void;
  startHeartbeat(): void;
  stopHeartbeat(): void;
  /** Run one unit under the stall watchdog: no progress-field change
   *  for watchdogMs abandons it, records the skip in stats + job
   *  progress, epoch-fences its late writes, and reports skipped. */
  guardItem<T>(
    source: BackfillSource,
    stats: BackfillSourceStats,
    label: string,
    fn: () => Promise<T>,
    opts?: { stallMs?: number; signature?: () => string },
  ): Promise<{ skipped: boolean; value?: T }>;
  emit(drafts: RagChunk[]): Promise<{ indexed: number; dupes: number; failed: number }>;
}

