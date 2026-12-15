// Third-party / external knowledge indexing: everything the system reads
// from outside itself (web search results and fetched pages, scholarly /
// entity / package / Q&A research hits, public API GET responses) is
// chunked and indexed into rag-docs with provenance, so later turns can
// retrieve it with rag_search instead of re-fetching. Before this, only
// an explicit learn_topic call indexed external material; web_search /
// web_fetch / research_topic results lived only as one oversized tool
// chunk (mostly beyond the embedder's token window, hence unsearchable
// semantically) and were effectively lost.
//
// Fire-and-forget and never throws: indexing must never fail a fetch.
// Secrets are scrubbed, empty documents are never indexed, and every
// chunk carries title + url + source provenance in text and meta.
// Opt out with KONO_INDEX_EXTERNAL=0.

import { scrubSecrets } from "./rag-chunk-build.ts";
import { ingestRagDrafts } from "./rag-ingest.ts";
import {
  buildChunkDraft,
  isEmptyDocumentText,
  type RagChunk,
} from "./rag-schema.ts";

export interface ExternalDoc {
  title: string;
  url: string;
  /** Origin system: web, wikipedia, openalex, npm, api, … */
  source: string;
  text: string;
  /** Extra provenance (topic/query/year/doi/authors/…). */
  meta?: Record<string, unknown>;
}

const MAX_DOCS = 24;
const MAX_DOC_CHARS = 32_000;
const MAX_CHUNKS = 240;

export function externalIndexingEnabled(): boolean {
  try {
    return Deno.env.get("KONO_INDEX_EXTERNAL") !== "0";
  } catch {
    return true;
  }
}

/** Split external text into overlapping, boundary-aware chunks.
 *  Never emits empty chunks. */
export function chunkExternalText(
  text: string,
  size = 1200,
  overlap = 150,
): string[] {
  const clean = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (isEmptyDocumentText(clean)) return [];
  const out: string[] = [];
  for (let at = 0; at < clean.length;) {
    let end = Math.min(clean.length, at + size);
    if (end < clean.length) {
      const cut = Math.max(
        clean.lastIndexOf("\n\n", end),
        clean.lastIndexOf("\n", end),
        clean.lastIndexOf(". ", end),
      );
      if (cut > at + size / 2) end = cut + 1;
    }
    const piece = clean.slice(at, end).trim();
    if (!isEmptyDocumentText(piece)) out.push(piece);
    if (end >= clean.length) break;
    at = Math.max(at + 1, end - overlap);
  }
  return out;
}

/** Build doc-kind drafts for external documents (exported for tests). */
export async function buildExternalDrafts(
  namespace: string,
  docs: ExternalDoc[],
  at = Date.now(),
): Promise<RagChunk[]> {
  const drafts: RagChunk[] = [];
  for (const doc of docs.slice(0, MAX_DOCS)) {
    if (drafts.length >= MAX_CHUNKS) break;
    const url = (doc.url ?? "").trim();
    const title = (doc.title ?? "").trim() || url;
    if (!url || !/^https?:\/\//i.test(url)) continue;
    const text = scrubSecrets((doc.text ?? "").slice(0, MAX_DOC_CHARS));
    const pieces = chunkExternalText(text);
    for (let i = 0; i < pieces.length && drafts.length < MAX_CHUNKS; i++) {
      drafts.push(await buildChunkDraft({
        kind: "doc",
        namespace,
        text: `${title} (${doc.source}) ${url}\n${pieces[i]}`,
        doc: url,
        source: `ext:${doc.source}:${url}`,
        ord: i,
        at,
        meta: {
          external: true,
          title,
          url,
          source: doc.source,
          fetched_at: at,
          descriptor: `${title} (${doc.source})`,
          ...(doc.meta ?? {}),
        },
      }));
    }
  }
  return drafts;
}

/** Index external documents in the background. Returns chunks queued
 *  (0 when disabled / nothing indexable). Never throws. */
export function indexExternalDocs(
  namespace: string,
  docs: ExternalDoc[],
): void {
  if (!externalIndexingEnabled() || docs.length === 0) return;
  void (async () => {
    try {
      const drafts = await buildExternalDrafts(namespace || "shared", docs);
      if (drafts.length) ingestRagDrafts(drafts);
    } catch {
      // Indexing must never fail the read that produced the material.
    }
  })();
}

// --- system knowledge -------------------------------------------------------
// Information the system itself has available — its tool catalogue and
// its configuration surface — indexed once at boot into the shared
// namespace (content-addressed, so reboots dedupe before embedding and
// cost nothing after the first). rag_search's all-collections mode also
// searches "shared", so every session can find it.

export interface SystemToolInfo {
  name: string;
  description?: string;
  aliases?: string[];
  kind?: string;
  parameters?: unknown;
}

export async function buildSystemKnowledgeDrafts(input: {
  tools: SystemToolInfo[];
  /** Config surface lines: "NAME — description" (names only, no values). */
  configLines?: string[];
  at?: number;
}): Promise<RagChunk[]> {
  const at = input.at ?? Date.now();
  const drafts: RagChunk[] = [];
  for (const tool of input.tools) {
    if (!tool.name) continue;
    const params = tool.parameters
      ? JSON.stringify(tool.parameters).slice(0, 1500)
      : "";
    const text = scrubSecrets(
      `kono tool ${tool.name}${tool.kind ? ` (${tool.kind})` : ""}` +
        (tool.aliases?.length ? ` aliases: ${tool.aliases.join(", ")}` : "") +
        `\n${tool.description ?? ""}${params ? `\nparameters: ${params}` : ""}`,
    );
    if (isEmptyDocumentText(text)) continue;
    drafts.push(await buildChunkDraft({
      kind: "doc",
      namespace: "shared",
      text,
      doc: `system:tool:${tool.name}`,
      source: `system:tool:${tool.name}`,
      ord: 0,
      at,
      meta: {
        system: true,
        title: `tool ${tool.name}`,
        descriptor: `kono tool ${tool.name}`,
      },
    }));
  }
  const config = (input.configLines ?? []).filter((l) => l.trim());
  for (const [i, piece] of chunkExternalText(config.join("\n"), 1400, 100).entries()) {
    drafts.push(await buildChunkDraft({
      kind: "doc",
      namespace: "shared",
      text: `kono configuration environment variables\n${piece}`,
      doc: "system:config",
      source: "system:config",
      ord: i,
      at,
      meta: {
        system: true,
        title: "kono configuration",
        descriptor: "kono configuration environment variables",
      },
    }));
  }
  return drafts;
}

let systemIndexed = false;
/** Boot-time system knowledge index. Idempotent per process. */
export function indexSystemKnowledge(input: {
  tools: SystemToolInfo[];
  configLines?: string[];
}): void {
  if (systemIndexed || !externalIndexingEnabled()) return;
  systemIndexed = true;
  void (async () => {
    try {
      const drafts = await buildSystemKnowledgeDrafts(input);
      if (drafts.length) ingestRagDrafts(drafts);
    } catch {
      // Boot indexing must never fail startup.
    }
  })();
}
