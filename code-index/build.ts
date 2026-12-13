/** End-to-end pipeline: collect → TS AST → graph/SCC → feature assignment → routes → stats. */
import { collectRepo, type CollectedFile } from "./collect.ts";
import { extractAst } from "./ast.ts";
import { buildGraph } from "./graph.ts";
import { assignFeatures, buildStats } from "./features.ts";
import { SPLIT_HISTORY } from "./split-plan.ts";
import type { CodeIndexData, RouteRecord } from "./types.ts";
import { toSourceMap, type SourceMap } from "./utf8.ts";

/** Gitignored local index cache directory (index.json, vectors, AST cache). */
export const CACHE_DIR = ".code-index";

export interface BuildOutput {
  data: CodeIndexData;
  sources: SourceMap;
}

export function sourceMapFromCollected(files: CollectedFile[]): SourceMap {
  return toSourceMap(new Map(files.map((f) => [f.path, f.text] as const)));
}

export const INDEX_RULES_VERSION = "4";

const RULE_FILES = ["ast.ts", "collect.ts", "graph.ts", "features.ts", "embeddings.ts", "split-plan.ts", "build.ts", "render.ts", "types.ts", "utf8.ts", "incremental.ts", "shards.ts"];

let cachedRulesDigest: string | null = null;

/** Hash of the extraction/embedding rules themselves so any rule edit auto-invalidates caches.
 *  Rule files cannot change inside a running process in a way the loaded
 *  code would observe, so read them once instead of on every fingerprint. */
function rulesDigest(): string {
  if (cachedRulesDigest !== null) return cachedRulesDigest;
  const parts: string[] = [INDEX_RULES_VERSION];
  for (const name of RULE_FILES) {
    try { parts.push(name + ":" + Deno.readTextFileSync(new URL(name, import.meta.url))); }
    catch { parts.push(name + ":<unreadable>"); }
  }
  cachedRulesDigest = parts.join("\n");
  return cachedRulesDigest;
}

export function computeFingerprint(files: Array<{ path: string; hash: string }>, uiLoadOrder: string[], openapiHash: string): string {
  // Synchronous non-crypto hash pair (fnv1a 64-bit style over two lanes) for freshness checks.
  const payload = rulesDigest() + "\n" + uiLoadOrder.join(",") + "\nopenapi:" + openapiHash + "\n" +
    [...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => `${f.path}:${f.hash}`).join("\n");
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < payload.length; i++) {
    h1 = Math.imul(h1 ^ payload.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((payload.charCodeAt(i) + h1) & 0xffff), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function assembleIndex(
  collected: { files: CollectedFile[]; uiLoadOrder: string[]; openapiRoutes: Set<string>; openapiHash: string; commit: string },
  prebuiltAsts?: ReturnType<typeof extractAst>[],
): BuildOutput {
  // Incremental builds pass cached ASTs for unchanged files (see
  // incremental.ts); graph/features then run identically either way, so
  // output is byte-identical to a full rescan of the same tree.
  const asts = prebuiltAsts ?? collected.files.map(extractAst);
  const { files, symbols, cycles } = buildGraph(asts, collected.uiLoadOrder);
  const { features, testCases } = assignFeatures(files, symbols);

  const routes: RouteRecord[] = [];
  const seenRoute = new Set<string>();
  for (const s of Object.values(symbols)) {
    if (s.kind !== "route" || files[s.file]?.role === "test" || files[s.file]?.generated) continue;
    for (const r of s.routes) {
      const sp = r.indexOf(" ");
      const method = r.slice(0, sp);
      const path = r.slice(sp + 1);
      const dedupe = `${r}@${s.file}:${s.startLine}`;
      if (seenRoute.has(dedupe)) continue;
      seenRoute.add(dedupe);
      // Point named-handler registrations at the handler implementation itself (e.g. handleMcp).
      const isStub = s.bytes < 200 && !s.signature.includes("=>") && !s.signature.includes("function");
      const handler = isStub ? s.calls.map((id) => symbols[id]).find((h) => h && h.routes.includes(r) && h.kind !== "route") : undefined;
      const target = handler ?? s;
      routes.push({
        method, path, key: r, file: target.file, line: target.startLine, symbolId: target.id,
        openapi: collected.openapiRoutes.has(r),
        feature: target.features[0] ?? s.features[0] ?? featuresByRouteFallback(r, files[s.file]),
      });
    }
  }
  routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));

  const partial = { files, symbols, features, routes, testCases };
  const data: CodeIndexData = {
    version: 1,
    commit: collected.commit,
    builtAt: new Date().toISOString(),
    fingerprint: computeFingerprint(collected.files, collected.uiLoadOrder, collected.openapiHash),
    root: ".",
    stats: buildStats(partial),
    ...partial,
    uiLoadOrder: collected.uiLoadOrder.filter((p) => files[p]),
    cycles,
    splitHistory: SPLIT_HISTORY,
  };
  return { data, sources: sourceMapFromCollected(collected.files) };
}

function featuresByRouteFallback(route: string, file: { features: string[] }): string {
  if (file.features[0]) return file.features[0];
  if (route.includes("/community")) return "community";
  if (route.includes("/images")) return "images";
  if (route.includes("/traces") || route === "GET /health") return "observability";
  if (route.includes("/tools")) return "tool-plane-core";
  return "pages-security";
}

export async function buildIndexFromDisk(root: string): Promise<BuildOutput> {
  const collected = await collectRepo(root);
  return assembleIndex(collected);
}
