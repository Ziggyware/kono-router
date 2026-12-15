// Live incremental indexing: everything that becomes available in the
// app is indexed on the server as it arrives — workspace files on
// write/delete (hook in toolbox/files/store.ts), conversation messages
// on save (routes/conversations.ts), on top of the chat-turn / tool-call
// / trace ingestion that already existed. This is NOT backfill: only
// new or changed content is embedded (per-file sha record + per-message
// hash set), so the Dec 13 backfill pause is untouched — old content
// is never bulk-scanned from here. Manual re-index of the whole
// workspace is an explicit admin action (indexWorkspaceLive).

import { allManifests, readAll, setFileIndexHook } from "./files/store.ts";
import {
  buildCodeChunk,
  buildDocChunks,
  extractSymbolsFromSource,
} from "./rag-code.ts";
import {
  createRagIngester,
  ingestChatTurn,
  ingestRagDrafts,
  type EmbedFn,
  type RagIngester,
} from "./rag-ingest.ts";
import { scrubSecrets } from "./rag-chunk-build.ts";
import { buildTypeScriptChunks, isTypeScriptPath } from "./rag-ts.ts";
import { isGitignored, loadGitignoreRules, type GitignoreRule } from "./gitignore.ts";
import {
  buildChunkDraft,
  collectionForKind,
  isEmptyDocumentText,
  type RagChunk,
  type RagKind,
} from "./rag-schema.ts";
import { store } from "./store.ts";
import { chunkText } from "./vec.ts";
import { memoryLevel } from "../engine/memory-governor.ts";
import type { ToolCaps, ToolContext } from "./types.ts";

// --- classification -----------------------------------------------------------

const CODE_EXT = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "mts", "cjs", "py", "rb", "rs", "go",
  "java", "c", "h", "cpp", "cc", "cxx", "hpp", "cs", "php", "swift", "kt",
  "kts", "scala", "lua", "pl", "r", "jl", "ex", "exs", "erl", "hs", "ml",
  "clj", "groovy", "ps1", "psm1", "sh", "bash", "zsh", "fish", "sql",
  "html", "htm", "css", "scss", "sass", "less", "vue", "svelte", "astro",
  "json", "jsonc", "xml", "svg", "yaml", "yml", "toml", "ini", "cfg",
  "conf", "graphql", "gql", "proto", "tf", "dockerfile", "mk", "cmake",
  "gradle", "vim", "el", "lisp", "asm", "s", "sol", "move", "zig", "nim",
  "cr", "d", "pas", "f90", "vb", "fs", "fsx", "m", "mm", "cu", "glsl",
  "hlsl", "wgsl", "shader", "comp", "vert", "frag",
]);
const DOC_EXT = new Set([
  "md", "markdown", "mdx", "txt", "text", "rst", "adoc", "org", "tex", "csv",
  "tsv", "log", "srt", "vtt", "ipynb",
]);
const CODE_EXT_EXTRA = ["gitignore", "dockerignore", "editorconfig", "properties", "env.example", "env.sample", "env.template"];
for (const e of CODE_EXT_EXTRA) CODE_EXT.add(e);
const CODE_NAMES = new Set([
  "dockerfile", "makefile", "cmakelists.txt", "rakefile", "gemfile",
  "procfile", "justfile", "vagrantfile", "brewfile", "podfile",
  ".gitignore", ".dockerignore", ".editorconfig", ".gitattributes",
  ".env.example", ".env.sample", ".env.template",
]);
const DOC_NAMES = new Set(["readme", "license", "licence", "changelog", "authors", "notice", "todo"]);
/** Never index secrets, lockfiles, or generated bundles. */
const SKIP_PATH =
  /(^|\/)(\.env(\..*)?|.*\.(lock|min\.js|min\.css|map|snap))$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|deno\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock)$/i;

export function classifyFile(path: string): "code" | "doc" | null {
  const base = path.split("/").pop()?.toLowerCase() ?? "";
  if (!base) return null;
  // Env templates carry names/defaults only (secrets scrubbed at index
  // time) — they are the configuration surface, not secrets.
  if (CODE_NAMES.has(base)) return "code";
  if (SKIP_PATH.test(path)) return null;
  if (base.startsWith("dockerfile.")) return "code";
  if (DOC_NAMES.has(base) || base.startsWith("readme.") || base.startsWith("license.")) return "doc";
  const ext = base.includes(".") ? base.split(".").pop()! : "";
  if (CODE_EXT.has(ext)) return "code";
  if (DOC_EXT.has(ext)) return "doc";
  return null;
}

