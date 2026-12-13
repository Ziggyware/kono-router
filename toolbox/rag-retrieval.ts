// Multi-mode retrieval orchestrator across the kind collections
// (Packet 2). One ranked list, not two competing ones.
//
//   searchRagKinds(ctx, { query, namespace, kinds?, filters?, mode?, k? })
//
// Loads the requested kind collections (rag-chat, rag-tool, rag-code,
// rag-docs, rag-trace, rag-eval) scoped to `namespace`, applies metadata
// filters, scores each chunk with BM25 + dense cosine, fuses with
// toolbox/rag-fusion.ts (RRF k=60, per-embedder relevance gate, recency +
// usage re-rank), dedups by content id, and expands each hit with the
// links that make it actionable (tool call + outcome, code file/symbol/
// callers, chat neighbours, doc section).
//
// Dimension handling is explicit: a chunk whose dims differ from the query
// vector scores dense = -1 (no dense signal, never a bogus cosine); it can
// still pass the gate on lexical evidence. Code-index vectors are 512-dim
// and are NEVER mixed into the 384-dim RAG collections — code is
// re-embedded at the RAG chain's dims at index time (toolbox/rag-code.ts).
//
// Signature note for Packet 3 / the chat path (routes/chat/setup.ts): this
// is callable from there as searchRagKinds(toolCtx, { query, namespace,
// kinds: ["chat", "tool", "code"], k, budgetChars }) — the chat path today
// uses ephemeral context-rag only and never passes toolCalls; wiring this
// in is Packet 3's decision, not this packet's.

import { bm25, cosineI8, dequantize, quantize } from "./vec.ts";
import { listChunksScoped } from "./rag.ts";
import {
  dedupScored,
  denseFloorFor,
  fuseAndRank,
  type RetrievalMode,
} from "./rag-fusion.ts";
import {
  collectionForKind,
  RAG_KINDS,
  type RagChunk,
  type RagKind,
} from "./rag-schema.ts";
import { embedTexts } from "./vector.ts";
import { truncate } from "./util.ts";
import type { Json, ToolContext } from "./types.ts";

export type { RetrievalMode };

/** Metadata filters. Every field is ANDed; absent fields match all.
//  A query like "fs_write failures last week" is answered by metadata
//  (tool name + success + time range), not by lexical luck. */
export interface RagSearchFilters {
  kinds?: RagKind[];
  conversationId?: string;
  toolName?: string;
  filePath?: string;
  symbol?: string;
  success?: boolean;
  errorKind?: string;
  /** Epoch ms, inclusive. */
  from?: number;
  /** Epoch ms, inclusive. */
  to?: number;
}

export interface RagRetrievalOptions {
  query: string;
  namespace: string;
  /** Kinds to search; default is all six kind collections. */
  kinds?: RagKind[];
  filters?: RagSearchFilters;
  mode?: RetrievalMode;
  k?: number;
  /** Defaults to the shared embedTexts chain. */
  embed?: (texts: string[]) => Promise<{
    vectors: Float32Array[];
    model: string;
  }>;
  /** Explicit dense floor, overriding the per-model calibration. */
  floorOverride?: number;
  includeText?: boolean;
  /** Total passage budget for the answer (default 6000, like rag_search). */
  budgetChars?: number;
  /** MMR-diversify the final list. Default false. */
  diversify?: boolean;
}

export interface RagHit {
  id: string;
  kind: RagKind;
  collection: string;
  source: string;
  doc: string;
  chunk: number;
  score: number;
  lexical: number;
  /** Raw dense cosine; -1 marks a dimension mismatch. */
  similarity: number;
  text: string;
  links: RagChunk["links"];
  meta?: Json;
  /** Linked context (D3): never an orphan hit. */
  expanded: Record<string, unknown>;
}

export interface RagRetrievalResult {
  query: string;
  mode: RetrievalMode;
  kinds: RagKind[];
  embed_model: string;
  scanned_chunks: number;
  returned: number;
  budget_chars: number;
  used_chars: number;
  took_ms: number;
  /** The gate that applied: model + dense floor actually used. */
  threshold: { model: string; dense_floor: number };
  gated: true;
  hits: RagHit[];
  citations: string[];
}

