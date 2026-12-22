// Chat + tool-call ingestion for the multi-signal RAG index (Packet 1).
// Fire-and-forget: hooks enqueue synchronously and never throw; a
// background batcher embeds via the shared chain and writes per-kind
// collections. One chat chunk per message; one tool chunk per call,
// always with its result. Secrets are scrubbed; RAG output is never
// indexed (loop guard).

import {
  collectionForKind,
  validateScope,
  type RagChunk,
} from "./rag-schema.ts";
import {
  buildChatChunks,
  buildToolChunks,
  type ChatMessageInput,
  type ChatTurnInput,
  type ToolCallIngestInput,
  type ToolCallInput,
  type ToolResultInput,
} from "./rag-chunk-build.ts";
export {
  buildChatChunks,
  buildToolChunk,
  buildToolChunks,
  scrubSecrets,
  type ChatMessageInput,
  type ChatTurnInput,
  type ToolCallIngestInput,
  type ToolCallInput,
  type ToolResultInput,
} from "./rag-chunk-build.ts";
import { listChunkIdsScoped, MAX_CHUNKS, putRagChunk } from "./rag.ts";
import {
  isBackfillDeadlineError,
  isBackfillTimeoutError,
  throwIfAborted,
  withBackfillDeadline,
} from "./rag-backfill-deadline.ts";
import { embedTexts } from "./vector.ts";
import { quantize } from "./vec.ts";
import type { ToolCaps, ToolContext } from "./types.ts";

// --- fire-and-forget queue / batcher ----------------------------------------

export interface EmbedFn {
  (texts: string[]): Promise<{ vectors: Float32Array[]; model: string }>;
}

export interface RagIngestStats {
  queued: number;
  indexed: number;
  dropped: number;
  duplicatesSkipped: number;
  failed: number;
}

export interface RagIngesterOptions {
  /** Defaults to the shared embedTexts chain. */
  embed?: EmbedFn;
  /** Per-collection ceiling, checked BEFORE embedding (default 5000). */
  maxChunksPerCollection?: number;
  /** Texts per embed call (default 64). */
  batchSize?: number;
  /** Max jobs waiting in the queue (default 5000). Beyond it, new jobs
   *  are dropped (counted) instead of growing memory without bound —
   *  the queue is drained by flush(), and in a long test process nothing
   *  drains the shared ingester, so the bound is load-bearing. */
  maxQueued?: number;
  /** Writer caps: the KV handle is the durable part; without it writes
   *  land in the in-isolate MEM map search can never see. Per-chunk
   *  namespaces still come from chunk scope, never from caps. */
  caps?: ToolCaps;
  /** Cache existing chunk ids per collection across flushes (backfill
   *  jobs): otherwise every per-run/per-file flush re-lists up to 5000
   *  stored chunks just to dedupe. Off for the shared ingester, whose
   *  cache could go stale across other writers/deletes. */
  cacheExisting?: boolean;
  /** Job deadline: flush checks/races it between list, embed, and
   *  write batches so expired work stops instead of writing late. */
  signal?: AbortSignal;
  /** Per-operation budget for list/embed/write steps inside flush
   *  (backfill jobs). Without it those steps raced only the job signal:
   *  one hung embed/list/write froze the job with progress frozen
   *  (Dec 13 stall). A timed-out step fails its batch, never the job. */
  opTimeoutMs?: number;
  /** Hard in-flight bound: drafts held by one flush window (default
   *  128). Flush used to splice the whole queue and accumulate every
   *  draft + embedded copy before writing — unbounded on a 512 MB
   *  host that already OOM-restarted under backfill + embedder. */
  maxInFlightDrafts?: number;
  /** In-flight bound by estimated draft bytes (default 8 MiB), and
   *  the queue-wide cap on estimated queued bytes (default 16 MiB):
   *  one huge tool result must not sneak past the count bound. */
  maxInFlightBytes?: number;
  /** Max estimated text bytes per embed call (default 256 KiB),
   *  applied on top of batchSize count. */
  maxEmbedBytes?: number;
}

