// Admin view over every embedding/index in the caller's namespace:
// collection inventory (kind + custom), per-collection model/dims
// breakdown, and a paged chunk browser with vector metadata + preview.
// Read-only; routes gate it behind requireAdmin. Chunk payloads are
// bounded (preview text, first vector values) so an admin page load
// never downloads whole collections into the response.

import { embedEndpointStatus } from "./embed-client.ts";
import { ragIngestStats } from "./rag-ingest.ts";
import { MAX_CHUNKS, validName } from "./rag.ts";
import { RAG_KIND_COLLECTIONS } from "./rag-schema.ts";
import { store } from "./store.ts";
import { dequantize } from "./vec.ts";
import type { ToolContext } from "./types.ts";

interface StoredChunk {
  id: string;
  coll?: string;
  doc?: string;
  source?: string;
  ord?: number;
  text?: string;
  vec?: string;
  hash?: string;
  at?: number;
  kind?: string;
  scope?: { namespace?: string; ownerHash?: string };
  links?: Record<string, unknown>;
  embed_model?: string;
  dims?: number;
  meta?: unknown;
}

const KIND_NAMES = new Set(Object.values(RAG_KIND_COLLECTIONS));

async function collectionNames(
  ctx: ToolContext,
): Promise<string[]> {
  const s = store(ctx.caps);
  const names = new Set<string>(KIND_NAMES);
  const rows = await s.list<{ name?: string }>(["rag", "c"], { limit: 200 });
  for (const row of rows) if (row.value?.name) names.add(row.value.name);
  return [...names].sort();
}

async function loadChunks(
  ctx: ToolContext,
  coll: string,
): Promise<StoredChunk[]> {
  const namespace = ctx.caps?.namespace ?? "shared";
  const rows = await store(ctx.caps).list<StoredChunk>(
    ["rag", "d", coll],
    { limit: MAX_CHUNKS },
  );
  return rows.map((r) => r.value).filter((c) =>
    c && typeof c.text === "string" &&
    // Kind collections are scope-filtered like search; custom
    // collections predate scope and belong to the namespace store.
    (!KIND_NAMES.has(coll) || c.scope?.namespace === namespace)
  );
}

function summarize(name: string, chunks: StoredChunk[]) {
  const models = new Map<string, number>();
  const dims = new Map<number, number>();
  const docs = new Set<string>();
  let chars = 0;
  let newest = 0;
  let oldest = 0;
  for (const c of chunks) {
    models.set(c.embed_model ?? "hash-384", (models.get(c.embed_model ?? "hash-384") ?? 0) + 1);
    if (c.dims) dims.set(c.dims, (dims.get(c.dims) ?? 0) + 1);
    if (c.doc) docs.add(c.doc);
    chars += c.text?.length ?? 0;
    if (c.at) {
      newest = Math.max(newest, c.at);
      oldest = oldest === 0 ? c.at : Math.min(oldest, c.at);
    }
  }
  return {
    name,
    kind: name.startsWith("rag-") ? name.slice(4) : "custom",
    chunks: chunks.length,
    docs: docs.size,
    chars,
    embed_models: [...models.entries()].map(([model, count]) => ({ model, count })),
    dims: [...dims.entries()].map(([d, count]) => ({ dims: d, count })),
    oldest_at: oldest ? new Date(oldest).toISOString() : null,
    newest_at: newest ? new Date(newest).toISOString() : null,
  };
}

/** Service + ingest + every collection, one payload for the panel. */
export async function ragAdminOverview(ctx: ToolContext) {
  const names = await collectionNames(ctx);
  const collections = [];
  for (const name of names) {
    const chunks = await loadChunks(ctx, name);
    if (chunks.length > 0 || KIND_NAMES.has(name)) {
      collections.push(summarize(name, chunks));
    }
  }
  const fileRecords = await store(ctx.caps).list<unknown>(
    ["rag", "file"],
    { limit: 2000, keysOnly: true },
  );
  return {
    service: embedEndpointStatus(),
    ingest: ragIngestStats(),
    namespace: ctx.caps?.namespace ?? "shared",
    live_indexed_files: fileRecords.length,
    totals: {
      collections: collections.filter((c) => c.chunks > 0).length,
      chunks: collections.reduce((n, c) => n + c.chunks, 0),
      docs: collections.reduce((n, c) => n + c.docs, 0),
      chars: collections.reduce((n, c) => n + c.chars, 0),
    },
    collections,
  };
}

export interface AdminChunksQuery {
  collection?: string;
  limit?: number;
  offset?: number;
  q?: string;
}

