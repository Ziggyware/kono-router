// Retrieval-augmented generation over a durable, per-collection index.
//
// Index: paragraph-aware chunks, int8 embeddings, content-addressed ids (the
// same paragraph indexed twice costs nothing). Search: BM25 and dense cosine,
// fused with reciprocal rank fusion, diversified with MMR, then packed into a
// character budget with citations. One KV namespace, no vector database.

import { store } from "./store.ts";
import { contentId, truncate, ulid } from "./util.ts";
import {
  bm25,
  chunkText,
  cosineI8,
  dequantize,
  hybridRelevance,
  mmrOrder,
  quantize,
} from "./vec.ts";
import { extractPage, httpFetch } from "./web.ts";
import { embedTexts } from "./vector.ts";
import {
  assertRagChunk,
  isEmptyDocumentText,
  RAG_KIND_COLLECTIONS,
  validateScope,
} from "./rag-schema.ts";
import type { RagKind, RagLinks, RagScope } from "./rag-schema.ts";
import {
  resolveSharedRefs,
  SHARED_COLLECTION,
  storeChunkSharedIfDuplicate,
} from "./rag-shared.ts";
import type { Json, ToolContext, ToolSpec } from "./types.ts";

interface Chunk {
  id: string;
  coll: string;
  doc: string;
  source: string;
  ord: number;
  text: string;
  vec: string;
  hash: string;
  at: number;
  meta?: Json;
  /** Multi-signal schema (Packet 1): kind, scope and links are required
   *  on every chunk the ingester writes; legacy `default`-collection
   *  chunks predate them and stay readable without them. */
  kind?: RagKind;
  scope?: RagScope;
  links?: RagLinks;
  /** Embedder that produced `vec`; dims of `vec`. */
  embed_model?: string;
  dims?: number;
}

interface Collection {
  name: string;
  created: number;
  updated: number;
  docs: number;
  chunks: number;
  chars: number;
  searches: number;
  embed_model?: string;
}

export const MAX_CHUNKS = 5000;
const MAX_DOC_CHARS = 2_000_000;

const ragStore = (ctx: ToolContext) => store(ctx.caps);
const collKey = (name: string): string[] => ["rag", "c", name];
const chunkKey = (coll: string, id: string): string[] => ["rag", "d", coll, id];

export const validName = (raw: string): string => {
  const name = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(
    0,
    48,
  );
  if (!name) throw new Error("collection name is empty");
  return name;
};

async function getCollection(
  ctx: ToolContext,
  name: string,
): Promise<Collection> {
  return (await ragStore(ctx).get<Collection>(collKey(name))) ?? {
    name,
    created: Date.now(),
    updated: Date.now(),
    docs: 0,
    chunks: 0,
    chars: 0,
    searches: 0,
  };
}

async function allChunks(ctx: ToolContext, coll: string): Promise<Chunk[]> {
  const rows = await ragStore(ctx).list<Chunk>(["rag", "d", coll], {
    limit: MAX_CHUNKS,
  });
  const direct = rows.map((r) => r.value).filter((c) =>
    c && typeof c.text === "string"
  );
  // Cross-index duplicates live once in rag-shared; this index holds
  // references that resolve back into full chunk views here.
  const referenced = await resolveSharedRefs<Chunk>(ctx, coll);
  const seen = new Set(direct.map((c) => c.id));
  return [...direct, ...referenced.filter((c) => !seen.has(c.id))];
}

/** List the chunks of one collection that belong to `namespace`. Scope is
 *  enforced at the RAG layer itself (D1): a missing namespace is refused;
 *  a context whose tenant differs from the requested namespace sees
 *  nothing (the store is tenant-prefixed too, so this is a second lock);
 *  and stored chunks are filtered by their recorded scope, so a search
 *  scoped to N never sees namespace M — even for chunks written before
 *  scope existed, which carry no scope and are excluded. */
export async function listChunksScoped(
  ctx: ToolContext,
  coll: string,
  namespace: string,
): Promise<Chunk[]> {
  validateScope({ namespace });
  const ns = namespace.trim();
  const ctxNamespace = ctx.caps?.namespace ?? "shared";
  if (ctxNamespace !== ns) return [];
  const chunks = await allChunks(ctx, coll);
  return chunks.filter((c) => c.scope?.namespace === ns);
}

