/**
 * Agent CLI for the Kono code index + local embeddings engine.
 *
 *   deno task index                        rebuild CODE_INDEX.md + CODE_INDEX/ shards + .code-index/ cache (incremental AST cache)
 *   deno task index:check                  verify root + shards are fresh for current sources
 *   deno task idx overview                 ≤4 KB repo + feature summary
 *   deno task idx query "<text>" [--source] [--k 6] [--kinds symbol,file,feature,test]
 *   deno task idx feature <id|description> feature → files, functions, routes, tests
 *   deno task idx symbol <file#name|name> [--no-source]
 *   deno task idx file <path>              file card (imports, globals, symbols, features)
 *   deno task idx routes [filter]          HTTP routes → handler file:line + OpenAPI parity
 *   deno task idx cycles                   runtime import SCCs + UI load-order hazards
 *   deno task idx split-plan [file]        call-graph coupling per section for files >16 KB
 *   deno task idx mcp                      stdio MCP server exposing the index as agent tools
 */
import { dirname, join } from "node:path";
import { saveCache, loadEngine, type LoadedEngine } from "./cache.ts";
import { buildIndexIncremental } from "./incremental.ts";
import { renderIndexShards, type IndexShard } from "./shards.ts";
import { buildEmbeddings, hybridSearch } from "./embeddings.ts";
import {
  renderComponentMap, renderFeatureBrief, renderFileCard, renderOverview, renderQueryHits, renderSymbolBrief,
} from "./render.ts";
import { analyzeSplitCandidate, recommendSplits } from "./split-plan.ts";
import { FEATURE_RULES } from "./features.ts";
import { byteLength, clipUtf8, sliceUtf8 } from "./utf8.ts";
import { startMcpServer } from "./mcp.ts";

