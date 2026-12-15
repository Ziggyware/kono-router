// Source-code + docs ingestion for the multi-signal RAG index (Packet 2).
//
// Two sources, one write path (D2/D3):
//   1. CODE_INDEX data (code-index/types.ts CodeIndexData — the data behind
//      CODE_INDEX.md): one chunk per symbol, with signature + docstring +
//      file + line range + callers/callees from the call graph.
//   2. Live workspace-VFS reads (toolbox/files/store.ts allManifests +
//      workspaceSig): per-file symbol extraction + doc sectioning, indexed
//      incrementally — only files whose sha changed since the last index
//      are re-embedded; stale chunks for a changed file are removed first.
//
// Dimension rule: the code index embeds at 512 dims; RAG collections are
// 384-dim. Code is NEVER stored at 512 dims here — chunks are built as
// drafts (embed pending) and embedded by the Packet 1 batcher at the RAG
// chain's dims (createRagIngester + ingestDrafts, the same queue/batcher
// chat/tool ingestion uses). There is no second ingestion path.
//
// Ceiling: the 5000-chunk per-collection ceiling is enforced pre-write by
// the batcher, exactly as for chat/tool chunks; overflow is dropped,
// never partially embedded.

import {
  buildChunkDraft,
  collectionForKind,
  isEmptyDocumentText,
  validateScope,
  type RagChunk,
} from "./rag-schema.ts";
import {
  createRagIngester,
  type EmbedFn,
} from "./rag-ingest.ts";
import { listChunksScoped, MAX_CHUNKS } from "./rag.ts";
import { store } from "./store.ts";
import {
  allManifests,
  readAll,
  workspaceSig,
} from "./files/store.ts";
import { chunkText } from "./vec.ts";
import { buildTypeScriptChunks, isTypeScriptPath } from "./rag-ts.ts";
import type { CodeIndexData } from "../code-index/types.ts";
import type { ToolContext } from "./types.ts";

const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|mts|cjs)$/i;
const DOC_EXT = /\.md$/i;
const MAX_BODY_CHARS = 1800;
const MAX_SECTION_CHARS = 1200;

// --- code chunk builder ------------------------------------------------------

export interface CodeChunkInput {
  namespace: string;
  ownerHash?: string;
  filePath: string;
  symbol: string;
  symbolKind?: string;
  signature: string;
  docstring?: string;
  /** Source slice for the symbol (live reads only; index data has none). */
  body?: string;
  lineStart: number;
  lineEnd: number;
  callers?: string[];
  callees?: string[];
  exported?: boolean;
  features?: string[];
  fileSha?: string;
  indexFingerprint?: string;
  at?: number;
}

/** One code chunk (draft — embedding is pending until the batcher embeds
 *  it at the RAG chain's dims). Refuses an incomplete unit: a code chunk
 *  without signature, file, or a sane line range cannot point back at the
 *  code it describes (isCompleteCodeChunk). */
export async function buildCodeChunk(
  input: CodeChunkInput,
): Promise<RagChunk> {
  validateScope({ namespace: input.namespace });
  const signature = (input.signature ?? "").trim();
  if (!signature) throw new Error("RAG code chunk signature is required");
  const filePath = (input.filePath ?? "").trim();
  if (!filePath) throw new Error("RAG code chunk filePath is required");
  if (
    !Number.isInteger(input.lineStart) || !Number.isInteger(input.lineEnd) ||
    input.lineStart < 1 || input.lineEnd < input.lineStart
  ) {
    throw new Error(
      `RAG code chunk line range is invalid: ${input.lineStart}-${input.lineEnd}`,
    );
  }
  const kind = input.symbolKind ?? "function";
  const docstring = (input.docstring ?? "").trim();
  const body = (input.body ?? "").trim().slice(0, MAX_BODY_CHARS);
  const callers = input.callers ?? [];
  const callees = input.callees ?? [];
  const text = [
    `symbol ${input.symbol} (${kind}) — ${filePath}:${input.lineStart}-${input.lineEnd}`,
    signature,
    ...(docstring ? [docstring] : []),
    ...(body ? [body] : []),
    `callers: ${callers.length > 0 ? callers.join(", ") : "(none known)"}`,
    `callees: ${callees.length > 0 ? callees.join(", ") : "(none known)"}`,
  ].join("\n");
  const meta: Record<string, unknown> = {
    signature,
    ...(docstring ? { docstring } : {}),
    symbolKind: kind,
    ...(input.exported !== undefined ? { exported: input.exported } : {}),
    callers,
    callees,
    ...(input.features ? { features: input.features } : {}),
    ...(input.fileSha ? { fileSha: input.fileSha } : {}),
    ...(input.indexFingerprint
      ? { indexFingerprint: input.indexFingerprint }
      : {}),
  };
  return await buildChunkDraft({
    kind: "code",
    namespace: input.namespace,
    ownerHash: input.ownerHash,
    text,
    doc: filePath,
    source: `code:${filePath}#${input.symbol}`,
    ord: input.lineStart,
    links: {
      filePath,
      symbol: input.symbol,
      lineStart: input.lineStart,
      lineEnd: input.lineEnd,
    },
    meta,
    at: input.at,
  });
}