/** .gitignore rules for a namespace store; ignored files are never
 *  indexed, and previously indexed copies are purged. */
const gitignoreCache = new Map<string, { at: number; rules: GitignoreRule[] }>();
const GITIGNORE_TTL_MS = 60_000;

async function gitignoreFor(caps: ToolCaps | undefined): Promise<GitignoreRule[]> {
  const ns = caps?.namespace ?? "shared";
  const cached = gitignoreCache.get(ns);
  if (cached && Date.now() - cached.at < GITIGNORE_TTL_MS) return cached.rules;
  const s = store(caps);
  const rules = await loadGitignoreRules(await allManifests(s), (m) => readAll(s, m));
  gitignoreCache.set(ns, { at: Date.now(), rules });
  return rules;
}

const TS_JS = /\.(ts|tsx|js|jsx|mjs|mts|cjs)$/i;
const MAX_FILE_CHARS = 65_536;

/** Chunk drafts for one file's current text. TS/JS get per-symbol code
 *  chunks (same as backfill); other source/data files get line-ranged
 *  code chunks; prose gets doc-section chunks. Secrets scrubbed. */
export async function buildFileChunks(
  namespace: string,
  path: string,
  text: string,
  sha: string,
): Promise<RagChunk[]> {
  const kind = classifyFile(path);
  if (!kind || isEmptyDocumentText(text)) return [];
  const clean = scrubSecrets(text.slice(0, MAX_FILE_CHARS));
  if (kind === "doc") {
    return await buildDocChunks({ namespace, path, text: clean, fileSha: sha });
  }
  // Lines outside every symbol/facet (imports, top-level statements,
  // header comments, wiring) are information too: index them as
  // remainder chunks instead of dropping them.
  const remainder = async (
    covered: Array<{ lineStart: number; lineEnd: number }>,
  ): Promise<RagChunk[]> => {
    const lines = clean.split("\n");
    const inside = new Array<boolean>(lines.length).fill(false);
    for (const r of covered) {
      for (let i = Math.max(0, r.lineStart - 1); i < Math.min(lines.length, r.lineEnd); i++) inside[i] = true;
    }
    const out: RagChunk[] = [];
    let start = -1;
    const flush = async (endExclusive: number) => {
      if (start < 0) return;
      const body = lines.slice(start, endExclusive).join("\n").trim();
      if (body && !isEmptyDocumentText(body)) {
        for (const [ord, piece] of chunkText(body, 1400, 140).entries()) {
          out.push(await buildChunkDraft({
            kind: "code",
            namespace,
            text: `file ${path}:${start + 1}-${endExclusive} (top-level)\n${piece}`,
            doc: path,
            source: `code:${path}#top-level:${start + 1}:${ord}`,
            ord: start + ord,
            links: { filePath: path, lineStart: start + 1, lineEnd: endExclusive },
            meta: { fileSha: sha, sourcePath: path, facet: "top-level" },
          }));
        }
      }
      start = -1;
    };
    for (let i = 0; i < lines.length; i++) {
      if (!inside[i] && start < 0) start = i;
      if (inside[i]) await flush(i);
    }
    await flush(lines.length);
    return out;
  };
  if (isTypeScriptPath(path)) {
    const rich = await buildTypeScriptChunks(path, clean, {
      namespace,
      fileSha: sha,
    });
    if (rich.length > 0) {
      const covered = rich
        .map((c) => c.links)
        .filter((l) => typeof l.lineStart === "number" && typeof l.lineEnd === "number")
        .map((l) => ({ lineStart: l.lineStart!, lineEnd: l.lineEnd! }));
      return [...rich, ...await remainder(covered)];
    }
  }
  if (TS_JS.test(path)) {
    const symbols = extractSymbolsFromSource(path, clean);
    if (symbols.length > 0) {
      const lines = clean.split("\n");
      const chunks: RagChunk[] = [];
      for (const sym of symbols) {
        chunks.push(await buildCodeChunk({
          namespace,
          filePath: path,
          symbol: sym.name,
          symbolKind: sym.kind,
          signature: sym.signature,
          docstring: sym.docstring,
          body: lines.slice(sym.lineStart - 1, sym.lineEnd).join("\n"),
          lineStart: sym.lineStart,
          lineEnd: sym.lineEnd,
          exported: sym.exported,
          fileSha: sha,
        }));
      }
      return [...chunks, ...await remainder(symbols)];
    }
  }
  const pieces = chunkText(clean, 1400, 140);
  const chunks: RagChunk[] = [];
  let line = 1;
  for (const [ord, piece] of pieces.entries()) {
    const span = piece.split("\n").length;
    chunks.push(await buildChunkDraft({
      kind: "code",
      namespace,
      text: `file ${path}:${line}-${line + span - 1}\n${piece}`,
      doc: path,
      source: `code:${path}#${ord}`,
      ord,
      links: { filePath: path, lineStart: line, lineEnd: line + span - 1 },
      meta: { fileSha: sha, sourcePath: path },
    }));
    line += Math.max(1, span - 2); // overlap approx: keep ranges monotonic
  }
  return chunks;
}

