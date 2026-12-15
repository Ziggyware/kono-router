// Cross-index embedding dedupe: identical content stored in several
// indexes is kept ONCE in the shared index (`rag-shared`); every
// originating index holds a lightweight reference record instead of a
// second copy of text+vector. Reads resolve references back into full
// chunk views carrying the referencing index's own doc/source/ord/
// kind/scope/links/meta, so search, retrieval, and admin views see the
// embedding in each index that references it — stored once.

import { isEmptyDocumentText } from "./rag-schema.ts";
import { store } from "./store.ts";
import { contentId } from "./util.ts";
import type { ToolContext } from "./types.ts";

export const SHARED_COLLECTION = "rag-shared";
const MAX_ROWS = 5000;

export interface SharedRef {
  shared_id: string;
  collection: string;
  id: string;
  doc?: string;
  source?: string;
  ord?: number;
  kind?: string;
  scope?: { namespace?: string; ownerHash?: string };
  links?: unknown;
  meta?: unknown;
  at?: number;
}

export const normalizeEmbedText = (text: string): string =>
  text.replace(/\s+/g, " ").trim();

export async function embedContentKey(text: string): Promise<string> {
  return await contentId(normalizeEmbedText(text));
}

const refKey = (coll: string, id: string) => ["rag", "ref", coll, id];
const sharedKey = (id: string) => ["rag", "d", SHARED_COLLECTION, id];
const byTextKey = (key: string) => ["rag", "shared-by-text", key];

interface ChunkLike {
  id: string;
  coll: string;
  doc: string;
  source: string;
  ord: number;
  text: string;
  vec: string;
  hash: string;
  at: number;
  kind?: string;
  scope?: { namespace?: string; ownerHash?: string };
  links?: unknown;
  embed_model?: string;
  dims?: number;
  meta?: Record<string, unknown>;
}

function refOf(chunk: ChunkLike, sharedId: string): SharedRef {
  return {
    shared_id: sharedId,
    collection: chunk.coll,
    id: chunk.id,
    doc: chunk.doc,
    source: chunk.source,
    ord: chunk.ord,
    kind: chunk.kind,
    scope: chunk.scope,
    links: chunk.links,
    meta: chunk.meta,
    at: chunk.at,
  };
}

async function writeShared(
  ctx: ToolContext,
  keeper: ChunkLike,
  refs: SharedRef[],
): Promise<string> {
  const s = store(ctx.caps);
  const sharedId = await embedContentKey(keeper.text);
  const existing = await s.get<ChunkLike>(sharedKey(sharedId));
  const prevRefs = ((existing?.meta?.shared as { referenced_by?: SharedRef[] })
    ?.referenced_by) ?? [];
  const merged = new Map<string, SharedRef>();
  for (const r of [...prevRefs, ...refs]) {
    merged.set(`${r.collection}\0${r.id}`, r);
  }
  const shared: ChunkLike = {
    ...(existing ?? keeper),
    id: sharedId,
    coll: SHARED_COLLECTION,
    hash: sharedId,
    meta: {
      ...(existing?.meta ?? keeper.meta ?? {}),
      shared: {
        referenced_by: [...merged.values()],
        deduped_at: Date.now(),
      },
    },
  };
  await s.put(sharedKey(sharedId), shared);
  await s.put(byTextKey(sharedId), { shared_id: sharedId });
  for (const ref of refs) {
    await s.put(refKey(ref.collection, ref.id), ref);
  }
  return sharedId;
}

/** Resolve reference records for one collection into full chunk views. */
export async function resolveSharedRefs<T extends ChunkLike>(
  ctx: ToolContext,
  coll: string,
): Promise<T[]> {
  if (coll === SHARED_COLLECTION) return [];
  const s = store(ctx.caps);
  const refs = await s.list<SharedRef>(["rag", "ref", coll], {
    limit: MAX_ROWS,
  });
  const out: T[] = [];
  for (const { value: ref } of refs) {
    if (!ref?.shared_id) continue;
    const shared = await s.get<ChunkLike>(sharedKey(ref.shared_id));
    if (!shared || isEmptyDocumentText(shared.text)) continue;
    out.push({
      ...shared,
      id: ref.id,
      coll,
      doc: ref.doc ?? shared.doc,
      source: ref.source ?? shared.source,
      ord: ref.ord ?? shared.ord,
      kind: ref.kind ?? shared.kind,
      scope: ref.scope ?? shared.scope,
      links: ref.links ?? shared.links,
      meta: { ...(shared.meta ?? {}), ...((ref.meta as Record<string, unknown>) ?? {}), shared_ref: ref.shared_id },
      at: ref.at ?? shared.at,
    } as unknown as T);
  }
  return out;
}