/** One chunk per symbol from CODE_INDEX data. The index carries no source
 *  text, so these chunks carry signature + docstring + graph links only;
 *  live reads (indexWorkspaceCode) add bodies. Chunks are drafts — the
 *  batcher embeds them at RAG dims; no 512-dim vector ever enters a RAG
 *  collection. */
export async function buildCodeChunksFromIndex(
  data: CodeIndexData,
  namespace: string,
  opts: { files?: string[] } = {},
): Promise<RagChunk[]> {
  validateScope({ namespace });
  const wanted = opts.files ? new Set(opts.files) : null;
  const symbols = Object.values(data.symbols).sort((a, b) =>
    a.file.localeCompare(b.file) || a.startLine - b.startLine
  );
  const chunks: RagChunk[] = [];
  for (const sym of symbols) {
    if (wanted && !wanted.has(sym.file)) continue;
    chunks.push(await buildCodeChunk({
      namespace,
      filePath: sym.file,
      symbol: sym.name,
      symbolKind: sym.kind,
      signature: sym.signature,
      docstring: sym.doc,
      lineStart: sym.startLine,
      lineEnd: sym.endLine,
      callers: sym.callers ?? [],
      callees: sym.calls ?? [],
      exported: sym.exported,
      features: sym.features ?? [],
      fileSha: data.files[sym.file]?.hash,
      indexFingerprint: data.fingerprint,
    }));
  }
  return chunks;
}

// --- symbol extraction from live source --------------------------------------

export interface ExtractedSymbol {
  name: string;
  kind: string;
  signature: string;
  docstring: string;
  lineStart: number;
  lineEnd: number;
  exported: boolean;
}

interface DeclPattern {
  kind: string;
  re: RegExp;
}

