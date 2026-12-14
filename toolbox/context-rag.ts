/**
 * Local RAG retrieval for workspace source code, file structures, tool calls,
 * and chat context.
 *
 * No external vector DB: chunks are embedded through the shared embedding
 * chain (configured remote endpoint → local neural MiniLM → hash-384, see
 * toolbox/vector.ts embedTexts), scored with hybrid BM25 + cosine, fused
 * with RRF, and diversified with MMR. Workspace file chunks are cached in
 * KV keyed by workspace signature + embedder model, so repeat requests
 * only re-embed the ephemeral chat/tool pieces.
 */
import { store } from "./store.ts";
import { allManifests, readAll, workspaceSig } from "./files.ts";
import { text, truncate } from "./util.ts";
import { bm25, chunkText, cosineI8, dequantize, hybridRelevance, mmrOrder, quantize } from "./vec.ts";
import { embedTexts } from "./vector.ts";
import type { Json, ToolContext, ToolSpec } from "./types.ts";

type RagChunk = { id: string; source: string; kind: "file" | "structure" | "chat" | "tool" | "note"; text: string; vec: string; ord: number; path?: string };
type RagPiece = Omit<RagChunk, "vec">;

const MAX_FILES = 160;
const MAX_FILE_BYTES = 200_000;
const MAX_TOTAL_BYTES = 1_500_000;
const MAX_CHUNKS = 1200;
const MAX_CHAT_MESSAGES = 40;
const MAX_TOOL_CALLS = 60;
const CACHE_TTL_MS = 3_600_000;

function norm(v: number[]): number[] {
  const m = Math.max(...v, 1e-9);
  return v.map((x) => Math.max(0, x) / m);
}

function structureDoc(manifests: Array<{ path: string; bytes: number; lines: number; mime: string; binary: boolean; mtime: number }>): string {
  const dirs = new Set<string>();
  for (const m of manifests) {
    const parts = m.path.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/") + "/");
  }
  const dirList = [...dirs].sort().slice(0, 300);
  const files = manifests.slice(0, 400).map((m) => `${m.path} (${m.binary ? "binary" : `${m.lines} lines`}, ${m.bytes} B, ${m.mime})`);
  return [
    "WORKSPACE FILE STRUCTURE",
    `Files: ${manifests.length}`,
    `Directories: ${dirList.length}`,
    "Directories:",
    ...dirList.map((d) => `- ${d}`),
    "Files:",
    ...files.map((f) => `- ${f}`),
  ].join("\n");
}

function chunkSource(source: string, kind: RagChunk["kind"], body: string, out: RagPiece[], meta: { path?: string } = {}) {
  const pieces = chunkText(body, 1000, 120);
  for (const [ord, piece] of pieces.entries()) {
    if (out.length >= MAX_CHUNKS) break;
    out.push({
      id: `${kind}:${source}:${ord}`,
      source,
      kind,
      text: piece,
      ord,
      ...(meta.path ? { path: meta.path } : {}),
    });
  }
}

async function embedPieces(pieces: RagPiece[]): Promise<RagChunk[]> {
  if (pieces.length === 0) return [];
  const { vectors } = await embedTexts(pieces.map((p) => p.text));
  return pieces.map((p, i) => ({ ...p, vec: quantize(vectors[i]) }));
}

async function buildWorkspacePieces(ctx: ToolContext): Promise<{ sig: string; pieces: RagPiece[]; filesIndexed: number; totalBytes: number }> {
  const s = store(ctx.caps);
  const all = await allManifests(s);
  const sig = await workspaceSig(s, all);
  const pieces: RagPiece[] = [];
  chunkSource("workspace://structure", "structure", structureDoc(all), pieces);

  // Prefer source-like text files, but include any small text file.
  const textLike = all.filter((m) => !m.binary && m.bytes <= MAX_FILE_BYTES);
  const sorted = textLike.sort((a, b) => {
    const score = (p: string) => (/^(README|index\.|main\.|app\.|routes?\/|engine\/|toolbox\/|ui\/)/i.test(p) ? 0 : 1);
    return score(a.path) - score(b.path) || a.path.localeCompare(b.path);
  }).slice(0, MAX_FILES);

  let totalBytes = 0;
  let filesIndexed = 0;
  for (const m of sorted) {
    if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error("aborted");
    if (totalBytes + m.bytes > MAX_TOTAL_BYTES) continue;
    const body = text(await readAll(s, m));
    if (!body.trim()) continue;
    totalBytes += m.bytes;
    filesIndexed++;
    chunkSource(m.path, "file", `FILE ${m.path}\n${body}`, pieces, { path: m.path });
    if (pieces.length >= MAX_CHUNKS) break;
  }
  return { sig, pieces, filesIndexed, totalBytes };
}