const metaStr = (chunk: RagChunk, key: string): string | undefined => {
  const v = (chunk.meta as Record<string, unknown> | undefined)?.[key];
  return typeof v === "string" ? v : undefined;
};
const metaBool = (chunk: RagChunk, key: string): boolean | undefined => {
  const v = (chunk.meta as Record<string, unknown> | undefined)?.[key];
  return typeof v === "boolean" ? v : undefined;
};

/** Pure metadata predicate, so filters are unit-testable without a store. */
export function matchesFilters(
  chunk: RagChunk,
  filters: RagSearchFilters,
): boolean {
  const f = filters ?? {};
  if (f.kinds && f.kinds.length > 0 && !f.kinds.includes(chunk.kind)) {
    return false;
  }
  if (
    f.conversationId !== undefined &&
    chunk.links?.conversationId !== f.conversationId
  ) return false;
  if (f.toolName !== undefined && metaStr(chunk, "tool") !== f.toolName) {
    return false;
  }
  if (f.filePath !== undefined) {
    const fp = chunk.links?.filePath ?? "";
    const want = f.filePath;
    // Exact match, or a directory prefix (trailing "/" or "/..." boundary):
    // "toolbox/rag.ts" must not match "toolbox/rag.ts.bak".
    const dirMatch = want.endsWith("/")
      ? fp.startsWith(want)
      : fp.startsWith(`${want}/`);
    if (!(fp === want || dirMatch)) return false;
  }
  if (f.symbol !== undefined) {
    const sym = chunk.links?.symbol ?? metaStr(chunk, "symbol");
    if (sym !== f.symbol) return false;
  }
  if (f.success !== undefined && metaBool(chunk, "success") !== f.success) {
    return false;
  }
  if (f.errorKind !== undefined && metaStr(chunk, "errorKind") !== f.errorKind) {
    return false;
  }
  if (f.from !== undefined && chunk.at < f.from) return false;
  if (f.to !== undefined && chunk.at > f.to) return false;
  return true;
}

/** Linked-result expansion (D3): a hit carries the context its kind
 *  needs — a tool hit its call + outcome, a code hit its file/symbol/
 *  callers, a chat hit its neighbours, a doc hit its section. */
export function expandHit(chunk: RagChunk): Record<string, unknown> {
  const links = chunk.links ?? {};
  const base: Record<string, unknown> = {
    ...(links.conversationId ? { conversationId: links.conversationId } : {}),
    ...(links.runId ? { runId: links.runId } : {}),
    ...(links.messageId ? { messageId: links.messageId } : {}),
    ...(links.prevMessageId ? { prevMessageId: links.prevMessageId } : {}),
    ...(links.nextMessageId ? { nextMessageId: links.nextMessageId } : {}),
    ...(links.toolCallId ? { toolCallId: links.toolCallId } : {}),
    ...(links.filePath ? { filePath: links.filePath } : {}),
    ...(links.symbol ? { symbol: links.symbol } : {}),
    ...(links.lineStart !== undefined ? { lineStart: links.lineStart } : {}),
    ...(links.lineEnd !== undefined ? { lineEnd: links.lineEnd } : {}),
  };
  const meta = (chunk.meta ?? {}) as Record<string, unknown>;
  if (chunk.kind === "tool") {
    return {
      ...base,
      ...(typeof meta.tool === "string" ? { tool: meta.tool } : {}),
      ...(typeof meta.success === "boolean"
        ? { success: meta.success }
        : {}),
      ...(typeof meta.durationMs === "number"
        ? { durationMs: meta.durationMs }
        : {}),
      ...(typeof meta.errorKind === "string"
        ? { errorKind: meta.errorKind }
        : {}),
    };
  }
  if (chunk.kind === "code") {
    return {
      ...base,
      ...(typeof meta.signature === "string"
        ? { signature: meta.signature }
        : {}),
      callers: Array.isArray(meta.callers) ? meta.callers : [],
      callees: Array.isArray(meta.callees) ? meta.callees : [],
    };
  }
  if (chunk.kind === "doc") {
    return {
      ...base,
      ...(typeof meta.section === "string"
        ? { section: meta.section }
        : {}),
      ...(typeof meta.sourcePath === "string"
        ? { sourcePath: meta.sourcePath }
        : {}),
    };
  }
  return base;
}