export async function listSharedRefs(
  ctx: ToolContext,
): Promise<SharedRef[]> {
  const rows = await store(ctx.caps).list<SharedRef>(["rag", "ref"], {
    limit: MAX_ROWS,
  });
  return rows.map((r) => r.value).filter(Boolean);
}

/** Write path hook: if this exact content already lives in another
 *  index, migrate both copies into the shared index and reference it
 *  from each. Returns true when the chunk was stored as a reference
 *  (caller must not also write the full row). */
export async function storeChunkSharedIfDuplicate(
  ctx: ToolContext,
  chunk: ChunkLike,
): Promise<boolean> {
  if (chunk.coll === SHARED_COLLECTION || isEmptyDocumentText(chunk.text)) {
    return false;
  }
  const s = store(ctx.caps);
  const key = await embedContentKey(chunk.text);
  const known = await s.get<{ shared_id?: string; coll?: string; id?: string }>(
    byTextKey(key),
  );
  if (known?.shared_id) {
    await writeShared(ctx, chunk, [refOf(chunk, known.shared_id)]);
    return true;
  }
  if (known?.coll && known.id && known.coll !== chunk.coll) {
    const first = await s.get<ChunkLike>(["rag", "d", known.coll, known.id]);
    if (first && normalizeEmbedText(first.text) === normalizeEmbedText(chunk.text)) {
      const sharedId = await writeShared(ctx, first, [
        refOf(first, key),
        refOf(chunk, key),
      ]);
      await s.del(["rag", "d", known.coll, known.id]);
      void sharedId;
      return true;
    }
  }
  if (!known) {
    await s.put(byTextKey(key), { coll: chunk.coll, id: chunk.id });
  }
  return false;
}

export interface DedupeResult {
  applied: boolean;
  groups: number;
  duplicate_rows: number;
  shared_rows: number;
  references: number;
  collections: string[];
  examples: Array<{ text_preview: string; collections: string[]; ids: string[] }>;
}

/** Scan every index; content present in more than one index moves to
 *  the shared index, referenced by each originating index. */
export async function dedupeEmbeddingsAcrossIndexes(
  ctx: ToolContext,
  opts: { apply?: boolean; collections?: string[] } = {},
): Promise<DedupeResult> {
  const s = store(ctx.caps);
  const names = new Set<string>(opts.collections ?? []);
  if (!opts.collections) {
    const registry = await s.list<{ name?: string }>(["rag", "c"], { limit: 200 });
    for (const r of registry) if (r.value?.name) names.add(r.value.name);
    const data = await s.list<unknown>(["rag", "d"], {
      limit: MAX_ROWS,
      keysOnly: true,
    });
    for (const r of data) if (r.key[0]) names.add(r.key[0]);
    for (const kind of ["rag-chat", "rag-tool", "rag-code", "rag-docs", "rag-trace", "rag-eval"]) {
      names.add(kind);
    }
  }
  names.delete(SHARED_COLLECTION);

  const groups = new Map<string, ChunkLike[]>();
  for (const coll of names) {
    const rows = await s.list<ChunkLike>(["rag", "d", coll], { limit: MAX_ROWS });
    for (const { value } of rows) {
      if (!value || isEmptyDocumentText(value.text)) continue;
      if (!value.vec || !value.embed_model || value.embed_model === "pending") {
        continue;
      }
      const key = await embedContentKey(value.text);
      groups.set(key, [...(groups.get(key) ?? []), { ...value, coll }]);
    }
  }

  const dupGroups = [...groups.values()].filter((g) =>
    new Set(g.map((c) => c.coll)).size > 1
  );
  let references = 0;
  if (opts.apply) {
    for (const group of dupGroups) {
      const keeper = [...group].sort((a, b) => a.at - b.at)[0];
      const key = await embedContentKey(keeper.text);
      await writeShared(ctx, keeper, group.map((c) => refOf(c, key)));
      for (const c of group) {
        await s.del(["rag", "d", c.coll, c.id]);
        references++;
      }
    }
  } else {
    references = dupGroups.reduce((n, g) => n + g.length, 0);
  }
  return {
    applied: opts.apply === true,
    groups: dupGroups.length,
    duplicate_rows: dupGroups.reduce((n, g) => n + g.length, 0),
    shared_rows: dupGroups.length,
    references,
    collections: [...new Set(dupGroups.flatMap((g) => g.map((c) => c.coll)))],
    examples: dupGroups.slice(0, 20).map((g) => ({
      text_preview: g[0].text.slice(0, 160),
      collections: [...new Set(g.map((c) => c.coll))],
      ids: g.map((c) => c.id),
    })),
  };
}