export interface RagIngester {
  ingestChatTurn(input: unknown): void;
  ingestToolCall(input: unknown): void;
  /** Enqueue pre-built chunk drafts (code/docs, Packet 2) for the SAME
   *  batcher: same ceiling check, same embed chain, same writer. Drafts
   *  are embedded at write time, so callers never embed twice. */
  ingestDrafts(drafts: RagChunk[]): void;
  flush(): Promise<RagIngestStats>;
  /** Abandon a flush the caller already timed out on: the next
   *  flush() starts fresh instead of returning the same hung
   *  promise forever (Dec 13 hang — one poisoned flush singleton
   *  froze every later emit). The detached flush's totals are
   *  discarded; queued jobs not yet windowed stay queued. */
  abandonFlush(): void;
  stats(): RagIngestStats;
  startAutoFlush(intervalMs: number): void;
  stop(): void;
}

interface QueuedJob {
  type: "chat" | "tool" | "drafts";
  input?: ChatTurnInput | ToolCallIngestInput;
  drafts?: RagChunk[];
  /** Estimated drafts/bytes this job will build — queue and flush
   *  windows are capped on these, not just job count. */
  estDrafts: number;
  estBytes: number;
}

const zeroStats = (): RagIngestStats => ({
  queued: 0,
  indexed: 0,
  dropped: 0,
  duplicatesSkipped: 0,
  failed: 0,
});