/** Paged chunk browser across one or all collections, newest first.
 *  Vector is previewed (first 8 values + byte size), never dumped. */
export async function ragAdminChunks(
  ctx: ToolContext,
  query: AdminChunksQuery = {},
) {
  const limit = Math.max(1, Math.min(200, Math.round(query.limit ?? 50)));
  const offset = Math.max(0, Math.round(query.offset ?? 0));
  const q = (query.q ?? "").trim().toLowerCase();
  const names = query.collection
    ? [validName(query.collection)]
    : await collectionNames(ctx);
  const all: Array<{ coll: string; chunk: StoredChunk }> = [];
  for (const name of names) {
    for (const chunk of await loadChunks(ctx, name)) {
      if (
        q &&
        !`${chunk.text ?? ""} ${chunk.doc ?? ""} ${chunk.source ?? ""}`
          .toLowerCase().includes(q)
      ) continue;
      all.push({ coll: name, chunk });
    }
  }
  all.sort((a, b) => (b.chunk.at ?? 0) - (a.chunk.at ?? 0));
  // Context per embedding: solution + project + path + filename + item
  // descriptor, plus neighbouring chunks of the same document.
  const byDoc = new Map<string, StoredChunk[]>();
  for (const { coll, chunk } of all) {
    const k = `${coll}\0${chunk.doc ?? ""}`;
    const arr = byDoc.get(k) ?? [];
    arr.push(chunk);
    byDoc.set(k, arr);
  }
  for (const arr of byDoc.values()) arr.sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));
  const contextOf = (coll: string, c: StoredChunk) => {
    const links = (c.links ?? {}) as Record<string, unknown>;
    const meta = (c.meta ?? {}) as Record<string, unknown>;
    const path = String(links.filePath ?? meta.sourcePath ?? c.doc ?? c.source ?? "");
    const filename = path.split("/").pop() ?? path;
    const gh = /^github\/([^/]+)\/(.*)$/.exec(path);
    const project = gh ? gh[1] : path.includes("/") ? path.split("/")[0] : "(root)";
    const descriptor = String(
      meta.descriptor ?? links.symbol ?? meta.symbol ?? meta.section ?? meta.tool ??
        (links.lineStart ? `lines ${links.lineStart}-${links.lineEnd ?? links.lineStart}` : ""),
    ) || `${c.kind ?? coll} chunk ${c.ord ?? 0}`;
    const siblings = byDoc.get(`${coll}\0${c.doc ?? ""}`) ?? [];
    const i = siblings.findIndex((x) => x.id === c.id);
    const snip = (x?: StoredChunk) => x ? (x.text ?? "").slice(0, 300) : null;
    const stored = (meta.context ?? {}) as Record<string, unknown>;
    return {
      solution: String(stored.solution ?? (gh ? `github/${gh[1]}` : "workspace")),
      project: String(stored.project ?? project),
      path: String(stored.path ?? path),
      filename: String(stored.filename ?? filename),
      descriptor,
      prev: snip(siblings[i - 1]), next: snip(siblings[i + 1]),
      position: i >= 0 ? `${i + 1}/${siblings.length}` : null,
    };
  };
  const page = all.slice(offset, offset + limit).map(({ coll, chunk: c }) => {
    let vecPreview: number[] = [];
    let vecBytes = 0;
    if (c.vec) {
      try {
        const q8 = dequantize(c.vec);
        vecBytes = q8.length;
        vecPreview = [...q8.slice(0, 8)].map((v) =>
          Math.round((v / 127) * 10000) / 10000
        );
      } catch { /* malformed vec: preview stays empty */ }
    }
    return {
      id: c.id,
      collection: coll,
      kind: c.kind ?? (coll.startsWith("rag-") ? coll.slice(4) : "custom"),
      doc: c.doc ?? null,
      source: c.source ?? null,
      ord: c.ord ?? null,
      text: (c.text ?? "").slice(0, 2000),
      chars: c.text?.length ?? 0,
      embed_model: c.embed_model ?? "hash-384",
      dims: c.dims ?? vecBytes,
      vec_bytes: vecBytes,
      vec_preview: vecPreview,
      hash: c.hash ?? c.id,
      at: c.at ? new Date(c.at).toISOString() : null,
      links: c.links ?? null,
      context: contextOf(coll, c),
      meta: c.meta ?? null,
    };
  });
  return {
    total: all.length,
    offset,
    limit,
    returned: page.length,
    chunks: page,
  };
}
