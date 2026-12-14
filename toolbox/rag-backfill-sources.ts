// Trace / eval / catalog / skills backfill sources + their default
// durable listings (split from rag-backfill.ts for the 24 KB ceiling).
import { kv } from "../state.ts";
import { getTrace, listTraces } from "../trace.ts";
import { CATALOG_KV_PREFIX } from "../engine/providers/catalog-rows.ts";
import { TOOL_SKILL_PREFIX } from "../constants.ts";
import type { ToolSkillRecord } from "../tool-plane/skills.ts";
import { buildChunkDraft, type RagChunk } from "./rag-schema.ts";
import { traceSpanToChunk } from "./rag-trace-sink.ts";
import {
  isBackfillDeadlineError,
  nextWithBackfillDeadline,
} from "./rag-backfill-deadline.ts";
import {
  EMPTY_STATS,
  type BackfillSourceStats,
  type Runner,
} from "./rag-backfill-types.ts";

// --- default durable-source listings -----------------------------------------

async function defaultCatalogRows(
  runner: Runner,
): Promise<Array<{ provider: string; models: string[] }>> {
  const rows: Array<{ provider: string; models: string[] }> = [];
  const limit = Math.max(runner.maxChunks, runner.pageSize);
  const iterator = kv.list<{ models?: Array<{ id: string }> }>(
    { prefix: [CATALOG_KV_PREFIX] },
    { limit, batchSize: runner.pageSize },
  )[Symbol.asyncIterator]();
  while (rows.length < limit) {
    const next = await nextWithBackfillDeadline(
      iterator,
      runner.ctx.signal,
      "list catalog providers",
      runner.readTimeoutMs,
    );
    if (next.done) break;
    const e = next.value;
    const models = Array.isArray(e.value?.models)
      ? e.value.models.map((m) => m.id).filter((id) => typeof id === "string")
      : [];
    rows.push({ provider: String(e.key[1]), models });
  }
  return rows;
}

async function defaultSkillRecords(runner: Runner): Promise<ToolSkillRecord[]> {
  const records: ToolSkillRecord[] = [];
  const limit = Math.max(runner.maxChunks, runner.pageSize);
  const iterator = kv.list<ToolSkillRecord>(
    { prefix: [TOOL_SKILL_PREFIX] },
    { limit, batchSize: runner.pageSize },
  )[Symbol.asyncIterator]();
  while (records.length < limit) {
    const next = await nextWithBackfillDeadline(
      iterator,
      runner.ctx.signal,
      "list tool skill records",
      runner.readTimeoutMs,
    );
    if (next.done) break;
    const e = next.value;
    if (e.value && typeof e.value.tool === "string") records.push(e.value);
  }
  return records;
}

// --- trace / eval / catalog / skills sources ----------------------------------

export async function runTraceSource(runner: Runner): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const namespace = runner.record.namespace;
  // The ring holds at most 256 traces; the budget caps what is written.
  // listTraces reports counts only — the spans come from getTrace().
  for (const t of listTraces(256)) {
    if (runner.remaining() <= 0) break;
    runner.checkDeadline("scan trace ring");
    const rec = getTrace(t.id);
    if (!rec) continue;
    const drafts: RagChunk[] = [];
    for (const span of rec.spans) {
      if (span.name !== "tool") continue;
      const chunk = await runner.bounded(
        "build trace chunks",
        () => traceSpanToChunk(span, t.id, namespace),
        runner.runTimeoutMs,
      );
      if (chunk) drafts.push(chunk);
    }
    if (drafts.length === 0) continue;
    stats.scanned += drafts.length;
    const res = await runner.emit(drafts);
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    if (res.failed > 0) stats.errors.push(`trace ${rec.id.slice(0, 8)}: ${res.failed} chunks failed`);
    await runner.progress("trace", stats);
  }
  return stats;
}

export async function runCatalogSource(runner: Runner): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const namespace = runner.record.namespace;
  let rows: Array<{ provider: string; models: string[] }>;
  try {
    rows = runner.opts.catalogRows
      ? await runner.bounded(
        "list catalog providers",
        () => runner.opts.catalogRows!(),
        runner.readTimeoutMs,
      )
      : await defaultCatalogRows(runner);
  } catch (e) {
    if (isBackfillDeadlineError(e)) throw e;
    stats.errors.push(`catalog list failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    return stats;
  }
  let drafts: RagChunk[] = [];
  const flushDrafts = async () => {
    if (drafts.length === 0) return;
    const batch = drafts;
    drafts = [];
    const res = await runner.emit(batch);
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    if (res.failed > 0) stats.errors.push(`${res.failed} catalog chunks failed to index`);
    await runner.progress("catalog", stats);
  };
  for (const row of rows) {
    if (runner.remaining() <= 0) break;
    runner.checkDeadline("build catalog chunks");
    stats.scanned++;
    drafts.push(await runner.bounded("build catalog chunks", () => buildChunkDraft({
      kind: "doc",
      namespace,
      text: `catalog provider ${row.provider} — models (${row.models.length}): ${row.models.slice(0, 40).join(", ")}`,
      doc: `catalog:${row.provider}`,
      source: `catalog:${row.provider}`,
      links: {},
      meta: { provider: row.provider, modelCount: row.models.length },
    }), runner.runTimeoutMs));
    if (drafts.length >= Math.min(64, runner.remaining())) await flushDrafts();
  }
  await flushDrafts();
  return stats;
}

export async function runSkillsSource(runner: Runner): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const namespace = runner.record.namespace;
  let records: ToolSkillRecord[];
  try {
    records = runner.opts.skillRecords
      ? await runner.bounded(
        "list tool skill records",
        () => runner.opts.skillRecords!(),
        runner.readTimeoutMs,
      )
      : await defaultSkillRecords(runner);
  } catch (e) {
    if (isBackfillDeadlineError(e)) throw e;
    stats.errors.push(`skills list failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    return stats;
  }
  let drafts: RagChunk[] = [];
  const flushDrafts = async () => {
    if (drafts.length === 0) return;
    const batch = drafts;
    drafts = [];
    const res = await runner.emit(batch);
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    if (res.failed > 0) stats.errors.push(`${res.failed} skill chunks failed to index`);
    await runner.progress("skills", stats);
  };
  for (const rec of records) {
    if (runner.remaining() <= 0) break;
    runner.checkDeadline("build skill chunks");
    stats.scanned++;
    const total = Math.max(1, rec.calls);
    const okRate = ((rec.calls - rec.errors) / total * 100).toFixed(1);
    drafts.push(await runner.bounded("build skill chunks", () => buildChunkDraft({
      kind: "doc",
      namespace,
      text: `tool skill ${rec.tool} — ${rec.calls} calls, ${rec.errors} errors (${okRate}% ok), ${rec.repairs} repairs` +
        (rec.last_error ? `, last error: ${rec.last_error.slice(0, 200)}` : ""),
      doc: `skill:${rec.tool}`,
      source: `skill:${rec.tool}`,
      links: {},
      meta: { tool: rec.tool, calls: rec.calls, errors: rec.errors },
    }), runner.runTimeoutMs));
    if (drafts.length >= Math.min(64, runner.remaining())) await flushDrafts();
  }
  await flushDrafts();
  return stats;
}
