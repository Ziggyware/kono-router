// Backfill sources: code + docs from the workspace VFS (Packet 3). Split
// from toolbox/rag-backfill.ts to stay under the 24 KB cohesive ceiling.
//
// Build-then-swap (Packet 2's known limitation was delete-stale-BEFORE-
// building-fresh): fresh drafts are built AND flushed first; stale chunk
// ids for a changed file are deleted only after the flush accounts for
// every fresh draft of that file. A dead embedder leaves stale chunks in
// place as the fallback.
import {
  buildCodeChunk,
  buildCodeChunksFromIndex,
  buildDocChunks,
  extractSymbolsFromSource,
} from "./rag-code.ts";
import { listChunksScoped } from "./rag.ts";
import { collectionForKind, type RagChunk } from "./rag-schema.ts";
import { store } from "./store.ts";
import { allManifests, readAll } from "./files/store.ts";
import type { CodeIndexData } from "../code-index/types.ts";
import {
  DEFAULT_MAX_FILES,
  EMPTY_STATS,
  type BackfillSourceStats,
  type Runner,
} from "./rag-backfill-types.ts";

// --- code + docs sources (VFS, build-then-swap) ------------------------------

const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|mts|cjs)$/i;
const DOC_EXT = /\.md$/i;

interface FileEntry {
  path: string;
  sha: string | undefined;
  ids: string[];
}

/** Build-then-swap for one VFS kind: fresh drafts are built AND flushed
 *  first; stale ids for a changed file are deleted only after the flush
 *  accounts for every fresh draft of that file. */
export async function runWorkspaceKind(
  runner: Runner,
  kind: "code" | "doc",
): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const { ctx, record, opts } = runner;
  const namespace = record.namespace;
  const coll = collectionForKind(kind);
  const s = store(ctx.caps);
  const ext = kind === "code" ? CODE_EXT : DOC_EXT;
  let manifests;
  try {
    manifests = await allManifests(s);
  } catch (e) {
    stats.errors.push(`workspace list failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    return stats;
  }
  const files = manifests.filter((m) => !m.binary && ext.test(m.path));
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const existing = await listChunksScoped(ctx, coll, namespace);
  const byFile = new Map<string, FileEntry>();
  for (const c of existing) {
    const fp = c.links?.filePath ?? c.doc;
    if (!fp) continue;
    const entry = byFile.get(fp) ?? { path: fp, sha: undefined, ids: [] };
    entry.ids.push(c.id);
    const sha = (c.meta as Record<string, unknown> | undefined)?.fileSha;
    if (typeof sha === "string") entry.sha = sha;
    byFile.set(fp, entry);
  }
  const decode = new TextDecoder("utf-8");
  let filesDone = 0;
  for (const m of files) {
    if (runner.remaining() <= 0 || filesDone >= maxFiles) break;
    stats.scanned++;
    record.files_scanned++;
    const entry = byFile.get(m.path);
    if (entry && entry.sha === m.sha && entry.ids.length > 0) {
      stats.dupes += entry.ids.length; // unchanged file: nothing to embed
      filesDone++;
      continue;
    }
    let text: string;
    try {
      text = decode.decode(await readAll(s, m));
    } catch (e) {
      stats.errors.push(`${m.path}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      continue;
    }
    if (!text.trim()) {
      filesDone++;
      continue;
    }
    let drafts: RagChunk[];
    try {
      if (kind === "code") {
        const symbols = extractSymbolsFromSource(m.path, text);
        const lines = text.split("\n").length;
        drafts = [];
        if (symbols.length === 0) {
          drafts.push(await buildCodeChunk({
            namespace,
            filePath: m.path,
            symbol: "(module)",
            symbolKind: "module",
            signature: `module ${m.path}`,
            docstring: "",
            body: text.slice(0, 1800),
            lineStart: 1,
            lineEnd: Math.max(1, lines),
            fileSha: m.sha,
          }));
        } else {
          for (const sym of symbols) {
            const body = text.split("\n").slice(sym.lineStart - 1, sym.lineEnd).join("\n");
            drafts.push(await buildCodeChunk({
              namespace,
              filePath: m.path,
              symbol: sym.name,
              symbolKind: sym.kind,
              signature: sym.signature,
              docstring: sym.docstring,
              body,
              lineStart: sym.lineStart,
              lineEnd: sym.lineEnd,
              exported: sym.exported,
              fileSha: m.sha,
            }));
          }
        }
      } else {
        drafts = await buildDocChunks({ namespace, path: m.path, text, fileSha: m.sha });
      }
    } catch (e) {
      stats.errors.push(`${m.path}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      continue;
    }
    // Flush fresh FIRST; delete stale only when every fresh draft is
    // accounted for (indexed or already present as a dupe).
    const res = await runner.emit(drafts);
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    if (res.failed > 0) {
      stats.errors.push(`${m.path}: ${res.failed} chunks failed to index; stale chunks kept`);
      filesDone++;
      continue;
    }
    if (res.indexed + res.dupes === drafts.length && entry) {
      const freshIds = new Set(drafts.map((d) => d.id));
      for (const id of entry.ids) {
        if (freshIds.has(id)) continue;
        try {
          await s.del(["rag", "d", coll, id]);
        } catch (e) {
          stats.errors.push(`${m.path}: stale chunk ${id.slice(0, 8)} not removed: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
        }
      }
    }
    record.files_indexed++;
    filesDone++;
  }
  return stats;
}

/** Repo CODE_INDEX path for the code source: same build-then-swap, keyed
 *  on the index fingerprint instead of file shas. Runs only when the
 *  caller supplied codeIndexData (or a repoRoot to load it from). */
export async function runRepoCodeSource(
  runner: Runner,
  data: CodeIndexData,
): Promise<BackfillSourceStats> {
  const stats = EMPTY_STATS();
  const { ctx, record } = runner;
  const namespace = record.namespace;
  const chunks = await buildCodeChunksFromIndex(data, namespace);
  stats.scanned = new Set(chunks.map((c) => c.links?.filePath ?? c.doc)).size;
  const existing = await listChunksScoped(ctx, "rag-code", namespace);
  const fingerprinted = existing.filter((c) =>
    (c.meta as Record<string, unknown> | undefined)?.indexFingerprint === data.fingerprint
  );
  if (chunks.length > 0 && fingerprinted.length === chunks.length) {
    stats.dupes += chunks.length; // same fingerprint, same chunk count: done
    return stats;
  }
  const res = await runner.emit(chunks);
  stats.indexed += res.indexed;
  stats.chunks += res.indexed;
  stats.dupes += res.dupes;
  if (res.failed > 0) {
    stats.errors.push(`repo index ${data.fingerprint}: ${res.failed} chunks failed; stale chunks kept`);
    return stats;
  }
  if (res.indexed + res.dupes === chunks.length) {
    const freshIds = new Set(chunks.map((c) => c.id));
    const s = store(ctx.caps);
    for (const c of fingerprinted) {
      if (freshIds.has(c.id)) continue;
      await s.del(["rag", "d", "rag-code", c.id]);
    }
  }
  record.files_indexed += stats.scanned;
  return stats;
}


export async function loadRepoIndex(root: string): Promise<CodeIndexData> {
  const { loadEngine } = await import("../code-index/cache.ts");
  const engine = await loadEngine(root);
  return engine.data;
}
