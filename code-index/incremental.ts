/** Incremental index build (Packet G): per-file AST cache.
 *
 *  Full regen re-ran the TypeScript AST extractor over all 526 files
 *  (~4-6s of the ~10-20s regen) even when a packet touched five files.
 *  extractAst is a pure per-file function, so its result is cached in
 *  .code-index/ast-cache.json keyed by (path, content hash) under the
 *  extraction-rules fingerprint: unchanged files skip parsing entirely,
 *  changed/new files re-extract, deleted files drop out. Graph, feature
 *  assignment, routes and rendering then run exactly as in a full build,
 *  so incremental output is byte-identical to full regen for the same
 *  tree (proven in tests/checkin_packet_g_test.ts).
 *
 *  Cache safety: buildGraph/assignFeatures mutate File/Symbol records in
 *  place, so the cache payload is serialized BEFORE assembly and written
 *  after it succeeds — a mutated record can never poison the cache. A
 *  corrupt/stale cache degrades to a full build, never an error.
 */
import { join } from "node:path";
import { extractAst, type AstFileResult } from "./ast.ts";
import { assembleIndex, CACHE_DIR, type BuildOutput } from "./build.ts";
import { collectRepo, type CollectedFile } from "./collect.ts";

/** Cache validity key: only the extraction inputs. Editing render,
 *  features or embeddings must not force a 526-file re-extract; editing
 *  the extractor/collector/types must. */
const AST_RULE_FILES = ["ast.ts", "collect.ts", "types.ts", "utf8.ts"];
let cachedAstRules: string | null = null;
function astRulesFingerprint(): string {
  if (cachedAstRules !== null) return cachedAstRules;
  // Direct FNV over the extraction inputs only — computeFingerprint
  // would drag in every rule file and invalidate on render edits.
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  const feed = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ ((s.charCodeAt(i) + h1) & 0xffff), 0x85ebca6b) >>> 0;
    }
  };
  feed("ast-cache-v1");
  for (const name of AST_RULE_FILES) {
    feed(name);
    try {
      feed(Deno.readTextFileSync(new URL(name, import.meta.url)));
    } catch {
      feed("<unreadable>");
    }
  }
  cachedAstRules = h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  return cachedAstRules;
}

export const AST_CACHE_FILE = "ast-cache.json";

interface AstCachePayload {
  version: 1;
  rules: string;
  entries: Record<string, { hash: string; ast: AstFileResult }>;
}

export interface IncrementalStats {
  files: number;
  cacheHits: number;
  extracted: number;
}

async function loadAstCache(root: string): Promise<AstCachePayload | null> {
  try {
    const parsed = JSON.parse(
      await Deno.readTextFile(join(root, CACHE_DIR, AST_CACHE_FILE)),
    ) as AstCachePayload;
    if (
      !parsed || parsed.version !== 1 || parsed.rules !== astRulesFingerprint() ||
      !parsed.entries || typeof parsed.entries !== "object"
    ) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Assemble from collected files, reusing cached ASTs where the content
 * hash still matches. `persist` writes the refreshed cache (skip for
 * read-only checks). Returns the build plus hit/miss stats.
 */
export async function assembleIncremental(
  root: string,
  collected: Awaited<ReturnType<typeof collectRepo>>,
  opts: { persist?: boolean } = {},
): Promise<{ build: BuildOutput; stats: IncrementalStats }> {
  const cache = await loadAstCache(root);
  const entries: AstCachePayload["entries"] = {};
  let hits = 0;
  const asts = collected.files.map((file: CollectedFile) => {
    const cached = cache?.entries[file.path];
    if (cached && cached.hash === file.hash && cached.ast?.file?.path === file.path) {
      hits++;
      entries[file.path] = cached;
      return cached.ast;
    }
    const ast = extractAst(file);
    entries[file.path] = { hash: file.hash, ast };
    return ast;
  });
  // Serialize before assembly mutates records in place (see header).
  // All-hits means the on-disk cache already holds exactly these
  // entries — skip the multi-MB serialize/write entirely.
  const allHits = cache !== null && hits === collected.files.length &&
    Object.keys(cache.entries).length === collected.files.length;
  const payloadJson = opts.persist === false || allHits ? null : JSON.stringify({
    version: 1,
    rules: astRulesFingerprint(),
    entries,
  } satisfies AstCachePayload);
  const build = assembleIndex(collected, asts);
  if (payloadJson !== null) {
    try {
      await Deno.mkdir(join(root, CACHE_DIR), { recursive: true });
      await Deno.writeTextFile(join(root, CACHE_DIR, AST_CACHE_FILE), payloadJson);
    } catch { /* cache persistence is an optimization, never a failure */ }
  }
  return {
    build,
    stats: { files: collected.files.length, cacheHits: hits, extracted: collected.files.length - hits },
  };
}

/** Collect + incremental assemble in one call (cli build path). */
export async function buildIndexIncremental(
  root: string,
  opts: { persist?: boolean } = {},
): Promise<{ build: BuildOutput; stats: IncrementalStats }> {
  const collected = await collectRepo(root);
  return await assembleIncremental(root, collected, opts);
}