export function createRagIngester(
  options: RagIngesterOptions = {},
): RagIngester {
  const embed: EmbedFn = options.embed ?? embedTexts;
  const maxChunks = options.maxChunksPerCollection ?? MAX_CHUNKS;
  const batchSize = options.batchSize ?? 64;
  const maxQueued = options.maxQueued ?? 5000;
  const maxInFlightDrafts = Math.max(1, options.maxInFlightDrafts ?? 128);
  const maxInFlightBytes = Math.max(1024, options.maxInFlightBytes ?? 8 * 1024 * 1024);
  const maxEmbedBytes = Math.max(1024, options.maxEmbedBytes ?? 256 * 1024);
  const queue: QueuedJob[] = [];
  let queuedDrafts = 0;
  let queuedBytes = 0;
  const existingCache = new Map<string, { ids: Set<string>; count: number }>();
  const totals = zeroStats();
  let timer: ReturnType<typeof setInterval> | undefined;
  let flushing: Promise<RagIngestStats> | null = null;
  let flushGeneration = 0;

  const bounded = async <T>(label: string, op: () => Promise<T>): Promise<T> =>
    options.signal
      ? await withBackfillDeadline(options.signal, label, op, options.opTimeoutMs)
      : await op();
  const ctxFor = (namespace: string): ToolContext => ({
    signal: options.signal ?? AbortSignal.timeout(30_000),
    now: Date.now(),
    deadlineMs: 30_000,
    locals: {},
    // KV handle from options.caps only; without it, MEM. Shared caps
    // are never consulted here (setRagIngestCaps recreates that one).
    caps: {
      namespace,
      ...(options.caps?.kv ? { kv: options.caps.kv } : {}),
    },
  });

  function enqueue(job: QueuedJob): void {
    if (
      queue.length >= maxQueued ||
      queuedDrafts + job.estDrafts > maxInFlightDrafts * 4 ||
      queuedBytes + job.estBytes > maxInFlightBytes * 2
    ) {
      totals.dropped += Math.max(1, job.estDrafts);
      return;
    }
    queue.push(job);
    queuedDrafts += job.estDrafts;
    queuedBytes += job.estBytes;
  }

  const ingester: RagIngester = {
    ingestChatTurn(input: unknown): void {
      try {
        if (!input || typeof input !== "object") {
          totals.dropped++;
          return;
        }
        const t = input as Partial<ChatTurnInput>;
        validateScope({ namespace: t.namespace });
        if (typeof t.runId !== "string" || !t.runId) {
          totals.dropped++;
          return;
        }
        if (!Array.isArray(t.messages)) {
          totals.dropped++;
          return;
        }
        enqueue({
          type: "chat",
          input: t as ChatTurnInput,
          estDrafts: (t.messages as unknown[]).length,
          estBytes: (t.messages as ChatMessageInput[]).reduce(
            (n, m) => n + (typeof m?.content === "string" ? m.content.length * 2 : 512),
            0,
          ),
        });
      } catch {
        totals.dropped++;
      }
    },

    ingestToolCall(input: unknown): void {
      try {
        if (!input || typeof input !== "object") {
          totals.dropped++;
          return;
        }
        const t = input as Partial<ToolCallIngestInput>;
        validateScope({ namespace: t.namespace });
        if (typeof t.runId !== "string" || !t.runId) {
          totals.dropped++;
          return;
        }
        if (
          !t.call || typeof t.call !== "object" ||
          typeof (t.call as ToolCallInput).name !== "string" ||
          !(t.call as ToolCallInput).name
        ) {
          totals.dropped++;
          return;
        }
        if (!t.result || typeof t.result !== "object") {
          totals.dropped++;
          return;
        }
        enqueue({
          type: "tool",
          input: t as ToolCallIngestInput,
          // Long results split into ~1.6k pieces (rag-chunk-build).
          estDrafts: Math.max(
            1,
            Math.ceil(((t.result as ToolResultInput)?.text?.length ?? 0) / 1400),
          ),
          estBytes: ((t.result as ToolResultInput)?.text?.length ?? 0) * 2 + 1024,
        });
      } catch {
        totals.dropped++;
      }
    },

    ingestDrafts(drafts: RagChunk[]): void {
      if (!Array.isArray(drafts) || drafts.length === 0) return;
      const kept: RagChunk[] = [];
      for (const d of drafts) {
        try {
          if (!d || typeof d !== "object") throw new Error("bad draft");
          validateScope(d.scope);
          if (typeof d.text !== "string" || !d.text.trim()) {
            throw new Error("draft text is required");
          }
          collectionForKind(d.kind);
          kept.push(d);
        } catch {
          totals.dropped++;
        }
      }
      // Split oversized draft sets so no single job can blow the
      // in-flight window; overflow past the queue caps drops counted.
      for (let i = 0; i < kept.length; i += 64) {
        const slice = kept.slice(i, i + 64);
        enqueue({
          type: "drafts",
          drafts: slice,
          estDrafts: slice.length,
          estBytes: slice.reduce((n, d) => n + d.text.length * 2 + 512, 0),
        });
      }
    },

    abandonFlush(): void {
      flushGeneration++;
      flushing = null;
    },

    async flush(): Promise<RagIngestStats> {
      if (flushing) return flushing;
      const generation = flushGeneration;
      flushing = (async (): Promise<RagIngestStats> => {
       const total = zeroStats();
       // Bounded windows end-to-end: never splice the whole queue or
       // accumulate every draft + embedded copy before writing. One
       // window (<= maxInFlightDrafts / maxInFlightBytes estimated)
       // is built, grouped, embedded batch-by-batch and written
       // batch-by-batch, then released before the next window.
       while (queue.length > 0) {
        const result = zeroStats();
        const jobs: QueuedJob[] = [];
        let winDrafts = 0;
        let winBytes = 0;
        while (queue.length > 0) {
          const next = queue[0];
          if (
            jobs.length > 0 &&
            (winDrafts + next.estDrafts > maxInFlightDrafts ||
              winBytes + next.estBytes > maxInFlightBytes)
          ) break;
          jobs.push(queue.shift()!);
          winDrafts += next.estDrafts;
          winBytes += next.estBytes;
          queuedDrafts -= next.estDrafts;
          queuedBytes -= next.estBytes;
        }
        const drafts: RagChunk[] = [];
        for (const job of jobs) {
          try {
            if (job.type === "drafts") {
              drafts.push(...(job.drafts ?? []));
            } else if (job.type === "chat") {
              drafts.push(
                ...await bounded("build ingest chat chunks", () =>
                  buildChatChunks(job.input as ChatTurnInput)),
              );
            } else {
              const chunks = await bounded("build ingest tool chunks", () =>
                buildToolChunks(job.input as ToolCallIngestInput));
              if (chunks.length) drafts.push(...chunks);
              else result.dropped++;
            }
          } catch {
            result.dropped++;
          }
          // Release the job's inputs before building the next one.
          job.input = undefined;
          job.drafts = undefined;
        }
        jobs.length = 0;
        const groups = new Map<
          string,
          { namespace: string; coll: string; chunks: RagChunk[] }
        >();
        for (const d of drafts) {
          const key = `${d.scope.namespace}\0${d.coll}`;
          const g = groups.get(key) ??
            { namespace: d.scope.namespace, coll: d.coll, chunks: [] };
          g.chunks.push(d);
          groups.set(key, g);
        }
        drafts.length = 0;
        for (const { namespace, coll, chunks } of groups.values()) {
          const ctx = ctxFor(namespace);
          const cacheKey = `${namespace}\n${coll}`;
          let cached = options.cacheExisting
            ? existingCache.get(cacheKey)
            : undefined;
          if (!cached) {
            try {
              // Ids only, paged: never download chunk payloads to dedupe.
              cached = await bounded(
                `list existing ${coll} chunk ids`,
                () => listChunkIdsScoped(ctx, coll, namespace),
              );
            } catch (e) {
              if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
              result.failed += chunks.length;
              continue;
            }
            if (options.cacheExisting) {
              // Bound the cache itself: ids for a few collections, not
              // every collection the process ever touched.
              if (existingCache.size >= 8) {
                const oldest = existingCache.keys().next().value;
                if (oldest !== undefined) existingCache.delete(oldest);
              }
              existingCache.set(cacheKey, cached);
            }
          }
          const freshIds = new Set<string>();
          const fresh: RagChunk[] = [];
          for (const d of chunks) {
            if (cached.ids.has(d.id) || freshIds.has(d.id)) {
              result.duplicatesSkipped++;
            } else {
              freshIds.add(d.id);
              fresh.push(d);
            }
          }
          chunks.length = 0;
          // Ceiling is checked BEFORE embedding: overflow is dropped,
          // never partially embedded or written.
          const room = Math.max(0, maxChunks - cached.count);
          const fitting = fresh.slice(0, room);
          result.dropped += fresh.length - fitting.length;
          fresh.length = 0;
          if (fitting.length === 0) continue;
          // Embed one bounded batch (count AND bytes), write it, then
          // release it before embedding the next — embedded copies
          // never accumulate across the group.
          let i = 0;
          while (i < fitting.length) {
            let end = i;
            let bytes = 0;
            while (end < fitting.length && end - i < batchSize) {
              const b = fitting[end].text.length * 2 + 512;
              if (end > i && bytes + b > maxEmbedBytes) break;
              bytes += b;
              end++;
            }
            const batch = fitting.slice(i, end);
            i = end;
            let ready: RagChunk[];
            try {
              const { vectors, model } = await bounded(
                "embed backfill chunks",
                () => embed(batch.map((d) => d.text)),
              );
              if (
                !Array.isArray(vectors) || vectors.length !== batch.length
              ) {
                throw new Error(
                  "embedder returned the wrong number of vectors",
                );
              }
              ready = batch.map((d, j) => ({
                ...d,
                vec: quantize(vectors[j]),
                embed_model: model,
                dims: vectors[j].length,
              }));
            } catch (e) {
              if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
              // Embedder failure: this batch fails, later batches in
              // the window still get their chance (stall fix).
              result.failed += batch.length;
              continue;
            }
            let writeIdx = 0;
            const writeOne = async (): Promise<void> => {
              while (writeIdx < ready.length) {
                const chunk = ready[writeIdx++];
                try {
                  if (options.signal) throwIfAborted(options.signal, "write backfill chunks");
                  await bounded("write backfill chunks", () => putRagChunk(ctx, chunk));
                  result.indexed++;
                  if (options.cacheExisting) {
                    cached.ids.add(chunk.id);
                    cached.count++;
                  }
                } catch (e) {
                  if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
                  result.failed++;
                }
              }
            };
            await Promise.all(
              Array.from({ length: Math.min(8, ready.length) }, writeOne),
            );
            ready.length = 0;
          }
          fitting.length = 0;
        }
        groups.clear();
        // An abandoned flush (caller timed out, generation bumped)
        // must not merge its late totals over the fresh flush's.
        if (generation === flushGeneration) {
          totals.indexed += result.indexed;
          totals.dropped += result.dropped;
          totals.duplicatesSkipped += result.duplicatesSkipped;
          totals.failed += result.failed;
        }
        total.indexed += result.indexed;
        total.dropped += result.dropped;
        total.duplicatesSkipped += result.duplicatesSkipped;
        total.failed += result.failed;
       }
        total.queued = queue.length;
        return total;
      })();
      const mine = flushing;
      try {
        return await mine;
      } finally {
        if (flushing === mine) flushing = null;
      }
    },

    stats(): RagIngestStats {
      return { ...totals, queued: queue.length };
    },

    startAutoFlush(intervalMs: number): void {
      ingester.stop();
      timer = setInterval(() => {
        void ingester.flush().catch(() => {});
      }, Math.max(100, intervalMs));
    },

    stop(): void {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
  return ingester;
}

// --- module-level hooks (Packet 3 wiring) -----------------------------------
// Shared ingester starts on MEM; setRagIngestCaps() at startup recreates
// it on durable KV so hook-indexed chunks are visible to search.
// Created lazily: at module scope, rag.ts may still be mid-evaluation in a
// circular import, leaving MAX_CHUNKS in its temporal dead zone. Deferring
// construction to the first call avoids the race entirely.
let sharedIngester: RagIngester | null = null;
let sharedIngesterCaps: ToolCaps | null | undefined;
function sharedIngesterNow(): RagIngester {
  if (!sharedIngester) {
    sharedIngester = createRagIngester(sharedIngesterCaps === undefined ? {} : (sharedIngesterCaps ? { caps: sharedIngesterCaps } : {}));
  }
  return sharedIngester;
}

/** Point the shared ingester at durable KV (null = MEM, tests). Call at
 *  startup only; queued unflushed batches in the old one are dropped. */
export function setRagIngestCaps(caps: ToolCaps | null): void {
  sharedIngesterCaps = caps;
  sharedIngester = createRagIngester(caps ? { caps } : {});
}



/** Enqueue one chat turn for indexing. Fire-and-forget: returns void
 *  synchronously, never throws. Packet 3 calls this from checkpointTurn()
 *  with the turn's messages (RunCheckpoint.messages, incl. role:"tool"
 *  results) and the conversation owner's hash. */
let promptFlushTimer: ReturnType<typeof setTimeout> | undefined;
/** Flush ~1.5s after enqueue, not only on the 30s interval: deploys
 *  restart the app about every minute and the in-memory queue was
 *  lost before the interval fired (Dec 15: ~1 remote embed call). */
function schedulePromptFlush(): void {
  if (promptFlushTimer !== undefined) return;
  promptFlushTimer = setTimeout(() => {
    promptFlushTimer = undefined;
    void sharedIngesterNow().flush().catch(() => {});
  }, 1500);
  (promptFlushTimer as unknown as { unref?: () => void }).unref?.();
}

export function ingestChatTurn(input: ChatTurnInput): void {
  sharedIngesterNow().ingestChatTurn(input);
  schedulePromptFlush();
}

/** Enqueue one tool call + result for indexing as a single unit.
 *  Fire-and-forget: returns void synchronously, never throws. Packet 3
 *  calls this from executeToolCalls() with the call and its result
 *  (result text via toolResultContent(), 64 KiB cap). */
export function ingestToolCall(input: ToolCallIngestInput): void {
  sharedIngesterNow().ingestToolCall(input);
  schedulePromptFlush();
}

export function ragIngestStats(): RagIngestStats {
  return sharedIngesterNow().stats();
}

/** Flush the shared ingester (for tests and for Packet 3's wiring). */
export function flushRagIngest(): Promise<RagIngestStats> {
  return sharedIngesterNow().flush();
}

/** Enqueue pre-built chunk drafts (code/docs/trace, Packet 2/3) on the
 *  shared ingester. Fire-and-forget: returns void synchronously, never
 *  throws. Packet 3's trace sink calls this. */
export function ingestRagDrafts(drafts: RagChunk[]): void {
  try {
    sharedIngesterNow().ingestDrafts(drafts);
    schedulePromptFlush();
  } catch {
    // ingestDrafts itself never throws; this is belt-and-braces so a
    // background sink can never break a request.
  }
}

// --- shared-ingester auto-flush driver (Packet 3) ---------------------------
// Single unref'd interval draining the hook queue; idempotent.

const DEFAULT_AUTO_FLUSH_MS = 30_000;
let autoFlushTimer: ReturnType<typeof setInterval> | undefined;

export function ensureRagAutoFlush(intervalMs: number = DEFAULT_AUTO_FLUSH_MS): void {
  if (autoFlushTimer !== undefined) return;
  autoFlushTimer = setInterval(() => {
    void sharedIngesterNow().flush().catch(() => {});
  }, Math.max(1000, intervalMs));
  try {
    // Unref so the driver never holds the process (or a test run) open.
    (Deno as unknown as { unrefTimer?: (id: number) => void }).unrefTimer?.(
      autoFlushTimer as unknown as number,
    );
  } catch {
    // unrefTimer is best-effort; a ref'd 30s timer is harmless in prod.
  }
}

export function stopRagAutoFlush(): void {
  if (autoFlushTimer !== undefined) {
    clearInterval(autoFlushTimer);
    autoFlushTimer = undefined;
  }
}