// Top-level declarations only (column 0, optional `export`/`default`):
// nested functions and class methods are not separate chunks.
const DECLARATIONS: DeclPattern[] = [
  {
    kind: "function",
    re: /^(export\s+)?(default\s+)?(declare\s+)?(async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/,
  },
  {
    kind: "class",
    re: /^(export\s+)?(default\s+)?(declare\s+)?(abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/,
  },
  {
    kind: "interface",
    re: /^(export\s+)?interface\s+([A-Za-z_$][\w$]*)\b/,
  },
  {
    kind: "type",
    re: /^(export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/,
  },
  {
    kind: "enum",
    re: /^(export\s+)?(const\s+)?enum\s+([A-Za-z_$][\w$]*)\b/,
  },
  {
    kind: "const",
    re: /^(export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/,
  },
];

/** Docstring: the JSDoc / line-comment block directly above a declaration. */
function docstringAbove(lines: string[], startIdx: number): string {
  let i = startIdx - 1;
  if (i < 0) return "";
  const above = lines[i].trim();
  if (above.endsWith("*/")) {
    const collected: string[] = [];
    for (; i >= 0; i--) {
      const line = lines[i].trim();
      collected.unshift(
        line.replace(/^\/\*\*?/, "").replace(/\*\/$/, "").replace(/^\*\s?/, "").trim(),
      );
      if (line.startsWith("/*")) break;
    }
    return collected.filter(Boolean).join(" ").slice(0, 600);
  }
  if (above.startsWith("//")) {
    const collected: string[] = [];
    for (; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line.startsWith("//")) break;
      collected.unshift(line.replace(/^\/\/\s?/, "").trim());
    }
    return collected.filter(Boolean).join(" ").slice(0, 600);
  }
  return "";
}

/** End line of a declaration: the line where brace/bracket depth returns
 *  to zero after opening (or the `;` line for a braceless one-liner).
 *  Strings and comments are skipped so braces inside them do not count.
 *  `limitIdx` (next symbol / EOF) bounds the scan. */
function declarationEnd(
  lines: string[],
  startIdx: number,
  limitIdx: number,
): number {
  let depth = 0;
  let sawBrace = false;
  let state: "code" | "block" | "sq" | "dq" | "tq" = "code";
  for (let i = startIdx; i < limitIdx; i++) {
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1] ?? "";
      if (state === "block") {
        if (ch === "*" && next === "/") {
          state = "code";
          j++;
        }
        continue;
      }
      if (state === "sq" || state === "dq" || state === "tq") {
        if (ch === "\\") {
          j++;
          continue;
        }
        const close = state === "sq" ? "'" : state === "dq" ? '"' : "`";
        if (ch === close) state = "code";
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        state = "block";
        j++;
        continue;
      }
      if (ch === "'") {
        state = "sq";
        continue;
      }
      if (ch === '"') {
        state = "dq";
        continue;
      }
      if (ch === "`") {
        state = "tq";
        continue;
      }
      if (ch === "{" || ch === "[" || ch === "(") {
        if (ch === "{") sawBrace = true;
        depth++;
      } else if (ch === "}" || ch === "]" || ch === ")") {
        depth--;
      }
    }
    if (depth === 0 && i > startIdx) return i;
    if (depth === 0 && !sawBrace && line.trimEnd().endsWith(";")) return i;
  }
  return Math.max(startIdx, limitIdx - 1);
}

/** Heuristic top-level symbol scan for TS/JS sources. Signatures are the
 *  declaration line truncated to 180 chars (mirroring code-index). */
export function extractSymbolsFromSource(
  _path: string,
  text: string,
): ExtractedSymbol[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const found: Array<{ idx: number; name: string; kind: string; exported: boolean }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s/.test(line) && !line.startsWith("export ")) continue;
    for (const { kind, re } of DECLARATIONS) {
      const m = re.exec(line);
      if (!m) continue;
      const name = m[m.length - 1];
      if (!name || name === "default") continue;
      found.push({
        idx: i,
        name,
        kind,
        exported: line.startsWith("export "),
      });
      break;
    }
  }
  return found.map((f, n) => {
    const limitIdx = n + 1 < found.length ? found[n + 1].idx : lines.length;
    const endIdx = declarationEnd(lines, f.idx, limitIdx);
    return {
      name: f.name,
      kind: f.kind,
      signature: lines[f.idx].trim().slice(0, 180),
      docstring: docstringAbove(lines, f.idx),
      lineStart: f.idx + 1,
      lineEnd: endIdx + 1,
      exported: f.exported,
    };
  });
}

// --- doc chunking --------------------------------------------------------------

export interface DocSection {
  section: string;
  text: string;
  lineStart: number;
}

/** Split markdown into sections at ATX headings; pre-heading content is
 *  the "(intro)" section. */
export function splitDocSections(text: string): DocSection[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const sections: DocSection[] = [];
  let current: { section: string; lines: string[]; lineStart: number } | null =
    null;
  const flush = () => {
    if (!current) return;
    const body = current.lines.join("\n").trim();
    if (body) {
      sections.push({
        section: current.section,
        text: body,
        lineStart: current.lineStart,
      });
    }
    current = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (m) {
      flush();
      current = { section: m[2].trim(), lines: [lines[i]], lineStart: i + 1 };
    } else {
      if (!current) {
        current = { section: "(intro)", lines: [], lineStart: i + 1 };
      }
      current.lines.push(lines[i]);
    }
  }
  flush();
  return sections;
}

export interface DocChunkInput {
  namespace: string;
  ownerHash?: string;
  path: string;
  text: string;
  /** File sha for incremental re-indexing (matched against stored chunks). */
  fileSha?: string;
  at?: number;
}

/** One chunk per doc section (long sections split at 1200 chars with
 *  overlap). Every chunk carries its source path + section (D3). */
export async function buildDocChunks(
  input: DocChunkInput,
): Promise<RagChunk[]> {
  validateScope({ namespace: input.namespace });
  const path = (input.path ?? "").trim();
  if (!path) throw new Error("RAG doc chunk path is required");
  if (isEmptyDocumentText(input.text)) return [];
  const slug = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
      .slice(0, 48) || "section";
  const chunks: RagChunk[] = [];
  let ord = 0;
  for (const section of splitDocSections(input.text)) {
    const pieces = chunkText(section.text, MAX_SECTION_CHARS, 120);
    for (const piece of pieces) {
      chunks.push(await buildChunkDraft({
        kind: "doc",
        namespace: input.namespace,
        ownerHash: input.ownerHash,
        text: `doc ${path} — section ${section.section}\n${piece}`,
        doc: path,
        source: `doc:${path}#${slug(section.section)}`,
        ord: ord++,
        links: { filePath: path },
        meta: {
          section: section.section,
          sourcePath: path,
          ...(input.fileSha ? { fileSha: input.fileSha } : {}),
        },
        at: input.at,
      }));
    }
  }
  return chunks;
}

