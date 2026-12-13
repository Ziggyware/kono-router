// Chat + tool-call ingestion for the multi-signal RAG index (Packet 1).
//
// Fire-and-forget by design (D5): hooks enqueue synchronously and never
// throw; a background batcher embeds via the shared chain
// (toolbox/vector.ts embedTexts: remote → MiniLM → hash-384) and writes
// per-kind collections. Indexing failures NEVER fail a chat turn, a tool
// call, or a checkpoint save.
//
// Units (D3): one chat chunk per message, carrying its neighbours; one tool
// chunk per call, ALWAYS with its result in the same unit. Secrets are
// scrubbed at index time (D6); RAG output is never indexed (loop guard).
//
// Packet 3 wires the module-level hooks into the pipeline:
//   ingestChatTurn({ runId, ownerHash, namespace, messages })
//     -> routes/chat/checkpoint-resume.ts checkpointTurn()
//   ingestToolCall({ namespace, runId, call, result })
//     -> tool-plane/execute.ts executeToolCalls()
// Both return void synchronously. Flush is explicit (flushRagIngest);
// callers that want background indexing drive it on their own timer.

import {
  buildChunkDraft,
  collectionForKind,
  isRagSourced,
  validateScope,
  type RagChunk,
} from "./rag-schema.ts";
import { listChunksScoped, MAX_CHUNKS, putRagChunk } from "./rag.ts";
import { embedTexts } from "./vector.ts";
import { quantize } from "./vec.ts";
import type { ToolCaps, ToolContext } from "./types.ts";

// --- secret scrub (D6) ------------------------------------------------------

const BEARER_TOKEN = /Bearer\s+[A-Za-z0-9._\-~+/=]+/gi;
const BARE_TOKEN =
  /(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|ghu_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})/g;
const SECRET_KEY_VALUE =
  /(["']?(?:api[_-]?key|apikey|password|passwd|pwd|secret|client[_-]?secret|access[_-]?key|private[_-]?key|auth(?:orization)?|token|session[_-]?id|cookie)["']?\s*[:=]\s*["']?)([^"'\s,}\]]+)(["']?)/gi;
const SECRET_KEY =
  /api[_-]?key|password|passwd|secret|token|auth|credential|private[_-]?key/i;

/** Scrub obvious secrets at index time, never storing them raw. Key NAMES
 *  are kept so the chunk stays readable; values become [REDACTED]. */
export function scrubSecrets(text: string): string {
  if (!text) return text;
  let out = text.replace(BEARER_TOKEN, "Bearer [REDACTED]");
  out = out.replace(BARE_TOKEN, "[REDACTED]");
  out = out.replace(
    SECRET_KEY_VALUE,
    (_m, prefix: string, value: string, suffix: string) => {
      if (value === "Bearer" || value === "[REDACTED]") return _m;
      return `${prefix}[REDACTED]${suffix}`;
    },
  );
  return out;
}

// --- inputs -----------------------------------------------------------------

export interface ChatMessageInput {
  role: string;
  content: unknown;
  origin?: string;
}

export interface ChatTurnInput {
  namespace: string;
  runId: string;
  ownerHash?: string;
  conversationId?: string;
  messages: ChatMessageInput[];
}

export interface ToolCallInput {
  id?: string;
  name: string;
  arguments?: unknown;
  round?: number;
}

export interface ToolResultInput {
  ok: boolean;
  text?: string;
  ms?: number;
  code?: string;
}

export interface ToolCallIngestInput {
  namespace: string;
  runId: string;
  ownerHash?: string;
  conversationId?: string;
  call: ToolCallInput;
  result: ToolResultInput;
}

// --- chat chunker -----------------------------------------------------------

/** One chunk per message, carrying prev/next neighbours, run + conversation
 *  links and the owner hash for audit. Empty messages and RAG output (loop
 *  guard) are skipped. */
export async function buildChatChunks(
  input: ChatTurnInput,
): Promise<RagChunk[]> {
  validateScope({ namespace: input.namespace });
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const kept: Array<{ index: number; role: string; content: string }> = [];
  for (const [index, m] of messages.entries()) {
    if (!m || typeof m !== "object") continue;
    const content = (m as ChatMessageInput).content;
    if (typeof content !== "string" || !content.trim()) continue;
    if (
      isRagSourced({ origin: (m as ChatMessageInput).origin, text: content })
    ) continue;
    kept.push({
      index,
      role: String((m as ChatMessageInput).role ?? "user"),
      content,
    });
  }
  const chunks: RagChunk[] = [];
  for (let i = 0; i < kept.length; i++) {
    const cur = kept[i];
    const prev = kept[i - 1];
    const next = kept[i + 1];
    chunks.push(await buildChunkDraft({
      kind: "chat",
      namespace: input.namespace,
      ownerHash: input.ownerHash,
      text: scrubSecrets(`${cur.role}: ${cur.content}`),
      doc: input.runId,
      source: `chat:${input.runId}`,
      ord: cur.index,
      links: {
        ...(input.conversationId
          ? { conversationId: input.conversationId }
          : {}),
        runId: input.runId,
        messageId: `${input.runId}:m${cur.index}`,
        ...(prev
          ? { prevMessageId: `${input.runId}:m${prev.index}` }
          : {}),
        ...(next
          ? { nextMessageId: `${input.runId}:m${next.index}` }
          : {}),
      },
    }));
  }
  return chunks;
}

// --- tool chunker -----------------------------------------------------------

/** Tool names whose results ARE RAG output — indexing them would feed the
 *  index its own output (loop guard, D5). */
const RAG_TOOL_NAMES = new Set([
  "rag_search",
  "rag_index",
  "rag_collections",
]);

/** Tool names whose arguments are never indexed verbatim (D6): any
 *  secret-shaped key or value in them is redacted, not just scrubbed. */
const SENSITIVE_TOOL_NAME =
  /api[_-]?key|secret|password|credential|token|auth/i;

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? "[REDACTED]" : redactValue(v);
    }
    return out;
  }
  if (typeof value === "string") {
    return scrubSecrets(value) === value ? value : "[REDACTED]";
  }
  return value;
}