// --- per-file index record ----------------------------------------------------
// ["rag","file",path] -> { sha, coll, ids, at }: what live indexing last
// wrote for this file, so a change/delete removes exactly its stale
// chunks without listing a whole collection on every write.

interface FileIndexRecord {
  sha: string;
  coll: string;
  ids: string[];
  at: number;
}
const fileRecordKey = (path: string): string[] => ["rag", "file", path];

export interface IndexFileResult {
  path: string;
  kind: "code" | "doc" | null;
  skipped: boolean;
  chunks: number;
  removed: number;
}

/** Index one file's current text now (manual + live path). Unchanged
 *  sha is a no-op unless force. With an ingester, drafts are enqueued
 *  and the caller flushes; without one they go to the shared ingester
 *  (auto-flush) — the live hook path. */
export async function indexFileText(
  caps: ToolCaps | undefined,
  namespace: string,
  path: string,
  text: string,
  sha: string,
  opts: { force?: boolean; ingester?: RagIngester } = {},
): Promise<IndexFileResult> {
  const s = store(caps);
  const kind = classifyFile(path);
  const prev = await s.get<FileIndexRecord>(fileRecordKey(path));
  const ignoreRules = await gitignoreFor(caps);
  if (!kind || isEmptyDocumentText(text) || (ignoreRules.length && isGitignored(path, ignoreRules))) {
    const removed = await removeFileChunks(caps, path, prev);
    return { path, kind, skipped: true, chunks: 0, removed };
  }
  if (!opts.force && prev?.sha === sha && prev.ids.length > 0) {
    return { path, kind, skipped: true, chunks: prev.ids.length, removed: 0 };
  }
  const drafts = await buildFileChunks(namespace, path, text, sha);
  const coll = collectionForKind(kind);
  const keep = new Set(drafts.map((d) => d.id));
  let removed = 0;
  if (prev) {
    for (const id of prev.ids) {
      if (!keep.has(id)) {
        await s.del(["rag", "d", prev.coll, id]);
        removed++;
      }
    }
  }
  await s.put(fileRecordKey(path), {
    sha,
    coll,
    ids: drafts.map((d) => d.id),
    at: Date.now(),
  } satisfies FileIndexRecord);
  if (drafts.length > 0) {
    if (opts.ingester) opts.ingester.ingestDrafts(drafts);
    else ingestRagDrafts(drafts);
  }
  return { path, kind, skipped: false, chunks: drafts.length, removed };
}

async function removeFileChunks(
  caps: ToolCaps | undefined,
  path: string,
  prev?: FileIndexRecord | null,
): Promise<number> {
  const s = store(caps);
  const record = prev ?? await s.get<FileIndexRecord>(fileRecordKey(path));
  if (!record) return 0;
  for (const id of record.ids) await s.del(["rag", "d", record.coll, id]);
  await s.del(fileRecordKey(path));
  return record.ids.length;
}

/** Manual whole-workspace index (admin): every text file, incremental
 *  by sha unless force. Awaits embedding so the result is real. */