// --- workspace VFS drivers -----------------------------------------------------

export interface IndexWorkspaceOptions {
  namespace: string;
  /** Defaults to the shared embedTexts chain. */
  embed?: EmbedFn;
  /** Per-collection ceiling, checked BEFORE embedding (default 5000). */
  maxChunksPerCollection?: number;
}

export interface IndexWorkspaceResult {
  workspaceSig: string;
  filesSeen: number;
  filesIndexed: number;
  filesSkipped: number;
  chunksIndexed: number;
  chunksSkipped: number;
  chunksRemoved: number;
  dropped: number;
}

function requireCtxNamespace(ctx: ToolContext, namespace: string): void {
  validateScope({ namespace });
  const ctxNamespace = ctx.caps?.namespace ?? "shared";
  if (ctxNamespace !== namespace) {
    throw new Error(
      `RAG index namespace "${namespace}" does not match context namespace "${ctxNamespace}"`,
    );
  }
}

async function indexWorkspaceKind(
  ctx: ToolContext,
  opts: IndexWorkspaceOptions,
  kind: "code" | "doc",
  build: (path: string, text: string, sha: string) => Promise<RagChunk[]>,
): Promise<IndexWorkspaceResult> {
  requireCtxNamespace(ctx, opts.namespace);
  const s = store(ctx.caps);
  const manifests = await allManifests(s);
  const sig = await workspaceSig(s, manifests);
  const ext = kind === "code" ? CODE_EXT : DOC_EXT;
  const files = manifests.filter((m) => !m.binary && ext.test(m.path));
  const coll = collectionForKind(kind);
  const existing = await listChunksScoped(ctx, coll, opts.namespace);
  const byFile = new Map<string, { sha: string | undefined; ids: string[] }>();
  for (const c of existing) {
    const fp = c.links?.filePath ?? c.doc;
    if (!fp) continue;
    const entry = byFile.get(fp) ?? { sha: undefined, ids: [] };
    entry.ids.push(c.id);
    const sha = (c.meta as Record<string, unknown> | undefined)?.fileSha;
    if (typeof sha === "string") entry.sha = sha;
    byFile.set(fp, entry);
  }
  const fresh: RagChunk[] = [];
  let filesIndexed = 0;
  let filesSkipped = 0;
  let chunksSkipped = 0;
  let chunksRemoved = 0;
  const decode = new TextDecoder("utf-8");
  for (const m of files) {
    const entry = byFile.get(m.path);
    if (entry && entry.sha === m.sha && entry.ids.length > 0) {
      filesSkipped++;
      chunksSkipped += entry.ids.length;
      continue;
    }
    const bytes = await readAll(s, m);
    const text = decode.decode(bytes);
    if (!text.trim()) continue;
    if (entry) {
      for (const id of entry.ids) {
        await s.del(["rag", "d", coll, id]);
        chunksRemoved++;
      }
    }
    fresh.push(...await build(m.path, text, m.sha));
    filesIndexed++;
  }
  let indexed = 0;
  let dropped = 0;
  if (fresh.length > 0) {
    const ingester = createRagIngester({
      embed: opts.embed,
      maxChunksPerCollection: opts.maxChunksPerCollection ?? MAX_CHUNKS,
    });
    ingester.ingestDrafts(fresh);
    const stats = await ingester.flush();
    indexed = stats.indexed;
    dropped = stats.dropped;
  }
  return {
    workspaceSig: sig,
    filesSeen: files.length,
    filesIndexed,
    filesSkipped,
    chunksIndexed: indexed,
    chunksSkipped,
    chunksRemoved,
    dropped,
  };
}

/** Index workspace code files (VFS) into rag-code, incrementally by file
 *  sha: unchanged files are skipped without re-embedding; a changed file
 *  has its stale chunks removed before its fresh chunks are written. */