function renderToolArgs(name: string, args: unknown): string {
  if (args === undefined) return "{}";
  try {
    return JSON.stringify(
      SENSITIVE_TOOL_NAME.test(name) ? redactValue(args) : args,
    );
  } catch {
    return String(args);
  }
}

function deriveErrorKind(
  result: ToolResultInput | undefined,
): string | undefined {
  if (!result) return undefined;
  if (typeof result.code === "string" && result.code.trim()) {
    return result.code.trim();
  }
  const text = typeof result.text === "string" ? result.text : "";
  if (/timed? ?out/i.test(text)) return "TIMEOUT";
  if (/not found/i.test(text)) return "NOT_FOUND";
  if (/unauthori[sz]ed|forbidden|permission denied/i.test(text)) {
    return "AUTH";
  }
  return undefined;
}

/** One chunk per tool call, ALWAYS with its result in the same unit (D3):
 *  call name + arguments + result text + outcome (success/failure,
 *  durationMs, errorKind). Returns null for RAG tools (loop guard). */
export async function buildToolChunk(
  input: ToolCallIngestInput,
): Promise<RagChunk | null> {
  validateScope({ namespace: input.namespace });
  const call = input.call;
  const result = input.result;
  if (
    !call || typeof call !== "object" || typeof call.name !== "string" ||
    !call.name
  ) return null;
  if (RAG_TOOL_NAMES.has(call.name) || call.name.startsWith("rag_")) {
    return null;
  }
  if (
    isRagSourced({
      text: typeof result?.text === "string" ? result.text : "",
    })
  ) return null;
  const name = call.name;
  const round = typeof call.round === "number" ? call.round : undefined;
  const ok = result?.ok === true;
  const ms = typeof result?.ms === "number" ? result.ms : 0;
  const errorKind = ok ? undefined : deriveErrorKind(result);
  const text = scrubSecrets(
    `tool ${name}${round !== undefined ? ` (round ${round})` : ""}\n` +
      `args: ${renderToolArgs(name, call.arguments)}\n` +
      `result (${ok ? "ok" : "failed"}, ${ms}ms${
        errorKind ? `, ${errorKind}` : ""
      }):\n` +
      `${typeof result?.text === "string" ? result.text : ""}`,
  );
  return await buildChunkDraft({
    kind: "tool",
    namespace: input.namespace,
    ownerHash: input.ownerHash,
    text,
    doc: input.runId,
    source: `tool:${name}`,
    ord: round ?? 0,
    links: {
      ...(input.conversationId
        ? { conversationId: input.conversationId }
        : {}),
      runId: input.runId,
      toolCallId: call.id ??
        `${input.runId}:${name}${round !== undefined ? `:r${round}` : ""}`,
    },
    meta: {
      tool: name,
      success: ok,
      durationMs: ms,
      ...(round !== undefined ? { round } : {}),
      ...(errorKind ? { errorKind } : {}),
    },
  });
}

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
  /** Capabilities for the writer (default: none). The ONLY durable part
   *  an ingester needs is the KV handle: without it the store facade
   *  falls back to the in-isolate MEM map, which the search path (which
   *  always goes through toolCaps, i.e. the durable KV) can never see.
   *  Packet 3 fix, proven by the HTTP backfill test: a backfill job's
   *  chunks landed in MEM and were invisible to search. Per-chunk
   *  namespaces still come from the chunk scope, never from caps. */
  caps?: ToolCaps;
}

