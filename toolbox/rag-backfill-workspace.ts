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
import { buildTypeScriptChunks, isTypeScriptPath } from "./rag-ts.ts";
import { collectionForKind, type RagChunk } from "./rag-schema.ts";
import { store } from "./store.ts";
import { allManifests, readAll } from "./files/store.ts";
import type { CodeIndexData } from "../code-index/types.ts";
import { isBackfillDeadlineError, isBackfillTimeoutError } from "./rag-backfill-deadline.ts";
import {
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
    manifests = await runner.bounded(
      "list workspace files",
      () => opts.workspaceManifests ? opts.workspaceManifests() : allManifests(s),
      runner.readTimeoutMs,
    );
  } catch (e) {
    if (isBackfillDeadlineError(e)) throw e;
    stats.errors.push(`workspace list failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    return stats;
  }
  const files = manifests.filter((m) => !m.binary && ext.test(m.path));
  const existing = await runner.bounded(
    `list existing ${coll} chunks`,
    () => listChunksScoped(ctx, coll, namespace),
    runner.readTimeoutMs,
  );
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
  let stopHeartbeat: (() => void) | undefined;
  for (const m of files) {
    stopHeartbeat?.();
    stopHeartbeat = runner.heartbeat(kind === "code" ? "code" : "docs", stats, m.path);
    if (runner.remaining() <= 0 || stats.scanned >= runner.maxFiles) break;
    runner.checkDeadline(`scan workspace ${kind} files`);
    stats.scanned++;
    record.files_scanned++;
    const entry = byFile.get(m.path);
    if (entry && entry.sha === m.sha && entry.ids.length > 0) {
      stats.dupes += entry.ids.length; // unchanged file: nothing to embed
      await runner.progress(kind === "code" ? "code" : "docs", stats);
      continue;
    }
    let text: string;
    try {
      text = decode.decode(await runner.bounded(
        `read workspace file ${m.path}`,
        () => readAll(s, m),
        runner.readTimeoutMs,
      ));
    } catch (e) {
      if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
      stats.errors.push(`${m.path}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      await runner.progress(kind === "code" ? "code" : "docs", stats);
      continue;
    }
    if (!text.trim()) {
      await runner.progress(kind === "code" ? "code" : "docs", stats);
      continue;
    }
    let drafts: RagChunk[];
    try {
      runner.checkDeadline(`build workspace ${kind} chunks`);
      if (kind === "code") {
        const symbols = extractSymbolsFromSource(m.path, text);
        const lines = text.split("\n").length;
        drafts = isTypeScriptPath(m.path)
          ? await buildTypeScriptChunks(m.path, text, {
            namespace,
            fileSha: m.sha,
          })
          : [];
        if (drafts.length > 0) {
          // Rich TS facets already cover every item; skip symbol chunks.
        } else if (symbols.length === 0) {
          drafts.push(await runner.bounded(
            `build workspace code chunks ${m.path}`,
            () => buildCodeChunk({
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
            }),
            runner.runTimeoutMs,
          ));
        } else {
          for (const sym of symbols) {
            const body = text.split("\n").slice(sym.lineStart - 1, sym.lineEnd).join("\n");
            drafts.push(await runner.bounded(
              `build workspace code chunks ${m.path}`,
              () => buildCodeChunk({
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
              }),
              runner.runTimeoutMs,
            ));
          }
        }
      } else {
        drafts = await runner.bounded(
          `build workspace doc chunks ${m.path}`,
          () => buildDocChunks({ namespace, path: m.path, text, fileSha: m.sha }),
          runner.runTimeoutMs,
        );
      }
      runner.checkDeadline(`build workspace ${kind} chunks`);
    } catch (e) {
      if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
      stats.errors.push(`${m.path}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      await runner.progress(kind === "code" ? "code" : "docs", stats);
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
      await runner.progress(kind === "code" ? "code" : "docs", stats);
      continue;
    }
    if (res.indexed + res.dupes === drafts.length && entry) {
      const freshIds = new Set(drafts.map((d) => d.id));
      for (const id of entry.ids) {
        if (freshIds.has(id)) continue;
        try {
          await runner.bounded(
            `delete stale ${coll} chunk`,
            () => s.del(["rag", "d", coll, id]),
            runner.readTimeoutMs,
          );
        } catch (e) {
          if (isBackfillDeadlineError(e) && !isBackfillTimeoutError(e)) throw e;
          stats.errors.push(`${m.path}: stale chunk ${id.slice(0, 8)} not removed: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
        }
      }
    }
    record.files_indexed++;
    await runner.progress(kind === "code" ? "code" : "docs", stats);
  }
  stopHeartbeat?.();
  if (stats.scanned >= runner.maxFiles && files.length > stats.scanned) {
    runner.boundedStop = true;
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
  const allFiles = [...new Set(
    Object.values(data.symbols).map((sym) => sym.file),
  )].sort((a, b) => a.localeCompare(b));
  const files = allFiles.slice(0, runner.maxFiles);
  if (files.length < allFiles.length) runner.boundedStop = true;
  stats.scanned = files.length;
  record.files_scanned += files.length;
  const chunks = await runner.bounded(
    "build repo code chunks",
    () => buildCodeChunksFromIndex(data, namespace, { files }),
    Math.max(runner.runTimeoutMs, 120_000),
  );
  const existing = await runner.bounded(
    "list existing rag-code chunks",
    () => listChunksScoped(ctx, "rag-code", namespace),
    runner.readTimeoutMs,
  );
  const fingerprinted = existing.filter((c) =>
    (c.meta as Record<string, unknown> | undefined)?.indexFingerprint === data.fingerprint
  );
  if (
    files.length === allFiles.length && chunks.length > 0 &&
    fingerprinted.length === chunks.length
  ) {
    stats.dupes += chunks.length; // same fingerprint, same chunk count: done
    await runner.progress("code", stats, true);
    return stats;
  }
  // Emit in slices so progress/deadline checks land between batches
  // instead of after one repo-sized flush.
  let accounted = 0;
  for (let i = 0; i < chunks.length; i += 64) {
    if (runner.remaining() <= 0) {
      runner.boundedStop = true;
      break;
    }
    const res = await runner.emit(chunks.slice(i, i + 64));
    stats.indexed += res.indexed;
    stats.chunks += res.indexed;
    stats.dupes += res.dupes;
    accounted += res.indexed + res.dupes;
    if (res.failed > 0) {
      stats.errors.push(`repo index ${data.fingerprint}: ${res.failed} chunks failed; stale chunks kept`);
      await runner.progress("code", stats, true);
      return stats;
    }
    await runner.progress("code", stats);
  }
  if (accounted < chunks.length) runner.boundedStop = true;
  if (files.length === allFiles.length && accounted === chunks.length) {
    const freshIds = new Set(chunks.map((c) => c.id));
    const s = store(ctx.caps);
    for (const c of fingerprinted) {
      if (freshIds.has(c.id)) continue;
      await runner.bounded(
        "delete stale rag-code chunk",
        () => s.del(["rag", "d", "rag-code", c.id]),
        runner.readTimeoutMs,
      );
    }
  }
  record.files_indexed += stats.scanned;
  await runner.progress("code", stats, true);
  return stats;
}


export async function loadRepoIndex(root: string): Promise<CodeIndexData> {
  const { loadEngine } = await import("../code-index/cache.ts");
  const engine = await loadEngine(root);
  return engine.data;
}