export async function indexWorkspaceLive(
  ctx: ToolContext,
  opts: { force?: boolean; embed?: EmbedFn } = {},
): Promise<{
  filesSeen: number;
  filesIndexed: number;
  filesSkipped: number;
  chunks: number;
  removed: number;
  indexed: number;
  duplicatesSkipped: number;
  failed: number;
}> {
  const namespace = ctx.caps?.namespace ?? "shared";
  const s = store(ctx.caps);
  const manifests = await allManifests(s);
  const ingester = createRagIngester({
    caps: ctx.caps,
    ...(opts.embed ? { embed: opts.embed } : {}),
  });
  let filesIndexed = 0;
  let filesSkipped = 0;
  let chunks = 0;
  let removed = 0;
  const decode = new TextDecoder("utf-8");
  const ignoreRules = await loadGitignoreRules(manifests, (m) => readAll(s, m));
  for (const m of manifests) {
    if (ignoreRules.length && isGitignored(m.path, ignoreRules)) {
      removed += await removeFileChunks(ctx.caps, m.path);
      filesSkipped++;
      continue;
    }
    if (m.binary || !classifyFile(m.path)) {
      filesSkipped++;
      continue;
    }
    const text = decode.decode(await readAll(s, m));
    const r = await indexFileText(ctx.caps, namespace, m.path, text, m.sha, {
      force: opts.force,
      ingester,
    });
    if (r.skipped) filesSkipped++;
    else filesIndexed++;
    chunks += r.chunks;
    removed += r.removed;
  }
  const stats = await ingester.flush();
  return {
    filesSeen: manifests.length,
    filesIndexed,
    filesSkipped,
    chunks,
    removed,
    indexed: stats.indexed,
    duplicatesSkipped: stats.duplicatesSkipped,
    failed: stats.failed,
  };
}

// --- live file hook (debounced, coalesced) ------------------------------------

interface PendingFile {
  caps?: ToolCaps;
  namespace: string;
  path: string;
  text: string;
  sha: string;
  timer: ReturnType<typeof setTimeout>;
}
const pendingFiles = new Map<string, PendingFile>();
const DEBOUNCE_MS = 15_000; // batch bursts of writes into one index pass
const MAX_PENDING_FILES = 64;

/** Caps for the live path: the shared ingester's KV is set at startup;
 *  file records/chunk deletes need the same KV. Set by registerRagRoutes
 *  alongside setRagIngestCaps. */
let liveCaps: ToolCaps | undefined;
export function setLiveIndexCaps(caps: ToolCaps | null): void {
  liveCaps = caps ?? undefined;
}
/** Live caps carry only the KV; the namespace is per-event, and file
 *  records / chunk deletes must land in that namespace's store. */
const capsFor = (namespace: string): ToolCaps => ({
  ...(liveCaps ?? {}),
  namespace,
});

function scheduleFileIndex(
  namespace: string,
  path: string,
  text: string,
  sha: string,
): void {
  const lvl = memoryLevel();
  if (lvl === "shed" || lvl === "critical") return;
  const key = `${namespace}\0${path}`;
  const existing = pendingFiles.get(key);
  if (existing) clearTimeout(existing.timer);
  else if (pendingFiles.size >= MAX_PENDING_FILES) return;
  const boundedText = text.length > MAX_FILE_CHARS ? text.slice(0, MAX_FILE_CHARS) : text;
  const timer = setTimeout(() => {
    pendingFiles.delete(key);
    const cur = memoryLevel();
    if (cur === "shed" || cur === "critical") return;
    void indexFileText(capsFor(namespace), namespace, path, boundedText, sha).catch(() => {});
  }, DEBOUNCE_MS);
  // Never keep a test/CLI process alive for a pending index pass.
  (timer as unknown as { unref?: () => void }).unref?.();
  pendingFiles.set(key, { namespace, path, text: boundedText, sha, timer });
}

/** Flush pending live file indexing immediately (tests / shutdown). */
export async function flushLiveFileIndex(): Promise<void> {
  const pending = [...pendingFiles.values()];
  pendingFiles.clear();
  for (const p of pending) {
    clearTimeout(p.timer);
    await indexFileText(capsFor(p.namespace), p.namespace, p.path, p.text, p.sha).catch(
      () => {},
    );
  }
}