export interface RagIngester {
  ingestChatTurn(input: unknown): void;
  ingestToolCall(input: unknown): void;
  /** Enqueue pre-built chunk drafts (code/docs, Packet 2) for the SAME
   *  batcher: same ceiling check, same embed chain, same writer. Drafts
   *  are embedded at write time, so callers never embed twice. */
  ingestDrafts(drafts: RagChunk[]): void;
  flush(): Promise<RagIngestStats>;
  stats(): RagIngestStats;
  startAutoFlush(intervalMs: number): void;
  stop(): void;
}

interface QueuedJob {
  type: "chat" | "tool" | "drafts";
  input?: ChatTurnInput | ToolCallIngestInput;
  drafts?: RagChunk[];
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
  const queue: QueuedJob[] = [];
  const totals = zeroStats();
  let timer: ReturnType<typeof setInterval> | undefined;
  let flushing: Promise<RagIngestStats> | null = null;

  const ctxFor = (namespace: string): ToolContext => ({
    signal: AbortSignal.timeout(30_000),
    now: Date.now(),
    deadlineMs: 30_000,
    locals: {},
    // The KV handle comes from options.caps when given; without it the
    // writer falls back to the in-isolate MEM map. NOTE: the module-level
    // shared caps are NOT consulted here — only the shared ingester gets
    // them, via setRagIngestCaps() recreating it. A per-job ingester
    // created without caps must stay on MEM, or unit tests (and any
    // caller that never asked for KV) would silently write to the
    // server's durable store.
    caps: {
      namespace,
      ...(options.caps?.kv ? { kv: options.caps.kv } : {}),
    },
  });

  function enqueue(job: QueuedJob): void {
    if (queue.length >= maxQueued) {
      totals.dropped++;
      return;
    }
    queue.push(job);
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
        enqueue({ type: "chat", input: t as ChatTurnInput });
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
        enqueue({ type: "tool", input: t as ToolCallIngestInput });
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
      if (kept.length > 0) enqueue({ type: "drafts", drafts: kept });
    },