export async function indexWorkspaceCode(
  ctx: ToolContext,
  opts: IndexWorkspaceOptions,
): Promise<IndexWorkspaceResult> {
  return await indexWorkspaceKind(ctx, opts, "code", async (path, text, sha) => {
    if (isTypeScriptPath(path)) {
      const rich = await buildTypeScriptChunks(path, text, {
        namespace: opts.namespace,
        fileSha: sha,
      });
      if (rich.length > 0) return rich;
    }
    const symbols = extractSymbolsFromSource(path, text);
    const lines = text.split("\n").length;
    if (symbols.length === 0) {
      return [await buildCodeChunk({
        namespace: opts.namespace,
        filePath: path,
        symbol: "(module)",
        symbolKind: "module",
        signature: `module ${path}`,
        docstring: "",
        body: text.slice(0, MAX_BODY_CHARS),
        lineStart: 1,
        lineEnd: Math.max(1, lines),
        fileSha: sha,
      })];
    }
    const chunks: RagChunk[] = [];
    for (const sym of symbols) {
      const body = text.split("\n").slice(sym.lineStart - 1, sym.lineEnd).join(
        "\n",
      );
      chunks.push(await buildCodeChunk({
        namespace: opts.namespace,
        filePath: path,
        symbol: sym.name,
        symbolKind: sym.kind,
        signature: sym.signature,
        docstring: sym.docstring,
        body,
        lineStart: sym.lineStart,
        lineEnd: sym.lineEnd,
        exported: sym.exported,
        fileSha: sha,
      }));
    }
    return chunks;
  });
}

/** Index workspace markdown files (VFS) into rag-docs, incrementally by
 *  file sha, same skip/remove contract as indexWorkspaceCode. */
export async function indexWorkspaceDocs(
  ctx: ToolContext,
  opts: IndexWorkspaceOptions,
): Promise<IndexWorkspaceResult> {
  return await indexWorkspaceKind(ctx, opts, "doc", async (path, text, sha) => {
    return await buildDocChunks({
      namespace: opts.namespace,
      path,
      text,
      fileSha: sha,
    });
  });
}

// --- repo index driver ---------------------------------------------------------

export interface IndexRepoResult {
  fingerprint: string;
  symbols: number;
  filesIndexed: number;
  filesSkipped: number;
  chunksIndexed: number;
  chunksRemoved: number;
  dropped: number;
}

/** Index CODE_INDEX data into rag-code. A matching fingerprint with the
 *  same chunk count skips re-indexing entirely; a changed fingerprint
 *  removes the previous fingerprint's chunks before writing fresh ones.
 *  VFS-derived chunks (no fingerprint) are never touched. */
export async function indexRepoCodeFromIndex(
  data: CodeIndexData,
  ctx: ToolContext,
  opts: IndexWorkspaceOptions,
): Promise<IndexRepoResult> {
  requireCtxNamespace(ctx, opts.namespace);
  const chunks = await buildCodeChunksFromIndex(data, opts.namespace);
  const existing = await listChunksScoped(ctx, "rag-code", opts.namespace);
  const s = store(ctx.caps);
  const fingerprinted = existing.filter((c) =>
    (c.meta as Record<string, unknown> | undefined)?.indexFingerprint ===
      data.fingerprint
  );
  const files = new Set(chunks.map((c) => c.links?.filePath ?? c.doc)).size;
  if (chunks.length > 0 && fingerprinted.length === chunks.length) {
    return {
      fingerprint: data.fingerprint,
      symbols: chunks.length,
      filesIndexed: 0,
      filesSkipped: files,
      chunksIndexed: 0,
      chunksRemoved: 0,
      dropped: 0,
    };
  }
  let removed = 0;
  for (const c of fingerprinted) {
    await s.del(["rag", "d", "rag-code", c.id]);
    removed++;
  }
  let indexed = 0;
  let dropped = 0;
  if (chunks.length > 0) {
    const ingester = createRagIngester({
      embed: opts.embed,
      maxChunksPerCollection: opts.maxChunksPerCollection ?? MAX_CHUNKS,
    });
    ingester.ingestDrafts(chunks);
    const stats = await ingester.flush();
    indexed = stats.indexed;
    dropped = stats.dropped;
  }
  return {
    fingerprint: data.fingerprint,
    symbols: chunks.length,
    filesIndexed: files,
    filesSkipped: 0,
    chunksIndexed: indexed,
    chunksRemoved: removed,
    dropped,
  };
}

/** Load the repo's code index from disk (code-index/cache.ts) and index it.
 *  Thin wrapper over indexRepoCodeFromIndex; the data path is the tested one. */
export async function indexRepoCode(
  root: string,
  ctx: ToolContext,
  opts: IndexWorkspaceOptions,
): Promise<IndexRepoResult> {
  const { loadEngine } = await import("../code-index/cache.ts");
  const engine = await loadEngine(root);
  return await indexRepoCodeFromIndex(engine.data, ctx, opts);
}