let hookInstalled = false;
/** Wire putFile/removeFile -> incremental index. Idempotent. */
export function installLiveFileIndexing(): void {
  if (hookInstalled) return;
  hookInstalled = true;
  setFileIndexHook((ev) => {
    try {
      if (ev.type === "delete") {
        const key = `${ev.namespace}\0${ev.path}`;
        const existing = pendingFiles.get(key);
        if (existing) {
          clearTimeout(existing.timer);
          pendingFiles.delete(key);
        }
        void removeFileChunks(capsFor(ev.namespace), ev.path).catch(() => {});
        return;
      }
      if (ev.path === ".gitignore" || ev.path.endsWith("/.gitignore")) {
        gitignoreCache.delete(ev.namespace);
        void (async () => {
          const caps = capsFor(ev.namespace);
          const rules = await gitignoreFor(caps);
          if (!rules.length) return;
          for (const m of await allManifests(store(caps))) {
            if (isGitignored(m.path, rules)) await removeFileChunks(caps, m.path);
          }
        })().catch(() => {});
        return;
      }
      if (ev.binary || !classifyFile(ev.path)) return;
      scheduleFileIndex(ev.namespace, ev.path, ev.text, ev.sha);
    } catch {
      // Indexing must never fail a file write.
    }
  });
}

// --- conversation-save indexing ------------------------------------------------
// Saves carry the whole conversation; only messages whose hash this
// process has not seen for that conversation are enqueued (the chunk
// ids are content-addressed too, so a restart re-enqueue dedupes at
// write time). Bounded memory: LRU of conversations, capped hash sets.

const seenMessages = new Map<string, Set<string>>();
const MAX_TRACKED_CONVERSATIONS = 64;
const MAX_TRACKED_MESSAGES = 1000;

async function messageHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)].slice(0, 12)
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

function flattenSavedMessage(m: unknown): { role: string; content: string } | null {
  if (!m || typeof m !== "object") return null;
  const rec = m as Record<string, unknown>;
  const role = typeof rec.role === "string" && rec.role ? rec.role : "user";
  const content = rec.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content
      .filter((p) => p && typeof p === "object")
      .map((p) => {
        const part = p as Record<string, unknown>;
        return (part.type === "text" || part.type === "refusal") &&
            typeof part.text === "string"
          ? part.text
          : typeof part.text === "string" && part.type === undefined
          ? part.text
          : "";
      })
      .join("");
  } else if (typeof rec.text === "string") text = rec.text;
  if (!text.trim()) return null;
  return { role, content: text };
}

/** Index new messages from a conversation save. Fire-and-forget;
 *  returns how many were newly enqueued. */
export async function indexConversationMessages(input: {
  namespace: string;
  ownerHash?: string;
  conversationId: string;
  messages: unknown[];
}): Promise<number> {
  try {
    const key = `${input.namespace}\0${input.conversationId}`;
    let seen = seenMessages.get(key);
    if (!seen) {
      seen = new Set();
      seenMessages.set(key, seen);
      if (seenMessages.size > MAX_TRACKED_CONVERSATIONS) {
        const oldest = seenMessages.keys().next().value;
        if (oldest !== undefined && oldest !== key) {
          seenMessages.delete(oldest);
        }
      }
    }
    const fresh: Array<{ role: string; content: string }> = [];
    for (const m of input.messages) {
      const flat = flattenSavedMessage(m);
      if (!flat) continue;
      const hash = await messageHash(`${flat.role}\0${flat.content}`);
      if (seen.has(hash)) continue;
      seen.add(hash);
      fresh.push(flat);
    }
    if (seen.size > MAX_TRACKED_MESSAGES) {
      // Keep the newest half; chunk-id dedupe covers the rest.
      const keep = [...seen].slice(-MAX_TRACKED_MESSAGES / 2);
      seenMessages.set(key, new Set(keep));
    }
    if (fresh.length === 0) return 0;
    ingestChatTurn({
      namespace: input.namespace,
      runId: `conv:${input.conversationId}`,
      ...(input.ownerHash ? { ownerHash: input.ownerHash } : {}),
      conversationId: input.conversationId,
      messages: fresh,
    });
    return fresh.length;
  } catch {
    return 0; // indexing must never fail a save
  }
}

export type { RagKind };