    async flush(): Promise<RagIngestStats> {
      if (flushing) return flushing;
      flushing = (async (): Promise<RagIngestStats> => {
        const result = zeroStats();
        const jobs = queue.splice(0, queue.length);
        if (jobs.length === 0) return result;
        // Build drafts (content-addressed ids). A job that fails to build,
        // or yields nothing, is dropped — never retried, never thrown.
        const drafts: RagChunk[] = [];
        for (const job of jobs) {
          try {
            if (job.type === "drafts") {
              drafts.push(...(job.drafts ?? []));
            } else if (job.type === "chat") {
              drafts.push(
                ...await buildChatChunks(job.input as ChatTurnInput),
              );
            } else {
              const chunk = await buildToolChunk(
                job.input as ToolCallIngestInput,
              );
              if (chunk) drafts.push(chunk);
              else result.dropped++;
            }
          } catch {
            result.dropped++;
          }
        }
        // Group by (namespace, collection): ceiling and dedup are per
        // collection, and the store is tenant-prefixed per namespace.
        const groups = new Map<
          string,
          { namespace: string; coll: string; chunks: RagChunk[] }
        >();
        for (const d of drafts) {
          const key = `${d.scope.namespace} ${d.coll}`;
          const g = groups.get(key) ??
            { namespace: d.scope.namespace, coll: d.coll, chunks: [] };
          g.chunks.push(d);
          groups.set(key, g);
        }
        for (const { namespace, coll, chunks } of groups.values()) {
          const ctx = ctxFor(namespace);
          let existing: Awaited<ReturnType<typeof listChunksScoped>>;
          try {
            existing = await listChunksScoped(ctx, coll, namespace);
          } catch {
            // Listing failure: nothing is embedded or written for this group.
            result.failed += chunks.length;
            continue;
          }
          const known = new Set(existing.map((c) => c.id));
          const fresh: RagChunk[] = [];
          for (const d of chunks) {
            if (known.has(d.id)) result.duplicatesSkipped++;
            else {
              known.add(d.id);
              fresh.push(d);
            }
          }
          // Ceiling is checked BEFORE embedding: overflow is dropped,
          // never partially embedded or written.
          const room = Math.max(0, maxChunks - existing.length);
          const fitting = fresh.slice(0, room);
          result.dropped += fresh.length - fitting.length;
          if (fitting.length === 0) continue;
          // Embed via the shared chain, batched; each chunk records the
          // model that actually embedded it.
          const ready: RagChunk[] = [];
          try {
            for (let i = 0; i < fitting.length; i += batchSize) {
              const batch = fitting.slice(i, i + batchSize);
              const { vectors, model } = await embed(
                batch.map((d) => d.text),
              );
              if (
                !Array.isArray(vectors) || vectors.length !== batch.length
              ) {
                throw new Error(
                  "embedder returned the wrong number of vectors",
                );
              }
              for (let j = 0; j < batch.length; j++) {
                ready.push({
                  ...batch[j],
                  vec: quantize(vectors[j]),
                  embed_model: model,
                  dims: vectors[j].length,
                });
              }
            }
          } catch {
            // Embedder failure: nothing half-written, queue drained.
            result.failed += fitting.length;
            continue;
          }
          for (const chunk of ready) {
            try {
              await putRagChunk(ctx, chunk);
              result.indexed++;
            } catch {
              result.failed++;
            }
          }
        }
        totals.indexed += result.indexed;
        totals.dropped += result.dropped;
        totals.duplicatesSkipped += result.duplicatesSkipped;
        totals.failed += result.failed;
        result.queued = queue.length;
        return result;
      })();
      try {
        return await flushing;
      } finally {
        flushing = null;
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

// The shared ingester starts on the in-isolate MEM map; setRagIngestCaps()
// (called once from registerRagRoutes at server startup) recreates it on
// the durable KV. Without this the shared ingester writes to MEM and
// search (KV-backed) never sees hook-indexed chunks. Recreation is safe
// because startup runs before any traffic; every module-level function
// below reads the current binding, including the auto-flush driver.
let sharedIngester = createRagIngester();

/** Point the shared ingester at the durable KV. Idempotent; pass null to
 *  go back to the in-isolate MEM map (tests). Never throws. A queued but
 *  unflushed batch in the old ingester is dropped — call only at startup,
 *  before any hook fires. */
export function setRagIngestCaps(caps: ToolCaps | null): void {
  sharedIngester = createRagIngester(caps ? { caps } : {});
}



/** Enqueue one chat turn for indexing. Fire-and-forget: returns void
 *  synchronously, never throws. Packet 3 calls this from checkpointTurn()
 *  with the turn's messages (RunCheckpoint.messages, incl. role:"tool"
 *  results) and the conversation owner's hash. */
export function ingestChatTurn(input: ChatTurnInput): void {
  sharedIngester.ingestChatTurn(input);
}

/** Enqueue one tool call + result for indexing as a single unit.
 *  Fire-and-forget: returns void synchronously, never throws. Packet 3
 *  calls this from executeToolCalls() with the call and its result
 *  (result text via toolResultContent(), 64 KiB cap). */
export function ingestToolCall(input: ToolCallIngestInput): void {
  sharedIngester.ingestToolCall(input);
}

export function ragIngestStats(): RagIngestStats {
  return sharedIngester.stats();
}

/** Flush the shared ingester (for tests and for Packet 3's wiring). */
export function flushRagIngest(): Promise<RagIngestStats> {
  return sharedIngester.flush();
}

/** Enqueue pre-built chunk drafts (code/docs/trace, Packet 2/3) on the
 *  shared ingester. Fire-and-forget: returns void synchronously, never
 *  throws. Packet 3's trace sink calls this. */
export function ingestRagDrafts(drafts: RagChunk[]): void {
  try {
    sharedIngester.ingestDrafts(drafts);
  } catch {
    // ingestDrafts itself never throws; this is belt-and-braces so a
    // background sink can never break a request.
  }
}

// --- shared-ingester auto-flush driver (Packet 3) ---------------------------
// The hooks only enqueue; SOMETHING must drain the queue or nothing is
// ever indexed. The driver is a single unref'd interval (it never keeps
// the process alive and never trips Deno's test sanitizers), started once
// from registerRagRoutes() at server startup. Idempotent: a second start
// is a no-op. Tests that need a drain call flushRagIngest() directly.

const DEFAULT_AUTO_FLUSH_MS = 30_000;
let autoFlushTimer: ReturnType<typeof setInterval> | undefined;

export function ensureRagAutoFlush(intervalMs: number = DEFAULT_AUTO_FLUSH_MS): void {
  if (autoFlushTimer !== undefined) return;
  autoFlushTimer = setInterval(() => {
    void sharedIngester.flush().catch(() => {});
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
