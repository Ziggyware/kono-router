// Reindex (Packet 3): re-embed every chunk of one collection under the
// current embedder. Split from toolbox/rag-backfill.ts to stay under the
// 24 KB cohesive ceiling.
//
// This is the repair path for silent lexical-only degradation: chunks
// whose dims do not match the current model score dense = -1 and can only
// pass the gate on lexical evidence. Chunks are rewritten in place (same
// content-addressed id, new vector); a chunk that fails to embed keeps its
// old vector and is counted in `failed`.
import { store } from "./store.ts";
import { quantize } from "./vec.ts";
import { embedTexts } from "./vector.ts";
import type { EmbedFn } from "./rag-ingest.ts";
import type { ToolContext } from "./types.ts";

/** A stored chunk as reindex sees it: any object with text + id. The
 *  tally reads embed_model/dims when present ("unknown"/0 when absent). */
interface StoredChunk {
  id: string;
  text: string;
  embed_model?: string;
  dims?: number;
  [key: string]: unknown;
}

/** List a collection's chunks from the caller's tenant-prefixed store.
 *  Deliberately NOT listChunksScoped: legacy chunks (written by rag_index
 *  before Packet 1) carry no scope/kind, and the store prefix already
 *  scopes to the caller's namespace — the same scoping the DELETE
 *  collection route relies on. */
async function listCollectionChunks(
  ctx: ToolContext,
  collection: string,
): Promise<StoredChunk[]> {
  const rows = await store(ctx.caps).list<StoredChunk>(
    ["rag", "d", collection],
    { limit: 5000 },
  );
  return rows.map((r) => r.value).filter((c) =>
    c && typeof c.text === "string" && typeof c.id === "string"
  );
}

export interface ReindexResult {
  collection: string;
  before: { chunks: number; embed_models: Record<string, number>; dims: Record<string, number> };
  after: { chunks: number; embed_models: Record<string, number>; dims: Record<string, number> };
  reembedded: number;
  failed: number;
  dimension_mismatch_fixed: number;
  embed_model: string;
  errors: string[];
}

/** Re-embed every chunk of one collection under the current embedder.
 *  This is the repair path for silent lexical-only degradation: chunks
 *  whose dims do not match the current model score dense = -1 and can
 *  only pass the gate on lexical evidence. Chunks are rewritten in place
 *  (same content-addressed id, new vector); a chunk that fails to embed
 *  keeps its old vector and is counted in `failed`. */
export async function reindexCollection(
  ctx: ToolContext,
  collection: string,
  opts: { embed?: EmbedFn } = {},
): Promise<ReindexResult> {
  const embed = opts.embed ?? embedTexts;
  // Reindex is a vector refresh, not a schema migration: chunks are
  // rewritten in place (same id, new vec/embed_model/dims) via the store
  // directly, preserving whatever scope/kind they carry — legacy chunks
  // without either are re-embedded exactly as they are.
  const chunks = await listCollectionChunks(ctx, collection);
  const tally = (list: Array<{ embed_model?: string; dims?: number }>) => {
    const embed_models: Record<string, number> = {};
    const dims: Record<string, number> = {};
    for (const c of list) {
      const m = c.embed_model ?? "unknown";
      embed_models[m] = (embed_models[m] ?? 0) + 1;
      dims[String(c.dims ?? 0)] = (dims[String(c.dims ?? 0)] ?? 0) + 1;
    }
    return { chunks: list.length, embed_models, dims };
  };
  const before = tally(chunks);
  let reembedded = 0;
  let failed = 0;
  let mismatchFixed = 0;
  let model = "unknown";
  const errors: string[] = [];
  const BATCH = 64;
  for (let i = 0; i < chunks.length; i += BATCH) {
    const batch = chunks.slice(i, i + BATCH);
    let vectors: Float32Array[];
    try {
      const res = await embed(batch.map((c) => c.text));
      vectors = res.vectors;
      model = res.model;
      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        throw new Error("embedder returned the wrong number of vectors");
      }
    } catch (e) {
      failed += batch.length;
      errors.push(`embed batch @${i}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      continue;
    }
    for (let j = 0; j < batch.length; j++) {
      const chunk = batch[j];
      const vec = vectors[j];
      try {
        const updated = {
          ...chunk,
          vec: quantize(vec),
          embed_model: model,
          dims: vec.length,
        };
        if (chunk.dims !== vec.length) mismatchFixed++;
        await store(ctx.caps).put(["rag", "d", collection, chunk.id], updated);
        reembedded++;
      } catch (e) {
        failed++;
        errors.push(`chunk ${String(chunk.id).slice(0, 8)}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
  }
  const afterChunks = await listCollectionChunks(ctx, collection);
  return {
    collection,
    before,
    after: tally(afterChunks),
    reembedded,
    failed,
    dimension_mismatch_fixed: mismatchFixed,
    embed_model: model,
    errors: errors.slice(0, 20),
  };
}