/** Existing chunk ids of one collection, paged keys-only: dedupe and
 *  ceiling checks need ids + count, never payloads. The old path
 *  downloaded up to MAX_CHUNKS full chunk records (text + vec) into
 *  memory on every backfill flush — on the 512 MB live host that is
 *  exactly the pressure that OOM-restarted it. The store is tenant-
 *  prefixed, so ids under this prefix are this namespace's; a context
 *  whose tenant differs sees nothing (same second lock as
 *  listChunksScoped). */
export async function listChunkIdsScoped(
  ctx: ToolContext,
  coll: string,
  namespace: string,
  pageSize = 256,
): Promise<{ ids: Set<string>; count: number }> {
  validateScope({ namespace });
  const ns = namespace.trim();
  const ctxNamespace = ctx.caps?.namespace ?? "shared";
  const ids = new Set<string>();
  if (ctxNamespace !== ns) return { ids, count: 0 };
  let start: string[] | undefined;
  for (;;) {
    const rows = await ragStore(ctx).list<null>(["rag", "d", coll], {
      limit: pageSize,
      keysOnly: true,
      ...(start ? { start } : {}),
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      const id = row.key[0];
      if (typeof id === "string" && id) ids.add(id);
    }
    if (rows.length < pageSize || ids.size >= MAX_CHUNKS) break;
    const last = rows[rows.length - 1].key[0];
    if (typeof last !== "string" || !last) break;
    start = [last + "\u0000"];
  }
  return { ids, count: ids.size };
}

const KIND_COLLECTION_NAMES = new Set(Object.values(RAG_KIND_COLLECTIONS));

/** Real collection counts derived from stored chunks. Backfill writes
 *  per-kind collections (rag-chat, rag-docs, …) without creating the
 *  user-collection metadata row rag_index maintains, so a metadata-only
 *  listing hid every backfilled collection. Kind chunks are scope-
 *  filtered to the caller's namespace, matching search. */
function deriveCollection(
  ctx: ToolContext,
  name: string,
  chunks: Chunk[],
  meta?: Collection,
): Collection {
  const namespace = ctx.caps?.namespace ?? "shared";
  const scoped = KIND_COLLECTION_NAMES.has(name)
    ? chunks.filter((c) => c.scope?.namespace === namespace)
    : chunks;
  const docs = new Set(scoped.map((c) => c.doc));
  const newest = scoped.reduce<Chunk | undefined>(
    (best, c) => !best || c.at > best.at ? c : best,
    undefined,
  );
  return {
    name,
    created: meta?.created ??
      (scoped.length ? Math.min(...scoped.map((c) => c.at)) : Date.now()),
    updated: newest?.at ?? meta?.updated ?? Date.now(),
    docs: docs.size,
    chunks: scoped.length,
    chars: scoped.reduce((n, c) => n + c.text.length, 0),
    searches: meta?.searches ?? 0,
    ...((newest?.embed_model ?? meta?.embed_model)
      ? { embed_model: newest?.embed_model ?? meta?.embed_model }
      : {}),
  };
}

/** Store one fully-embedded RAG chunk (schema-level writer for the
 *  ingester in toolbox/rag-ingest.ts). Refuses drafts (embed pending) and
 *  scope-less chunks, and refuses to write a chunk under a context whose
 *  tenant is not the chunk's namespace — the writer never invents scope
 *  or strands a chunk in another tenant's keyspace. */
export async function putRagChunk(
  ctx: ToolContext,
  chunk: Chunk,
): Promise<void> {
  assertRagChunk(chunk);
  const ns = chunk.scope.namespace;
  const ctxNamespace = ctx.caps?.namespace ?? "shared";
  if (ctxNamespace !== ns) {
    throw new Error(
      `RAG chunk namespace "${ns}" does not match context namespace "${ctxNamespace}"`,
    );
  }
  // Identical content already in another index: store once in the
  // shared index, referenced by each index (see rag-shared.ts).
  if (await storeChunkSharedIfDuplicate(ctx, chunk as never)) return;
  await ragStore(ctx).put(chunkKey(chunk.coll, chunk.id), chunk);
}

export { SHARED_COLLECTION };

/** Fetch and read a URL as ingestion source. */
async function readUrl(
  url: string,
  ctx: ToolContext,
): Promise<{ text: string; title: string }> {
  const res = await httpFetch(url, { timeoutMs: 20_000 }, ctx);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`URL returned HTTP ${res.status}`);
  }
  const raw = new TextDecoder().decode(res.body);
  const page = /html/i.test(res.contentType)
    ? extractPage(raw, res.url)
    : { markdown: raw, title: "" };
  return { text: page.markdown.slice(0, MAX_DOC_CHARS), title: page.title };
}

