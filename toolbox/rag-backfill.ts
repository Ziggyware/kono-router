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
// - A source that fails records its error and the job continues with the
//   next source; the job finishes "done" with errors listed, never
//   "failed" halfway through the source list (an operator re-runs it).
// - Eval has NO durable store (evals are computed on the fly): the source
//   reports zero with an explanatory note, never silently.

import { kv } from "../state.ts";
import { getTrace, listTraces } from "../trace.ts";
import { CATALOG_KV_PREFIX } from "../engine/providers/catalog-rows.ts";
import { TOOL_SKILL_PREFIX } from "../constants.ts";
import type { ToolSkillRecord } from "../tool-plane/skills.ts";
import {
  buildChunkDraft,
  type RagChunk,
} from "./rag-schema.ts";
import {
  createRagIngester,
  type EmbedFn,
} from "./rag-ingest.ts";
import { traceSpanToChunk } from "./rag-trace-sink.ts";
import { embedTexts } from "./vector.ts";
import { store } from "./store.ts";
import {
  BACKFILL_SOURCES,
  DEFAULT_MAX_CHUNKS,
  EMPTY_STATS,
  type BackfillJobRecord,
  type BackfillOptions,
  type BackfillRun,
  type BackfillSource,
  type BackfillSourceStats,
  type Runner,
} from "./rag-backfill-types.ts";
import {
  collectRuns,
  runChatSource,
  runToolSource,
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

export async function createBackfillJob(
  ctx: ToolContext,
  opts: BackfillOptions,
): Promise<BackfillJobRecord> {
  const sources = (opts.sources ?? BACKFILL_SOURCES).filter((s) =>
    (BACKFILL_SOURCES as string[]).includes(s)
  );
  if (sources.length === 0) throw new Error("at least one backfill source is required");
  const record: BackfillJobRecord = {
    job_id: crypto.randomUUID(),
    status: "running",
    namespace: opts.namespace,
    sources,
    ...(opts.ownerHash ? { ownerHash: opts.ownerHash } : {}),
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
  await jobStore(ctx).put(JOB_KEY(record.job_id), record);
  return record;
}

export async function getBackfillJob(
  ctx: ToolContext,
  jobId: string,
): Promise<BackfillJobRecord | null> {
  return await jobStore(ctx).get<BackfillJobRecord>(JOB_KEY(jobId));
}

async function saveJob(ctx: ToolContext, record: BackfillJobRecord): Promise<void> {
  await jobStore(ctx).put(JOB_KEY(record.job_id), record);
}

// --- default durable-source listings -----------------------------------------

async function defaultCatalogRows(): Promise<Array<{ provider: string; models: string[] }>> {
  const rows: Array<{ provider: string; models: string[] }> = [];
  for await (const e of kv.list<{ models?: Array<{ id: string }> }>({ prefix: [CATALOG_KV_PREFIX] })) {
    const models = Array.isArray(e.value?.models)
      ? e.value.models.map((m) => m.id).filter((id) => typeof id === "string")
      : [];
    rows.push({ provider: String(e.key[1]), models });
  }
  return rows;
}

async function defaultSkillRecords(): Promise<ToolSkillRecord[]> {
  const records: ToolSkillRecord[] = [];
  for await (const e of kv.list<ToolSkillRecord>({ prefix: [TOOL_SKILL_PREFIX] })) {
    if (e.value && typeof e.value.tool === "string") records.push(e.value);
  }
  return records;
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
  // The ingester gets the job's caps (notably the KV handle): without
  // them it writes to the in-isolate MEM map and search never sees the
  // backfilled chunks (Packet 3 fix, proven by the HTTP backfill test).
  const ingester = createRagIngester({ embed: recordingEmbed, caps: ctx.caps });
  const maxChunks = opts.maxChunks ?? DEFAULT_MAX_CHUNKS;
  const runner: Runner = {
    ctx,
    record,
    opts,
    ingester,
    maxChunks,
    boundedStop: false,
    model: () => lastModel,
    remaining() {
      return Math.max(0, maxChunks - record.chunks_added);
    },
    async emit(drafts) {
      const room = runner.remaining();
      if (room <= 0 || drafts.length === 0) {
        return { indexed: 0, dupes: 0, failed: 0 };
      }
      const slice = drafts.slice(0, room);
      ingester.ingestDrafts(slice);
      const stats = await ingester.flush();
      record.chunks_added += stats.indexed;
      record.dupes_skipped += stats.duplicatesSkipped;
      if (stats.indexed + stats.duplicatesSkipped < slice.length) {
        // Some drafts neither indexed nor deduped: embedder/write failure.
        // They are NOT retried in this run; the source records the loss.
      }
      if (runner.remaining() <= 0) runner.boundedStop = true;
      return {
        indexed: stats.indexed,
        dupes: stats.duplicatesSkipped,
        failed: stats.failed,
      };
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

// --- trace / eval / catalog / skills sources ----------------------------------

async function runTraceSource(runner: Runner): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const namespace = runner.record.namespace;
  // The ring holds at most 256 traces; the budget caps what is written.
  // listTraces reports counts only — the spans come from getTrace().
  for (const t of listTraces(256)) {
    if (runner.remaining() <= 0) break;
    const rec = getTrace(t.id);
    if (!rec) continue;
    const drafts: RagChunk[] = [];
    for (const span of rec.spans) {
      if (span.name !== "tool") continue;
      const chunk = await traceSpanToChunk(span, t.id, namespace);
      if (chunk) drafts.push(chunk);
    }
    if (drafts.length === 0) continue;
    stats.scanned += drafts.length;
    const res = await runner.emit(drafts);
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    if (res.failed > 0) stats.errors.push(`trace ${rec.id.slice(0, 8)}: ${res.failed} chunks failed`);
  }
  return stats;
}

async function runCatalogSource(runner: Runner): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const namespace = runner.record.namespace;
  let rows: Array<{ provider: string; models: string[] }>;
  try {
    rows = runner.opts.catalogRows
      ? await runner.opts.catalogRows()
      : await defaultCatalogRows();
  } catch (e) {
    stats.errors.push(`catalog list failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    return stats;
  }
  const drafts: RagChunk[] = [];
  for (const row of rows) {
    stats.scanned++;
    drafts.push(await buildChunkDraft({
      kind: "doc",
      namespace,
      text: `catalog provider ${row.provider} — models (${row.models.length}): ${row.models.slice(0, 40).join(", ")}`,
      doc: `catalog:${row.provider}`,
      source: `catalog:${row.provider}`,
      links: {},
      meta: { provider: row.provider, modelCount: row.models.length },
    }));
  }
  const res = await runner.emit(drafts);
  stats.indexed += res.indexed;
  stats.chunks += res.indexed;
  stats.dupes += res.dupes;
  if (res.failed > 0) stats.errors.push(`${res.failed} catalog chunks failed to index`);
  return stats;
}

async function runSkillsSource(runner: Runner): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const namespace = runner.record.namespace;
  let records: ToolSkillRecord[];
  try {
    records = runner.opts.skillRecords
      ? await runner.opts.skillRecords()
      : await defaultSkillRecords();
  } catch (e) {
    stats.errors.push(`skills list failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    return stats;
  }
  const drafts: RagChunk[] = [];
  for (const rec of records) {
    stats.scanned++;
    const total = Math.max(1, rec.calls);
    const okRate = ((rec.calls - rec.errors) / total * 100).toFixed(1);
    drafts.push(await buildChunkDraft({
      kind: "doc",
      namespace,
      text: `tool skill ${rec.tool} — ${rec.calls} calls, ${rec.errors} errors (${okRate}% ok), ${rec.repairs} repairs` +
        (rec.last_error ? `, last error: ${rec.last_error.slice(0, 200)}` : ""),
      doc: `skill:${rec.tool}`,
      source: `skill:${rec.tool}`,
      links: {},
      meta: { tool: rec.tool, calls: rec.calls, errors: rec.errors },
    }));
  }
  const res = await runner.emit(drafts);
  stats.indexed += res.indexed;
  stats.chunks += res.indexed;
  stats.dupes += res.dupes;
  if (res.failed > 0) stats.errors.push(`${res.failed} skill chunks failed to index`);
  return stats;
}

// --- run / resume ---------------------------------------------------------------

/** Run a job from its persisted checkpoint cursor to completion. Safe to
 *  call twice: sources already past the cursor are skipped, and
 *  re-indexing is content-addressed (dupes). Never throws: a job-level
 *  failure is recorded on the record with status "failed". */
export async function runBackfillJob(
  ctx: ToolContext,
  jobId: string,
  opts: BackfillOptions,
): Promise<BackfillJobRecord> {
  const record = await getBackfillJob(ctx, jobId);
  if (!record) throw new Error(`unknown backfill job ${jobId}`);
  if (record.status === "done") return record;
  const runner = makeRunner(ctx, record, opts);
  const runsCache: { runs: BackfillRun[] | null } = { runs: null };
  const getRuns = async (): Promise<BackfillRun[]> => {
    if (runsCache.runs === null) runsCache.runs = await collectRuns(opts);
    return runsCache.runs;
  };
  try {
    for (let i = record.checkpoint.next_source; i < record.sources.length; i++) {
      const source = record.sources[i];
      if (runner.remaining() <= 0) {
        runner.boundedStop = true;
        break;
      }
      let stats: BackfillSourceStats;
      try {
        switch (source) {
          case "chat":
            stats = await runChatSource(runner, await getRuns());
            break;
          case "tool":
            stats = await runToolSource(runner, await getRuns());
            break;
          case "code": {
            stats = await runWorkspaceKind(runner, "code");
            // Repo index second, same source (VFS files + CODE_INDEX data).
            const data = opts.codeIndexData ?? (opts.repoRoot ? await loadRepoIndex(opts.repoRoot).catch((e) => {
              stats.errors.push(`repo index load failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
              return null;
            }) : null);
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
        stats = { ...EMPTY_STATS(), errors: [`${source}: ${String((e as Error)?.message ?? e).slice(0, 200)}`] };
      }
      noteSource(record, source, stats);
      record.checkpoint.next_source = i + 1;
      await saveJob(ctx, record);
    }
  } catch (e) {
    record.status = "failed";
    record.errors.push(`job failed: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
  }
  record.status = record.status === "failed" ? "failed" : "done";
  record.finished_at = Date.now();
  record.bounded_stop = runner.boundedStop || undefined;
  record.embed_model = runner.model();
  await saveJob(ctx, record);
  return record;
}

/** Resume an interrupted job: identical to running it — the persisted
 *  cursor skips finished sources. */
export async function resumeBackfillJob(
  ctx: ToolContext,
  jobId: string,
  opts: BackfillOptions,
): Promise<BackfillJobRecord> {
  return await runBackfillJob(ctx, jobId, opts);
}