export async function searchRagKinds(
  ctx: ToolContext,
  opts: RagRetrievalOptions,
): Promise<RagRetrievalResult> {
  const started = performance.now();
  const query = opts.query.trim();
  if (!query) throw new Error("query is empty");
  const kinds = (opts.kinds ?? opts.filters?.kinds ?? RAG_KINDS).filter(
    (k): k is RagKind => (RAG_KINDS as string[]).includes(k),
  );
  if (kinds.length === 0) throw new Error("no RAG kinds selected");
  const filters = opts.filters ?? {};
  const mode = opts.mode ?? "hybrid";
  const k = Math.max(1, Math.min(30, opts.k ?? 8));

  // One load per kind collection, scoped at the RAG layer (D1).
  const chunks: RagChunk[] = [];
  for (const kind of kinds) {
    const listed = await listChunksScoped(
      ctx,
      collectionForKind(kind),
      opts.namespace,
    );
    for (const c of listed) {
      if (matchesFilters(c as RagChunk, filters)) chunks.push(c as RagChunk);
    }
  }

  const embed = opts.embed ?? embedTexts;
  const { vectors, model } = await embed([query]);
  const qvec = vectors[0];
  // Re-quantise the query vector so both sides share int8 precision.
  const qI8 = dequantize(quantize(qvec));
  const lexical = bm25(query, chunks);
  const dense = chunks.map((c) => {
    if (!c.vec || c.dims !== qvec.length) return -1;
    return cosineI8(dequantize(c.vec), qI8);
  });
  const ranked = fuseAndRank({
    lexical,
    dense,
    at: chunks.map((c) => c.at ?? 0),
    usage: chunks.map((c) => {
      const u = (c.meta as Record<string, unknown> | undefined)?.usageCount;
      return typeof u === "number" ? u : 0;
    }),
    model,
    mode,
    k,
    floorOverride: opts.floorOverride,
    diversify: opts.diversify ?? false,
    vectors: opts.diversify
      ? chunks.map((c) => {
        if (!c.vec || c.dims !== qvec.length) return new Int8Array(qvec.length);
        return dequantize(c.vec);
      })
      : undefined,
  });

  const includeText = opts.includeText !== false;
  const budget = Math.max(
    200,
    Math.min(40_000, opts.budgetChars ?? 6000),
  );
  let used = 0;
  const hits: RagHit[] = [];
  for (
    const item of dedupScored(
      ranked.map((r) => {
        const c = chunks[r.index];
        return {
          id: c.id,
          kind: c.kind,
          collection: c.coll,
          source: c.source,
          doc: c.doc,
          chunk: c.ord,
          score: Number(r.score.toFixed(4)),
          lexical: Number(r.lexical.toFixed(4)),
          similarity: Number(r.dense.toFixed(4)),
          text: includeText ? c.text : "",
          links: c.links ?? {},
          ...(c.meta ? { meta: c.meta } : {}),
          expanded: expandHit(c),
        } satisfies RagHit;
      }),
    ).slice(0, k)
  ) {
    if (!includeText) {
      hits.push({ ...item, text: "" });
      continue;
    }
    // Pack into the character budget like rag_search: at most 2000 chars
    // per hit, stopping when the remaining budget is not worth a hit.
    if (used >= budget) break;
    const allowance = Math.min(2000, budget - used);
    if (allowance < 100) break;
    const body = truncate(item.text, allowance);
    used += body.length;
    hits.push({ ...item, text: body });
  }

  return {
    query,
    mode,
    kinds,
    embed_model: model,
    scanned_chunks: chunks.length,
    returned: hits.length,
    budget_chars: budget,
    used_chars: used,
    took_ms: Math.max(0, Math.round(performance.now() - started)),
    threshold: {
      model,
      dense_floor: opts.floorOverride ?? denseFloorFor(model),
    },
    gated: true,
    hits,
    citations: hits.map((h) => `${h.source}#${h.chunk}`),
  };
}