export const ragTools: ToolSpec[] = [
  {
    name: "rag_index",
    kind: "rag",
    aliases: [
      "index_documents",
      "add_to_index",
      "ingest",
      "knowledge_add",
      "upsert_docs",
    ],
    description:
      "Add documents to a searchable knowledge collection. Pass text documents, or URLs to fetch and index. Text is chunked by paragraph, embedded and stored content-addressed (re-indexing identical text is free). Use it whenever material is too large to keep in context but may be needed later.",
    timeoutMs: 60_000,
    parameters: {
      type: "object",
      properties: {
        collection: {
          type: "string",
          default: "default",
          description: 'Logical collection, e.g. "project-x" or "api-docs".',
        },
        docs: {
          type: "array",
          description: "Documents to index.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              text: { type: "string" },
              source: { type: "string" },
              meta: { type: "object" },
            },
            required: ["text"],
          },
        },
        urls: {
          type: "array",
          items: { type: "string" },
          description: "URLs to fetch and index (one document each).",
        },
        chunk_chars: {
          type: "integer",
          minimum: 200,
          maximum: 4000,
          default: 1000,
        },
        overlap: {
          type: "integer",
          minimum: 0,
          maximum: 500,
          default: 120,
          description:
            "Overlap between chunks; the effective value is capped at half of chunk_chars.",
        },
        replace: {
          type: "boolean",
          default: false,
          description: "Delete the collection before indexing.",
        },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = ragStore(ctx);
      const coll = validName(String(args.collection ?? "default"));
      const chunkChars = Math.max(
        200,
        Math.min(4000, Number(args.chunk_chars ?? 1000)),
      );
      const overlap = Math.max(0, Math.min(500, Number(args.overlap ?? 120)));
      const docs: Array<
        { id: string; text: string; source: string; meta?: Json }
      > = [];

      for (const raw of Array.isArray(args.docs) ? args.docs as Json[] : []) {
        const text = String(raw.text ?? "");
        if (isEmptyDocumentText(text)) continue; // never index empty documents
        docs.push({
          id: String(raw.id ?? ulid()).slice(0, 80),
          text: text.slice(0, MAX_DOC_CHARS),
          source: String(raw.source ?? raw.id ?? "inline"),
          ...(raw.meta && typeof raw.meta === "object"
            ? { meta: raw.meta as Json }
            : {}),
        });
      }
      for (
        const url of Array.isArray(args.urls)
          ? args.urls.map(String).slice(0, 10)
          : []
      ) {
        const page = await readUrl(url, ctx);
        if (isEmptyDocumentText(page.text)) continue;
        docs.push({
          id: ulid(),
          text: page.text,
          source: url,
          meta: { title: page.title },
        });
      }
      if (docs.length === 0) {
        throw new Error("nothing to index: provide docs[] or urls[]");
      }

      // Prepare and validate the complete write before a replace deletes the
      // current index. Fetch failures and capacity errors must not erase it.
      const existing = await allChunks(ctx, coll);
      const replacing = args.replace === true;
      const known = new Set(replacing ? [] : existing.map((c) => c.id));
      const pending: Array<
        { id: string; doc: typeof docs[number]; ord: number; text: string }
      > = [];
      let duplicates = 0;
      const byDoc: Json[] = [];
      for (const doc of docs) {
        const pieces = chunkText(doc.text, chunkChars, overlap);
        let indexed = 0;
        for (const [ord, piece] of pieces.entries()) {
          const id = await contentId(piece);
          if (known.has(id)) {
            duplicates++;
            continue;
          }
          known.add(id);
          pending.push({ id, doc, ord, text: piece });
          indexed++;
        }
        byDoc.push({
          id: doc.id,
          source: doc.source,
          chunks: indexed,
          chars: doc.text.length,
        });
      }
      if (known.size > MAX_CHUNKS) {
        throw new Error(
          `collection limit is ${MAX_CHUNKS} unique chunks; this index would contain ${known.size}`,
        );
      }

      // Embed via the shared chain (remote endpoint → local neural
      // MiniLM → hash-384), batched; the collection records which
      // model(s) produced its vectors.
      const embedModels = new Set<string>();
      const vecs: string[] = [];
      for (let i = 0; i < pending.length; i += 64) {
        const batch = pending.slice(i, i + 64);
        const { vectors, model } = await embedTexts(batch.map((b) => b.text));
        embedModels.add(model);
        for (const v of vectors) vecs.push(quantize(v));
      }
      const embedModel = embedModels.size === 1 ? [...embedModels][0] : embedModels.size > 1 ? "mixed" : "hash-384";

      if (replacing) {
        for (const c of existing) await s.del(chunkKey(coll, c.id));
      }
      for (const [idx, item] of pending.entries()) {
        const chunk: Chunk = {
          id: item.id,
          coll,
          doc: item.doc.id,
          source: item.doc.source,
          ord: item.ord,
          text: item.text,
          vec: vecs[idx],
          hash: item.id,
          at: Date.now(),
          ...(item.doc.meta ? { meta: item.doc.meta } : {}),
        };
        await s.put(chunkKey(coll, item.id), chunk);
      }
      const added = pending.length;

      const meta = await getCollection(ctx, coll);
      const stored = await allChunks(ctx, coll);
      const count = stored.length;
      const next: Collection = {
        ...meta,
        updated: Date.now(),
        embed_model: embedModel,
        docs: new Set(stored.map((c) => c.doc)).size,
        chunks: count,
        chars: stored.reduce((sum, c) => sum + c.text.length, 0),
      };
      await s.put(collKey(coll), next);
      ctx.event?.("rag.index", { collection: coll, added, duplicates });
      return {
        collection: coll,
        embed_model: embedModel,
        documents: byDoc,
        chunks_added: added,
        duplicates_skipped: duplicates,
        collection_chunks: count,
        collection_chars: next.chars,
        note: added === 0 ? "all content was already indexed" : undefined,
      };
    },
  },
  {
    name: "rag_search", parallelizable: true,
    kind: "rag",
    aliases: [
      "search_index",
      "knowledge_search",
      "retrieve",
      "rag_query",
      "lookup",
    ],
    description:
      "Search the whole knowledge index and get the best passages back with sources: chat, tool calls/results, code, docs (including third-party material read from the web/research/APIs), traces, shared system knowledge, and the legacy default collection. Hybrid BM25 + dense retrieval fused by RRF, diversified with MMR, packed into a character budget. Omit collection (or \"all\") to search everything; name a collection to search only it. Prefer this over stuffing whole documents into context.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        collection: {
          type: "string",
          default: "all",
          description: "Omit or \"all\" for every collection/kind; or one collection name (rag-chat, rag-tool, rag-code, rag-docs, rag-trace, rag-eval, default, …).",
        },
        // `default` intentionally omitted: the repair pass fills declared defaults before run(), which would make the Deep-research default unreachable.
        k: { type: "integer", minimum: 1, maximum: 30, description: "Passages to return. Defaults to 8, or 12 under Deep research." },
        mode: {
          type: "string",
          enum: ["hybrid", "bm25", "vector"],
          default: "hybrid",
        },
        mmr: { type: "number", minimum: 0, maximum: 1, default: 0.7 },
        // `default` intentionally omitted — see k above.
        budget_chars: {
          type: "integer",
          minimum: 200,
          maximum: 40_000,
          description: "Total passage budget for the answer. Defaults to 6000, or 9000 under Deep research.",
        },
        per_hit_chars: {
          type: "integer",
          minimum: 100,
          maximum: 4000,
          default: 900,
        },
        include_text: { type: "boolean", default: true },
      },
      required: ["query"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = ragStore(ctx);
      const started = performance.now();
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("query is empty");
      const deep = (ctx.locals as Json | undefined)?.research_quality === "deep";
      const defK = deep ? 12 : 8;
      const defBudget = deep ? 9000 : 6000;
      const requested = typeof args.collection === "string"
        ? args.collection.trim().toLowerCase()
        : "";
      if (!requested || requested === "all") {
        // Everything searchable: every kind in the caller's namespace,
        // the shared namespace (system knowledge, trace sink), and the
        // legacy default collection. Dynamic import avoids the
        // rag.ts <-> rag-retrieval.ts cycle.
        const { searchRagKinds } = await import("./rag-retrieval.ts");
        const namespace = ctx.caps?.namespace ?? "shared";
        const k = Math.max(1, Math.min(30, Number(args.k ?? defK)));
        const budgetChars = Math.max(
          200,
          Math.min(40_000, Number(args.budget_chars ?? defBudget)),
        );
        const mode = (["hybrid", "bm25", "vector"].includes(String(args.mode))
          ? String(args.mode)
          : "hybrid") as "hybrid" | "bm25" | "vector";
        const searches = [
          searchRagKinds(ctx, { query, namespace, k, budgetChars, mode }),
        ];
        if (namespace !== "shared") {
          searches.push(searchRagKinds(
            { ...ctx, caps: { ...(ctx.caps ?? {}), namespace: "shared" } },
            { query, namespace: "shared", k, budgetChars, mode },
          ));
        }
        const [kindResults, legacy] = await Promise.all([
          Promise.allSettled(searches),
          Promise.resolve(
            ragTools.find((t) => t.name === "rag_search")!.run(
              { ...args, collection: "default" },
              ctx,
            ),
          ).catch(() => null),
        ]);
        const hits: Json[] = [];
        let scanned = 0;
        let embedModel = "";
        for (const r of kindResults) {
          if (r.status !== "fulfilled") continue;
          scanned += r.value.scanned_chunks;
          embedModel ||= r.value.embed_model;
          for (const h of r.value.hits) {
            hits.push({
              id: h.id,
              kind: h.kind,
              collection: h.collection,
              source: h.source,
              doc: h.doc,
              chunk: h.chunk,
              score: h.score,
              lexical: h.lexical,
              similarity: h.similarity,
              ...(args.include_text === false ? {} : { text: h.text }),
              ...(h.meta ? { meta: h.meta } : {}),
            });
          }
        }
        const legacyHits = (legacy as { hits?: Json[] } | null)?.hits ?? [];
        scanned += Number((legacy as { scanned_chunks?: number } | null)?.scanned_chunks ?? 0);
        for (const h of legacyHits) hits.push({ kind: "doc", collection: "default", ...h });
        hits.sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0));
        const seenIds = new Set<string>();
        const merged = hits.filter((h) => {
          const id = String(h.id ?? `${h.source}#${h.chunk}`);
          if (seenIds.has(id)) return false;
          seenIds.add(id);
          return true;
        }).slice(0, k);
        return {
          collection: "all",
          embed_model: embedModel,
          query,
          mode,
          scanned_chunks: scanned,
          returned: merged.length,
          budget_chars: budgetChars,
          took_ms: Math.max(0, Math.round(performance.now() - started)),
          hits: merged,
          citations: merged.map((h) => `${h.source}#${h.chunk}`),
          ...(merged.length === 0
            ? { message: "nothing in the index matched — index material with rag_index / learn_topic, or search the web" }
            : {}),
        };
      }
      const coll = validName(requested);
      const chunks = await allChunks(ctx, coll);
      if (chunks.length === 0) {
        return {
          collection: coll,
          query,
          count: 0,
          hits: [],
          message:
            `collection "${coll}" is empty — index documents with rag_index first`,
        };
      }

      const mode = String(args.mode ?? "hybrid");
      // Same embedder selection as indexing (remote → local neural →
      // hash-384). Chunks embedded under a different model (different
      // dimensions) score dense=0 instead of a bogus cosine.
      const embedded = await embedTexts([query]);
      const embedModel = embedded.model;
      const qvec = dequantize(quantize(embedded.vectors[0]));
      const lexical = bm25(query, chunks);
      const dense = chunks.map((c) => {
        const cv = dequantize(c.vec);
        // Raw cosine (negative allowed); -1 marks dimension mismatch so
        // hybridRelevance's fallback maps it to zero dense signal.
        return cv.length === qvec.length ? cosineI8(qvec, cv) : -1;
      });
      const lexicalNorm = normalize(lexical);
      const relevance = mode === "bm25"
        ? normalize(lexical)
        : mode === "vector"
        ? normalize(dense)
        : hybridRelevance(lexical, dense);

      const k = Math.max(1, Math.min(30, Number(args.k ?? defK)));
      const order = mmrOrder(
        relevance,
        chunks.map((c) => {
          const cv = dequantize(c.vec);
          return cv.length === qvec.length ? cv : new Int8Array(qvec.length);
        }),
        k,
        Math.max(0, Math.min(1, Number(args.mmr ?? 0.7))),
      );
      const budget = Math.max(
        200,
        Math.min(40_000, Number(args.budget_chars ?? defBudget)),
      );
      const perHit = Math.max(
        100,
        Math.min(4000, Number(args.per_hit_chars ?? 900)),
      );
      let used = 0;
      const hits: Json[] = [];
      for (const i of order) {
        const c = chunks[i];
        if (used >= budget) break;
        const allowance = Math.min(perHit, budget - used);
        const body = truncate(c.text, allowance);
        used += body.length;
        hits.push({
          id: c.id,
          source: c.source,
          doc: c.doc,
          chunk: c.ord,
          score: Number(relevance[i].toFixed(4)),
          lexical: Number(lexicalNorm[i].toFixed(4)),
          similarity: Number(dense[i].toFixed(4)),
          chars: body.length,
          ...(args.include_text === false ? {} : { text: body }),
        });
      }

      const meta = await getCollection(ctx, coll);
      await s.put(collKey(coll), {
        ...meta,
        searches: (meta.searches ?? 0) + 1,
        updated: Date.now(),
      }).catch(() => {});
      return {
        collection: coll,
        embed_model: embedModel,
        query,
        mode,
        scanned_chunks: chunks.length,
        returned: hits.length,
        budget_chars: budget,
        used_chars: used,
        took_ms: Math.max(0, Math.round(performance.now() - started)),
        hits,
        citations: hits.map((h) => `${h.source}#${h.chunk}`),
      };
    },
  },
  {
    name: "rag_collections", parallelizable: true,
    kind: "rag",
    aliases: ["list_collections", "index_stats", "rag_stats"],
    description:
      "Inspect the knowledge index: collections, document and chunk counts, indexed characters, and the documents inside one collection. Use it before searching to see what is actually available.",
    parameters: {
      type: "object",
      properties: {
        collection: {
          type: "string",
          description: "Omit to list all collections.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = ragStore(ctx);
      if (typeof args.collection === "string" && args.collection.trim()) {
        const coll = validName(args.collection);
        const meta = await getCollection(ctx, coll);
        const all = await allChunks(ctx, coll);
        const derived = deriveCollection(ctx, coll, all, meta);
        const docs = new Map<
          string,
          { source: string; chunks: number; chars: number }
        >();
        for (const c of all.slice(0, Number(args.limit ?? 50) * 20)) {
          const entry = docs.get(c.doc) ??
            { source: c.source, chunks: 0, chars: 0 };
          entry.chunks++;
          entry.chars += c.text.length;
          docs.set(c.doc, entry);
        }
        return {
          collection: coll,
          ...derived,
          documents: [...docs.entries()].slice(0, Number(args.limit ?? 50)).map(
            ([id, v]) => ({ id, ...v }),
          ),
        };
      }
      const rows = await s.list<Collection>(["rag", "c"], { limit: 200 });
      const byName = new Map<string, Collection>();
      for (const row of rows) {
        if (row.value?.name) byName.set(row.value.name, row.value);
      }
      // Merge in the per-kind backfill collections with counts derived
      // from their stored chunks (they have no metadata row).
      await Promise.all(
        [...KIND_COLLECTION_NAMES].map(async (name) => {
          const chunks = await allChunks(ctx, name);
          const derived = deriveCollection(ctx, name, chunks, byName.get(name));
          if (derived.chunks > 0 || byName.has(name)) {
            byName.set(name, derived);
          }
        }),
      );
      const collections = [...byName.values()].sort((
        a,
        b,
      ) => b.updated - a.updated).map((c) => ({
        ...c,
        updated_iso: new Date(c.updated).toISOString(),
      }));
      return {
        count: collections.length,
        total_chunks: collections.reduce((n, c) => n + (c.chunks ?? 0), 0),
        total_chars: collections.reduce((n, c) => n + (c.chars ?? 0), 0),
        collections,
      };
    },
  },
];

function normalize(values: number[]): number[] {
  const max = Math.max(...values, 1e-9);
  return values.map((v) => Math.max(0, v) / max);
}
