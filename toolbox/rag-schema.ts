// Multi-signal RAG index schema (Packet 1 of RAG EVERYTHING).
//
// Every retrievable unit is a RagChunk: one source kind per collection,
// scoped to a namespace, linked back to the conversation / run / tool call /
// file it came from, and stamped with the embedder that produced its vector
// (hash-384 and MiniLM are both 384-dim, so dims alone cannot tell two
// models apart — per-chunk embed_model + dims is mandatory).
//
// Drafts (from buildChunkDraft) carry embed_model "pending" and dims 0 until
// the batcher in toolbox/rag-ingest.ts embeds them; a draft is NOT a valid
// stored chunk (see isValidRagChunk).

import { contentId } from "./util.ts";
import type { Json } from "./types.ts";

export type RagKind = "chat" | "tool" | "code" | "doc" | "trace" | "eval";

/** One collection per source kind, under the chunk's namespace. The
 *  user-facing `default` collection is deliberately NOT a kind collection:
 *  documents pasted via the dashboard keep working untouched. */
export const RAG_KIND_COLLECTIONS: Record<RagKind, string> = {
  chat: "rag-chat",
  tool: "rag-tool",
  code: "rag-code",
  doc: "rag-docs",
  trace: "rag-trace",
  eval: "rag-eval",
};

export const RAG_KINDS: RagKind[] = Object.keys(
  RAG_KIND_COLLECTIONS,
) as RagKind[];

/** Scope is the tenancy boundary. `namespace` is REQUIRED and enforced at
 *  the RAG layer itself (search and index never rely on the store layer for
 *  it). `ownerHash` is recorded where known (chat/checkpoint world) for
 *  audit and future joins; it is NEVER a key by itself. */
export interface RagScope {
  namespace: string;
  ownerHash?: string;
}

/** Links back to the source, so a hit returns context, not an orphan.
 *  D3: a message chunk carries its neighbours; a tool chunk carries its call;
 *  a code chunk carries file + symbol + line range. */
