// Trace sink (Packet 3): subscribe to trace.ts span ends and index
// SAMPLED, CAPPED span summaries into the rag-trace collection.
//
// What is indexed, and what deliberately is NOT:
//   - Only spans named "tool" (one per direct tool execution via
//     runTracedTool): tool name, outcome, duration, and a 200-char sketch
//     of the arguments + result. Chat-loop tool calls are NOT wrapped in
//     "tool" spans — those are indexed by the executeToolCalls hook
//     instead, with their full result text; the sink covers direct
//     /v1/tools/execute + rag HTTP executions.
//   - Full 32 KB io bodies are NEVER stored (Change Map D7). Sketches are
//     secret-scrubbed (Packet 1 scrubSecrets) and hard-capped.
//   - Sampling is deterministic per span id (FNV-1a hash): the same span
//     always decides the same way, and a rate of 0.25 samples roughly a
//     quarter of spans. Default rate 0.25, default namespace "shared":
//     spans carry no tenant, so trace summaries land in the
//     single-tenant-shared namespace (D1) — the operator doc states this.
//
// The sink enqueues on the shared ingester (fire-and-forget, never throws)
// and is drained by the shared auto-flush. Started once from
// registerRagRoutes() at server startup; start/stop are idempotent.

import { buildChunkDraft, type RagChunk } from "./rag-schema.ts";
import { ingestRagDrafts, scrubSecrets } from "./rag-ingest.ts";
import { subscribe, type SpanRec } from "../trace.ts";

/** Fraction of tool spans indexed (deterministic per span id). */
export const TRACE_SINK_SAMPLE_RATE = 0.25;
/** Chars kept per sketch (args / result). */
export const TRACE_SKETCH_CHARS = 200;
/** Hard cap on the whole summary text. */
export const TRACE_SUMMARY_MAX_CHARS = 600;
/** Namespace trace summaries land in: spans carry no tenant (see header). */
export const TRACE_SINK_NAMESPACE = "shared";

export interface TraceSummary {
  text: string;
  tool: string;
  success: boolean;
  durationMs: number;
}

export interface RagTraceSinkStats {
  seen: number;
  sampled: number;
  enqueued: number;
  dropped: number;
}

export interface RagTraceSinkOptions {
  namespace?: string;
  /** 0..1, default TRACE_SINK_SAMPLE_RATE. 1 indexes every tool span. */
  sampleRate?: number;
}

function fnv1a(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic sampling: hash the span id into [0,1) and keep it when
 *  below the rate. Stable per id; roughly `rate` of a large id set. */
export function shouldSampleTraceSpan(spanId: string, rate: number): boolean {
  if (!(rate > 0)) return false;
  if (rate >= 1) return true;
  return (fnv1a(spanId) % 1000) / 1000 < rate;
}

function sketch(raw: string | undefined): string {
  if (!raw) return "(none captured)";
  const scrubbed = scrubSecrets(raw);
  if (scrubbed.length <= TRACE_SKETCH_CHARS) return scrubbed;
  return scrubbed.slice(0, TRACE_SKETCH_CHARS) + "…";
}

/** Build the capped summary for one ended span, or null when the span is
 *  not a trace-indexable tool span. Never throws; never returns io bodies. */
export function buildTraceSummary(
  span: SpanRec,
  traceId: string,
): TraceSummary | null {
  if (!span || span.name !== "tool") return null;
  const tool = typeof span.attrs?.name === "string" && span.attrs.name
    ? span.attrs.name
    : "unknown";
  const success = span.status !== "error";
  const durationMs = span.end !== null && typeof span.end === "number"
    ? Math.max(0, Math.round(span.end - span.start))
    : (typeof span.attrs?.ms === "number" ? Math.max(0, Math.round(span.attrs.ms)) : 0);
  const code = typeof span.attrs?.code === "string" ? span.attrs.code : "";
  const text = [
    `trace ${traceId.slice(0, 12)} tool ${tool} ${success ? "ok" : "failed"}${code ? ` (${code})` : ""} ${durationMs}ms`,
    `args: ${sketch(span.io?.request)}`,
    `result: ${sketch(span.io?.response)}`,
  ].join("\n").slice(0, TRACE_SUMMARY_MAX_CHARS);
  return { text, tool, success, durationMs };
}

async function buildTraceChunk(
  summary: TraceSummary,
  span: SpanRec,
  traceId: string,
  namespace: string,
): Promise<RagChunk> {
  const toolCallId = typeof span.attrs?.id === "string" ? span.attrs.id : undefined;
  return await buildChunkDraft({
    kind: "trace",
    namespace,
    text: summary.text,
    doc: traceId,
    source: `trace:${traceId}`,
    links: {
      ...(toolCallId ? { toolCallId } : {}),
    },
    meta: {
      tool: summary.tool,
      success: summary.success,
      durationMs: summary.durationMs,
      span: span.name,
    },
    at: span.end ?? span.start,
  });
}

/** Build the trace chunk for one ended tool span, or null when the span
 *  is not trace-indexable. Shared by the live sink and the backfill job
 *  (which snapshots the in-memory trace ring). */
export async function traceSpanToChunk(
  span: SpanRec,
  traceId: string,
  namespace: string,
): Promise<RagChunk | null> {
  const summary = buildTraceSummary(span, traceId);
  if (!summary) return null;
  return await buildTraceChunk(summary, span, traceId, namespace);
}

const stats: RagTraceSinkStats = { seen: 0, sampled: 0, enqueued: 0, dropped: 0 };
let unsubscribe: (() => void) | null = null;
let activeNamespace = TRACE_SINK_NAMESPACE;
let activeRate = TRACE_SINK_SAMPLE_RATE;

/** Subscribe to span ends and index sampled tool-span summaries.
 *  Idempotent: a second start while running is a no-op (returns the same
 *  stop function shape). Never throws. */
export function startRagTraceSink(
  opts: RagTraceSinkOptions = {},
): () => void {
  if (unsubscribe) return stopRagTraceSink;
  activeNamespace = opts.namespace?.trim() || TRACE_SINK_NAMESPACE;
  activeRate = typeof opts.sampleRate === "number"
    ? Math.max(0, Math.min(1, opts.sampleRate))
    : TRACE_SINK_SAMPLE_RATE;
  unsubscribe = subscribe((event) => {
    try {
      if (event.type !== "end") return;
      const span = event.span;
      if (!span || span.name !== "tool") return;
      stats.seen++;
      if (!shouldSampleTraceSpan(span.id, activeRate)) return;
      stats.sampled++;
      const summary = buildTraceSummary(span, event.trace);
      if (!summary) return;
      void buildTraceChunk(summary, span, event.trace, activeNamespace)
        .then((chunk) => {
          ingestRagDrafts([chunk]);
          stats.enqueued++;
        })
        .catch(() => {
          stats.dropped++;
        });
    } catch {
      stats.dropped++;
    }
  });
  return stopRagTraceSink;
}

export function stopRagTraceSink(): () => void {
  if (unsubscribe) {
    try {
      unsubscribe();
    } catch {
      // Unsubscribing must never throw.
    }
    unsubscribe = null;
  }
  return stopRagTraceSink;
}

export function ragTraceSinkStats(): RagTraceSinkStats {
  return { ...stats };
}