function chatChunks(messages: unknown, out: RagPiece[]) {
  const arr = Array.isArray(messages) ? messages : [];
  for (const [i, raw] of arr.slice(-MAX_CHAT_MESSAGES).entries()) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    const role = String(m.role ?? "message");
    const content = typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
      ? m.content.map((b) => {
          if (!b || typeof b !== "object") return "";
          const bb = b as Record<string, unknown>;
          if (bb.type === "text" && typeof bb.text === "string") return bb.text;
          return "";
        }).filter(Boolean).join("\n")
      : "";
    const toolName = typeof m.name === "string" ? ` ${m.name}` : "";
    const line = `CHAT ${role}${toolName}\n${content}`.trim();
    if (!line) continue;
    chunkSource(`chat://${i}/${role}`, "chat", line, out);
  }
}

function toolCallChunks(toolCalls: unknown, out: RagPiece[]) {
  const arr = Array.isArray(toolCalls) ? toolCalls : [];
  for (const [i, raw] of arr.slice(-MAX_TOOL_CALLS).entries()) {
    if (!raw || typeof raw !== "object") continue;
    const t = raw as Record<string, unknown>;
    const name = String(t.name ?? t.tool ?? "tool");
    const args = typeof t.arguments === "string" ? t.arguments : JSON.stringify(t.arguments ?? t.args ?? {});
    const result = typeof t.result === "string" ? t.result : JSON.stringify(t.result ?? t.output ?? {});
    const status = t.ok === false || t.error ? "error" : "ok";
    const body = `TOOL CALL ${name} (${status})\narguments: ${truncate(args, 4000)}\nresult: ${truncate(result, 4000)}${t.error ? `\nerror: ${truncate(String(t.error), 1000)}` : ""}`;
    chunkSource(`tool://${i}/${name}`, "tool", body, out);
  }
}

function searchChunks(chunks: RagChunk[], query: string, qvec: Int8Array, opts: { k?: number; budgetChars?: number; perHitChars?: number } = {}) {
  const q = query.trim();
  if (!q) return { hits: [] as Json[], usedChars: 0 };
  const lexical = bm25(q, chunks);
  // Raw cosine; -1 marks dimension mismatch (chunk embedded by another
  // model) so hybridRelevance maps it to zero dense signal.
  const dense = chunks.map((c) => {
    const cv = dequantize(c.vec);
    return cv.length === qvec.length ? cosineI8(qvec, cv) : -1;
  });
  const relevance = hybridRelevance(lexical, dense);
  const k = Math.max(1, Math.min(30, Number(opts.k ?? 8)));
  const order = mmrOrder(relevance, chunks.map((c) => {
    const cv = dequantize(c.vec);
    return cv.length === qvec.length ? cv : new Int8Array(qvec.length);
  }), k, 0.7);
  const budget = Math.max(200, Math.min(40_000, Number(opts.budgetChars ?? 6000)));
  const perHit = Math.max(100, Math.min(4000, Number(opts.perHitChars ?? 900)));
  let used = 0;
  const hits: Json[] = [];
  for (const i of order) {
    const c = chunks[i];
    if (!c || used >= budget) break;
    const body = truncate(c.text, Math.min(perHit, budget - used));
    used += body.length;
    hits.push({ source: c.source, kind: c.kind, path: c.path, chunk: c.ord, score: Number(relevance[i].toFixed(4)), lexical: Number(norm(lexical)[i].toFixed(4)), similarity: Number(dense[i].toFixed(4)), text: body });
  }
  return { hits, usedChars: used };
}