export interface RagLinks {
  conversationId?: string;
  runId?: string;
  messageId?: string;
  prevMessageId?: string;
  nextMessageId?: string;
  toolCallId?: string;
  filePath?: string;
  symbol?: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface RagChunk {
  id: string;
  coll: string;
  doc: string;
  source: string;
  ord: number;
  text: string;
  /** Base64 int8 vector (see toolbox/vec.ts quantize); "" while pending. */
  vec: string;
  hash: string;
  at: number;
  kind: RagKind;
  scope: RagScope;
  links: RagLinks;
  /** Embedder that produced `vec` ("pending" until the batcher embeds). */
  embed_model: string;
  /** Vector dimensions of `vec` (0 while pending). */
  dims: number;
  /** Per-kind payload: tool outcome { success, durationMs, errorKind? },
   *  code { signature, docstring }, … */
  meta?: Json;
}

export function collectionForKind(kind: RagKind): string {
  const coll = (RAG_KIND_COLLECTIONS as Record<string, string | undefined>)[
    kind
  ];
  if (!coll) throw new Error(`unknown RAG chunk kind: ${String(kind)}`);
  return coll;
}

/** A scope without a non-blank namespace string is refused, loudly. */
export function validateScope(scope: unknown): asserts scope is RagScope {
  if (!scope || typeof scope !== "object") {
    throw new Error("RAG chunk scope is required");
  }
  const ns = (scope as { namespace?: unknown }).namespace;
  if (typeof ns !== "string" || !ns.trim()) {
    throw new Error("RAG chunk scope.namespace is required");
  }
}

/** Scope identity is the namespace alone: two scopes with the same
 *  namespace but different ownerHash are the SAME scope, because ownerHash
 *  is audit-only and never a key. */
export function scopeKey(scope: RagScope): string {
  validateScope(scope);
  return scope.namespace.trim();
}

/** A stored chunk is valid only with a kind, a namespace scope, embed info
 *  naming the model that produced its vector, a collection, and non-empty
 *  text. (A draft — embed_model "pending", dims 0 — is not valid yet.) */
export function isValidRagChunk(chunk: unknown): chunk is RagChunk {
  if (!chunk || typeof chunk !== "object") return false;
  const c = chunk as Partial<RagChunk>;
  if (typeof c.id !== "string" || !c.id) return false;
  if (typeof c.coll !== "string" || !c.coll.trim()) return false;
  if (typeof c.text !== "string" || !c.text.trim()) return false;
  if (!c.kind || !(c.kind in RAG_KIND_COLLECTIONS)) return false;
  if (typeof c.embed_model !== "string" || !c.embed_model.trim()) {
    return false;
  }
  if (typeof c.dims !== "number" || !(c.dims > 0)) return false;
  try {
    validateScope(c.scope);
  } catch {
    return false;
  }
  return true;
}

export function assertRagChunk(chunk: unknown): asserts chunk is RagChunk {
  if (!isValidRagChunk(chunk)) {
    throw new Error(
      "invalid RAG chunk: kind, scope, embed info, collection and non-empty text are required",
    );
  }
}

/** Content-addressed chunk id: the same kind + text + links (+ namespace)
 *  always hashes to the same id, so re-indexing is free, while the same
 *  text in another run — or another namespace — is a different chunk and
 *  its links survive. Canonicalised (sorted link keys) before hashing. */
export async function chunkIdFor(input: {
  kind: RagKind;
  text: string;
  links?: RagLinks;
  namespace?: string;
}): Promise<string> {
  const links = input.links ?? {};
  const sortedLinks: Record<string, unknown> = {};
  for (const key of Object.keys(links).sort()) {
    const value = (links as Record<string, unknown>)[key];
    if (value !== undefined) sortedLinks[key] = value;
  }
  return await contentId(JSON.stringify({
    kind: input.kind,
    text: input.text,
    links: sortedLinks,
    ...(input.namespace ? { namespace: input.namespace } : {}),
  }));
}

export interface ChunkDraftInput {
  kind: RagKind;
  namespace: string;
  ownerHash?: string;
  text: string;
  doc?: string;
  source?: string;
  ord?: number;
  links?: RagLinks;
  meta?: Json;
  at?: number;
}

/** Build a draft chunk. Refuses a missing namespace BEFORE any work.
 *  The draft is content-addressed and lands in its kind collection, but its
 *  embedding is pending: embed_model "pending", dims 0, vec "" — the
 *  batcher fills those in at write time. */
/** Empty document: no letters or digits at all (blank, whitespace, or
 *  punctuation/markup only). Such documents are never indexed. */
export function isEmptyDocumentText(text: unknown): boolean {
  return typeof text !== "string" || !/[\p{L}\p{N}]/u.test(text);
}

export async function buildChunkDraft(
  input: ChunkDraftInput,
): Promise<RagChunk> {
  validateScope({ namespace: input.namespace, ownerHash: input.ownerHash });
  if (typeof input.text !== "string" || !input.text.trim()) {
    throw new Error("RAG chunk text is required");
  }
  const coll = collectionForKind(input.kind);
  const doc = input.doc ?? input.links?.runId ??
    input.links?.conversationId ?? "inline";
  const source = input.source ?? `${input.kind}:${doc}`;
  const id = await chunkIdFor({
    kind: input.kind,
    text: input.text,
    links: input.links,
    namespace: input.namespace,
  });
  return {
    id,
    coll,
    doc,
    source,
    ord: input.ord ?? 0,
    text: input.text,
    vec: "",
    hash: id,
    at: input.at ?? Date.now(),
    kind: input.kind,
    scope: {
      namespace: input.namespace.trim(),
      ...(input.ownerHash ? { ownerHash: input.ownerHash } : {}),
    },
    links: input.links ?? {},
    embed_model: "pending",
    dims: 0,
    ...(input.meta ? { meta: input.meta } : {}),
  };
}

/** A code chunk is complete only with a signature + file + line range —
 *  otherwise a hit cannot point back at the code it describes. */
export function isCompleteCodeChunk(chunk: unknown): chunk is RagChunk {
  if (!isValidRagChunk(chunk) || chunk.kind !== "code") return false;
  const meta = chunk.meta as Json | undefined;
  if (typeof meta?.signature !== "string" || !meta.signature.trim()) {
    return false;
  }
  const links = chunk.links;
  if (typeof links?.filePath !== "string" || !links.filePath) return false;
  if (
    typeof links?.lineStart !== "number" ||
    typeof links?.lineEnd !== "number"
  ) return false;
  return links.lineEnd >= links.lineStart;
}

/** A tool chunk is complete only with call + result (both in its text, per
 *  D3) + a recorded outcome: success flag and duration. */
export function isCompleteToolChunk(chunk: unknown): chunk is RagChunk {
  if (!isValidRagChunk(chunk) || chunk.kind !== "tool") return false;
  const meta = chunk.meta as Json | undefined;
  if (typeof meta?.success !== "boolean") return false;
  if (typeof meta?.durationMs !== "number" || meta.durationMs < 0) {
    return false;
  }
  return true;
}

/** Loop guard (D5): RAG output must never be indexed as if it were source
 *  material. Recognised by origin (`rag`, `rag_*` — the rag_search /
 *  rag_index / rag_collections tools and the injected context) and by the
 *  injected-context marker text (`[Local RAG context …]` / `Local RAG
 *  context (…)`). */
export function isRagSourced(
  input: { origin?: string; text?: string } | null | undefined,
): boolean {
  if (!input) return false;
  const origin = input.origin ?? "";
  if (origin === "rag" || origin.startsWith("rag_")) return true;
  const text = input.text ?? "";
  if (text.includes("Local RAG context")) return true;
  return false;
}