export interface ParsedArgs {
  cmd: string;
  positional: string[];
  flags: { json: boolean; source: boolean; maxBytes: number; k: number; kinds?: string[]; root: string };
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  let json = false, source = false, maxBytes = 4096, k = 6, root = ".";
  let kinds: string[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--source") source = true;
    else if (a === "--no-source") source = false;
    else if (a === "--max-bytes") maxBytes = Math.max(256, Number(argv[++i]) || 4096);
    else if (a === "--k") k = Math.max(1, Math.min(50, Number(argv[++i]) || 6));
    else if (a === "--kinds") kinds = (argv[++i] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    else if (a === "--root") root = argv[++i] ?? ".";
    else if (a.startsWith("--")) { /* ignore unknown flags rather than crashing agent loops */ }
    else positional.push(a);
  }
  const known = new Set(["build", "check", "overview", "features", "feature", "query", "symbol", "file", "routes", "cycles", "split-plan", "mcp", "help"]);
  const cmd = positional.length && known.has(positional[0]) ? positional.shift()! : "build";
  return { cmd, positional, flags: { json, source, maxBytes, k, kinds, root } };
}

function emit(text: string, asJson: boolean, payload?: unknown, maxBytes = 4096) {
  if (!asJson) { console.log(text); return; }
  if (payload === undefined) { console.log(JSON.stringify({ text: clipUtf8(text, maxBytes - 16) }, null, 1)); return; }
  let value: unknown = payload;
  let raw = JSON.stringify(value, null, 1);
  if (Array.isArray(payload) && byteLength(raw) > maxBytes) {
    const items = [...payload];
    while (items.length > 1 && byteLength(JSON.stringify({ total: payload.length, items }, null, 1)) > maxBytes - 80) items.pop();
    value = { total: payload.length, returned: items.length, clipped: true, items };
    raw = JSON.stringify(value, null, 1);
  }
  if (byteLength(raw) > maxBytes) {
    raw = JSON.stringify({ clipped: true, originalBytes: byteLength(raw), text: clipUtf8(text, maxBytes - 96) }, null, 1);
  }
  console.log(raw);
}

function normalizeCommitLine(md: string): string {
  return md.replace(/\*\*Commit:\*\* `[^`]+`/, "**Commit:** `<any>`");
}

/** Existing shard files under CODE_INDEX/ (repo-relative, .md only). */
async function listShardFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries: Deno.DirEntry[];
    try {
      entries = [];
      for await (const e of Deno.readDir(dir)) entries.push(e);
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory) await walk(join(dir, e.name), childRel);
      else if (e.isFile && e.name.endsWith(".md")) out.push(`CODE_INDEX/${childRel}`);
    }
  };
  await walk(join(root, "CODE_INDEX"), "");
  return out.sort();
}

/** Write only shards whose content changed; delete stale shard files.
 *  Returns the changed paths so checkin payloads stay visible. */
async function writeShards(root: string, shards: IndexShard[]): Promise<{ changed: string[]; removed: string[] }> {
  const changed: string[] = [];
  for (const shard of shards) {
    const target = join(root, shard.path);
    let existing: string | null = null;
    try { existing = await Deno.readTextFile(target); } catch { /* new shard */ }
    if (existing === shard.content) continue;
    await Deno.mkdir(dirname(target), { recursive: true });
    await Deno.writeTextFile(target, shard.content);
    changed.push(shard.path);
  }
  const expected = new Set(shards.map((s) => s.path));
  const removed: string[] = [];
  for (const path of await listShardFiles(root)) {
    if (!expected.has(path)) {
      await Deno.remove(join(root, path)).catch(() => undefined);
      removed.push(path);
    }
  }
  return { changed, removed };
}

function renderRoutes(engine: LoadedEngine, filter: string, maxBytes: number): string {
  const rows = engine.data.routes.filter((r) => !filter || r.key.toLowerCase().includes(filter.toLowerCase()) || r.file.includes(filter));
  const out = [`# HTTP routes (${rows.length}${filter ? ` matching "${filter}"` : ""})`];
  for (const r of rows) out.push(`- ${r.key} -> ${r.file}:${r.line} [${r.feature}]${r.openapi ? "" : " (NOT in openapi.json)"}`);
  return clipUtf8(out.join("\n"), maxBytes);
}

function renderCycles(engine: LoadedEngine, maxBytes: number): string {
  const out = ["# Runtime module cycles (non-type-only local imports)"];
  if (!engine.data.cycles.length) out.push("None.");
  for (const c of engine.data.cycles) out.push(`- SCC (${c.length}): ${c.join(" <-> ")}`);
  out.push("", "# Classic-script load-order hazards");
  let hazards = 0;
  for (const p of engine.data.uiLoadOrder) {
    const f = engine.data.files[p];
    if (f?.evalOrderHazards.length) { hazards += f.evalOrderHazards.length; out.push(`- ${p}: ${f.evalOrderHazards.join("; ")}`); }
  }
  if (!hazards) out.push(`0 hazards across ${engine.data.uiLoadOrder.length} classic UI scripts.`);
  return clipUtf8(out.join("\n"), maxBytes);
}

function renderSplitPlan(engine: LoadedEngine, fileArg: string | undefined, maxBytes: number): string {
  const list = fileArg
    ? (engine.data.files[fileArg] ? [engine.data.files[fileArg]] : Object.values(engine.data.files).filter((f) => f.path.endsWith(fileArg))).map((f) => analyzeSplitCandidate(f, engine.data))
    : recommendSplits(engine.data);
  if (!list.length) return fileArg ? `No file matching "${fileArg}".` : "No app source files exceed the 16 KB split threshold.";
  const out = [`# Split plan (${list.length} file${list.length === 1 ? "" : "s"})`];
  for (const a of list) {
    out.push(``, `## ${a.file} — ${a.bytes} B, ${a.lines} lines [${a.priority}]`, a.reason);
    for (const c of a.clusters) {
      out.push(`- "${c.section}" · ${c.bytes} B · ${c.symbols.length} syms · internal edges in=${c.inbound} out=${c.outbound}` +
        (c.sharedState.length ? ` · shared state: ${c.sharedState.join(", ")}` : " · no cross-cluster state") +
        (c.externalConsumers.length ? ` · used by: ${c.externalConsumers.map((e) => `${e.file} (${e.symbols.slice(0, 4).join("/")})`).join("; ")}` : " · file-private"));
    }
  }
  return clipUtf8(out.join("\n"), maxBytes);
}

function featureBriefViaEmbeddings(engine: LoadedEngine, query: string, maxBytes: number): string {
  if (engine.data.features[query]) return renderFeatureBrief(engine.data, query, maxBytes);
  const direct = Object.values(engine.data.features).find((f) => f.id.includes(query.toLowerCase()) || f.title.toLowerCase().includes(query.toLowerCase()));
  if (direct) return renderFeatureBrief(engine.data, direct.id, maxBytes);
  const q = query.toLowerCase();
  const byKeyword = FEATURE_RULES.map((r) => ({ id: r.id, hits: r.keywords.filter((k) => q.includes(k.toLowerCase())).length }))
    .filter((x) => x.hits > 0).sort((a, b) => b.hits - a.hits)[0];
  if (byKeyword) return renderFeatureBrief(engine.data, byKeyword.id, maxBytes);
  const hits = hybridSearch(engine.emb, query, { k: 1, kinds: ["feature"] });
  if (hits[0] && hits[0].score > 0.08) {
    return `[feature matched via embeddings: ${hits[0].id}, score ${hits[0].score.toFixed(3)}]\n` +
      renderFeatureBrief(engine.data, hits[0].id, Math.max(256, maxBytes - 80));
  }
  return renderFeatureBrief(engine.data, query, maxBytes);
}

export async function runCli(argv: string[]): Promise<number> {
  const { cmd, positional, flags } = parseArgs(argv);
  const root = flags.root;
  if (cmd === "help") {
    console.log("Commands: build | check | overview | features | feature <id|text> | query <text> [--source] | symbol <id|name> [--no-source] | file <path> | routes [filter] | cycles | split-plan [file] | mcp\nFlags: --json --max-bytes N (default 4096) --k N --kinds symbol,file,feature,test --root DIR");
    return 0;
  }

  if (cmd === "build") {
    const { build, stats: inc } = await buildIndexIncremental(root);
    const shards = renderIndexShards(build.data);
    const map = renderComponentMap(build.data);
    const { changed, removed } = await writeShards(root, shards);
    let existingMap: string | null = null;
    try { existingMap = await Deno.readTextFile(join(root, "component-map.json")); } catch { /* new */ }
    if (existingMap !== map) await Deno.writeTextFile(join(root, "component-map.json"), map);
    // No shard changed => fingerprint unchanged => embeddings identical.
    // Skip the rebuild + multi-MB cache rewrite when a cache already
    // exists (loadEngine rebuilds a corrupt one on demand anyway).
    const cachePresent = await Deno.stat(join(root, ".code-index", "index.json"))
      .then(() => true).catch(() => false);
    const emb = changed.length === 0 && cachePresent
      ? null
      : buildEmbeddings(build.data, build.sources);
    if (emb) await saveCache(root, build, emb);
    const s = build.data.stats;
    const shardBytes = shards.reduce((n, sh) => n + byteLength(sh.content), 0);
    const changedBytes = shards.filter((sh) => changed.includes(sh.path))
      .reduce((n, sh) => n + byteLength(sh.content), 0);
    emit(`Indexed ${s.sourceFiles} source files (${s.symbols} symbols, ${s.callables} callables, ${s.features} features, ${s.routes} routes, ${s.tests} tests; AST cache ${inc.cacheHits}/${inc.files} hits) -> CODE_INDEX.md + ${shards.length - 1} shards (${shardBytes} B total, ${changed.length} changed = ${changedBytes} B to push${removed.length ? `, removed ${removed.join(", ")}` : ""}) + component-map.json (${byteLength(map)} B) + .code-index/ (${emb ? `${emb.meta.totalDocs} embedding docs x ${emb.meta.dim}d` : "unchanged, cache kept"}) [fingerprint ${build.data.fingerprint}]`,
      flags.json, { stats: s, fingerprint: build.data.fingerprint, shardBytes, changedShards: changed, changedBytes, removedShards: removed, astCache: inc, embeddingDocs: emb?.meta.totalDocs ?? null });
    return 0;
  }

  if (cmd === "check") {
    // Freshness is still proven from current source hashes; a matching
    // cache only avoids repeating AST/embedding work to render the same
    // expected documents. persist:false keeps check read-only.
    const engine = await loadEngine(root, { persist: false });
    const shards = renderIndexShards(engine.data);
    const stale: string[] = [];
    for (const shard of shards) {
      let actual = "";
      try { actual = await Deno.readTextFile(join(root, shard.path)); } catch { /* missing */ }
      const expected = shard.path === "CODE_INDEX.md" ? normalizeCommitLine(shard.content) : shard.content;
      const got = shard.path === "CODE_INDEX.md" ? normalizeCommitLine(actual) : actual;
      if (expected !== got) stale.push(shard.path);
    }
    const expectedPaths = new Set(shards.map((s) => s.path));
    for (const path of await listShardFiles(root)) {
      if (!expectedPaths.has(path)) stale.push(`${path} (stale shard file)`);
    }
    const expectedMap = renderComponentMap(engine.data);
    let actualMap = "";
    try { actualMap = await Deno.readTextFile(join(root, "component-map.json")); } catch { /* missing */ }
    if (expectedMap !== actualMap) stale.push("component-map.json");
    const ok = stale.length === 0;
    emit(ok ? `CODE_INDEX.md + ${shards.length - 1} shards + component-map.json are fresh (fingerprint ${engine.data.fingerprint}).` : `Stale or missing: ${stale.join(", ")} (expected fingerprint ${engine.data.fingerprint}). Run: deno task index`,
      flags.json, { ok, fingerprint: engine.data.fingerprint, stale });
    return ok ? 0 : 1;
  }

  if (cmd === "mcp") {
    const engine = await loadEngine(root);
    await startMcpServer(engine);
    return 0;
  }

  const engine = await loadEngine(root);
  const { maxBytes, json } = flags;
  const arg = positional.join(" ");

  switch (cmd) {
    case "overview": emit(renderOverview(engine.data, maxBytes), json, undefined, maxBytes); break;
    case "features": {
      const rows = Object.values(engine.data.features).map((f) => ({ id: f.id, title: f.title, files: f.files.length, symbols: f.symbols.length, tests: f.tests.length }));
      emit(rows.map((r) => `- ${r.id}: ${r.title} (${r.files} files, ${r.symbols} symbols, ${r.tests} tests)`).join("\n"), json, rows, maxBytes);
      break;
    }
    case "feature": emit(featureBriefViaEmbeddings(engine, arg, maxBytes), json, undefined, maxBytes); break;
    case "query": {
      const kinds = flags.kinds?.map((k) => k === "sym" ? "symbol" : k === "feat" ? "feature" : k) as NonNullable<Parameters<typeof hybridSearch>[2]>["kinds"];
      const hits = hybridSearch(engine.emb, arg, { k: flags.k, kinds, source: flags.source, maxBytes });
      emit(renderQueryHits(hits, arg, maxBytes), json, hits, maxBytes);
      break;
    }
    case "symbol": {
      const exact = engine.data.symbols[arg];
      const match = exact ?? Object.values(engine.data.symbols).find((s) => s.name === arg || s.id.endsWith(`#${arg}`));
      const src = match ? sliceUtf8(engine.sources.get(match.file), match.startByte, match.endByte, maxBytes) : undefined;
      emit(renderSymbolBrief(engine.data, arg, src, maxBytes, flags.source || !json), json, match ? { ...match, source: src } : match, maxBytes);
      break;
    }
    case "file": emit(renderFileCard(engine.data, arg, maxBytes), json, undefined, maxBytes); break;
    case "routes": emit(renderRoutes(engine, arg, maxBytes), json, engine.data.routes, maxBytes); break;
    case "cycles": emit(renderCycles(engine, maxBytes), json, { cycles: engine.data.cycles }, maxBytes); break;
    case "split-plan": emit(renderSplitPlan(engine, arg || undefined, maxBytes), json, undefined, maxBytes); break;
    default: return 2;
  }
  return 0;
}

if (import.meta.main) {
  const code = await runCli(Deno.args);
  if (code !== 0) Deno.exit(code);
}