export async function retrieveWorkspaceRagContext(ctx: ToolContext, args: {
  query: string;
  k?: number;
  budgetChars?: number;
  includeStructure?: boolean;
  chat?: unknown;
  toolCalls?: unknown;
}): Promise<Json> {
  const started = performance.now();
  const query = String(args.query ?? "");
  // Embed the query first: its model selects the cache namespace, so a
  // cache built under a different embedder is never reused by mistake.
  const qEmb = await embedTexts([query]);
  const qvec = dequantize(quantize(qEmb.vectors[0]));
  const { sig, pieces, filesIndexed, totalBytes } = await buildWorkspacePieces(ctx);
  const s = store(ctx.caps);
  const cacheKey = ["ragws", sig, qEmb.model];
  let chunks: RagChunk[] | null = null;
  const cached = await s.get<{ chunks: RagChunk[] }>(cacheKey).catch(() => null);
  if (cached?.chunks?.length) chunks = cached.chunks;
  if (!chunks) {
    chunks = await embedPieces(pieces);
    await s.put(cacheKey, { chunks }, CACHE_TTL_MS).catch(() => {});
  }
  const ephemeral: RagPiece[] = [];
  chatChunks(args.chat, ephemeral);
  toolCallChunks(args.toolCalls, ephemeral);
  if (ephemeral.length) chunks = [...chunks, ...await embedPieces(ephemeral)];
  const { hits, usedChars } = searchChunks(chunks, query, qvec, { k: args.k, budgetChars: args.budgetChars });
  return {
    ok: true,
    query: args.query,
    embed_model: qEmb.model,
    workspace_sig: sig,
    files_indexed: filesIndexed,
    indexed_bytes: totalBytes,
    indexed_chunks: chunks.length,
    returned: hits.length,
    used_chars: usedChars,
    took_ms: Math.max(0, Math.round(performance.now() - started)),
    hits,
    citations: hits.map((h) => String((h as any).source)),
  };
}

export const contextRagTools: ToolSpec[] = [
  {
    name: "workspace_rag_search", parallelizable: true,
    kind: "rag",
    aliases: ["rag_workspace", "search_workspace_context", "local_rag_search", "codebase_search"],
    description:
      "Local RAG retrieval over the current workspace. Indexes source code, file structure, and optionally chat context/tool calls, then returns the most relevant chunks using hybrid lexical + neural embedding retrieval (RRF + MMR; embedder chain: remote endpoint → local MiniLM → hash-384). Use it before making changes to find the right files, symbols, prior tool results, and conversation context without dumping the whole codebase into the prompt.",
    timeoutMs: 30_000,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to find (symbol, error, feature, file, question)." },
        k: { type: "integer", minimum: 1, maximum: 20, default: 8 },
        budget_chars: { type: "integer", minimum: 200, maximum: 20_000, default: 6000 },
        include_structure: { type: "boolean", default: true },
        chat_context: { type: "array", description: "Optional recent chat messages to include in retrieval.", items: { type: "object" } },
        tool_calls: { type: "array", description: "Optional recent tool call/result records to include in retrieval.", items: { type: "object" } },
      },
      required: ["query"],
      additionalProperties: false,
    },
    run: async (args, ctx) => retrieveWorkspaceRagContext(ctx, {
      query: String(args.query ?? ""),
      k: Number(args.k ?? 8),
      budgetChars: Number(args.budget_chars ?? 6000),
      includeStructure: args.include_structure !== false,
      chat: args.chat_context,
      toolCalls: args.tool_calls,
    }),
  },
  {
    name: "workspace_context_pack", parallelizable: true,
    kind: "rag",
    aliases: ["rag_context_pack", "project_context_pack", "local_context"],
    description:
      "Build a compact local context pack for a task using RAG retrieval over workspace source code, file structure, tool calls, and chat context. Returns a ready-to-use text block with citations. Prefer this when you need grounded context before answering or editing.",
    timeoutMs: 30_000,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The task/question to gather context for." },
        k: { type: "integer", minimum: 1, maximum: 20, default: 8 },
        budget_chars: { type: "integer", minimum: 200, maximum: 20_000, default: 6000 },
        chat_context: { type: "array", items: { type: "object" } },
        tool_calls: { type: "array", items: { type: "object" } },
      },
      required: ["query"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const res = await retrieveWorkspaceRagContext(ctx, {
        query: String(args.query ?? ""),
        k: Number(args.k ?? 8),
        budgetChars: Number(args.budget_chars ?? 6000),
        includeStructure: true,
        chat: args.chat_context,
        toolCalls: args.tool_calls,
      });
      const hits = Array.isArray(res.hits) ? res.hits as Array<Record<string, unknown>> : [];
      const lines = [
        `Local RAG context (workspace sig ${res.workspace_sig}, ${res.files_indexed} files indexed, ${res.indexed_chunks} chunks):`,
        ...hits.map((h, i) => `\n[${i + 1}] ${h.source} (score ${h.score}, ${h.kind})\n${h.text}`),
      ];
      return { ...res, context: lines.join("\n") };
    },
  },
];
