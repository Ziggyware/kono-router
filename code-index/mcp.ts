/** Minimal stdio MCP server (newline-delimited JSON-RPC 2.0) exposing the code index to LLM agents. */
import { loadEngine, type LoadedEngine } from "./cache.ts";
import { hybridSearch } from "./embeddings.ts";
import { renderFeatureBrief, renderFileCard, renderOverview, renderQueryHits, renderSymbolBrief } from "./render.ts";
import { analyzeSplitCandidate, recommendSplits } from "./split-plan.ts";
import { clipUtf8, sliceUtf8 } from "./utf8.ts";
import type { QueryHit, SymbolRecord } from "./types.ts";

const TOOLS = [
  {
    name: "code_overview",
    description: "Repository + feature map for kono-router (files, callables, routes, tests, size budgets). Start here before editing.",
    inputSchema: { type: "object", properties: { max_bytes: { type: "number", default: 4096 } } },
  },
  {
    name: "code_query",
    description: "Hybrid local-embeddings + BM25 semantic search over every function, file, feature and test. Returns exact file:line spans and optional source slices within a byte budget.",
    inputSchema: {
      type: "object", required: ["query"],
      properties: {
        query: { type: "string" }, k: { type: "number", default: 6 }, source: { type: "boolean", default: false },
        max_bytes: { type: "number", default: 4096 },
        kinds: { type: "array", items: { type: "string", enum: ["symbol", "file", "feature", "test"] } },
      },
    },
  },
  {
    name: "code_feature",
    description: "Feature brief: what a feature does, every source file and function implementing it, HTTP entry points, related features and tests covering it. Accepts a feature id or natural-language description.",
    inputSchema: { type: "object", required: ["feature"], properties: { feature: { type: "string" }, max_bytes: { type: "number", default: 4096 } } },
  },
  {
    name: "code_symbol",
    description: "Exact symbol card + source slice: signature, lines, byte offsets, doc, callers, callees and external captures. Pass `file.ts#name` or a unique function name.",
    inputSchema: {
      type: "object", required: ["symbol"],
      properties: { symbol: { type: "string" }, source: { type: "boolean", default: true }, max_bytes: { type: "number", default: 4096 } },
    },
  },
  {
    name: "code_file",
    description: "File card: role, size, features, imports/importers, classic-script globals provided/consumed, load-order dependencies/hazards, sections and every symbol with line ranges.",
    inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" }, max_bytes: { type: "number", default: 4096 } } },
  },
  {
    name: "code_routes",
    description: "List HTTP routes with handler file:line, owning feature and OpenAPI parity.",
    inputSchema: { type: "object", properties: { filter: { type: "string" }, max_bytes: { type: "number", default: 4096 } } },
  },
  {
    name: "code_split_plan",
    description: "Call-graph coupling analysis per section banner of large files (>16 KB or a given file): internal edges, shared mutable state and external consumers to guide safe functional splits.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, max_bytes: { type: "number", default: 4096 } } },
  },
  {
    name: "code_dependencies",
    description: "Trace local imports and dependents from a file, including direction, depth, imported names, and optional type-only edges.",
    inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" }, direction: { type: "string", enum: ["imports", "imported_by", "both"], default: "both" }, depth: { type: "integer", minimum: 1, maximum: 4, default: 1 }, include_type_only: { type: "boolean", default: false }, max_bytes: { type: "number", default: 4096 } } },
  },
  {
    name: "code_tests",
    description: "Find indexed test cases for a feature, source file, symbol, or test-name query. Source targets use feature associations; this is not proof of direct test coverage.",
    inputSchema: { type: "object", required: ["target"], properties: { target: { type: "string" }, kind: { type: "string", enum: ["auto", "feature", "file", "symbol", "text"], default: "auto" }, max_bytes: { type: "number", default: 4096 } } },
  },
  {
    name: "code_audit",
    description: "Summarize indexed structural findings: unused imports, UI load-order hazards, runtime cycles, routes absent from OpenAPI, and untested features. Optional path narrows file-level checks.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, max_bytes: { type: "number", default: 4096 } } },
  },
  {
    name: "code_cycles",
    description: "Report runtime import cycles and classic-script load-order hazards from the repository index.",
    inputSchema: { type: "object", properties: { max_bytes: { type: "number", default: 4096 } } },
  },
] as const;

interface JsonRpcRequest { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> }

const byteBudget = (v: unknown, d = 4096) => typeof v === "number" && Number.isFinite(v) ? Math.max(256, Math.min(65536, Math.floor(v))) : d;
const integerArg = (v: unknown, d: number, min: number, max: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.floor(v))) : d;
const str = (v: unknown, d = "") => typeof v === "string" ? v : d;

function resolveIndexedFile(data: LoadedEngine["data"], input: string): string | null {
  const target = input.trim().replace(/^\.\//, "");
  if (data.files[target]) return target;
  const matches = Object.keys(data.files).filter((path) => path.endsWith(`/${target}`));
  return matches.length === 1 ? matches[0] : null;
}

function codeDependencies(engine: LoadedEngine, args: Record<string, unknown>, budget: number): string {
  const target = str(args.path);
  const root = resolveIndexedFile(engine.data, target);
  if (!root) {
    const matches = Object.keys(engine.data.files).filter((path) => path.endsWith(`/${target}`)).slice(0, 8);
    return matches.length
      ? `Ambiguous file path ${target}; use one of:\n${matches.map((path) => `- ${path}`).join("\n")}`
      : `No indexed file matched ${target}.`;
  }
  const direction = ["imports", "imported_by", "both"].includes(str(args.direction)) ? str(args.direction) : "both";
  const requestedDepth = typeof args.depth === "number" && Number.isFinite(args.depth) ? Math.floor(args.depth) : 1;
  const depthLimit = Math.max(1, Math.min(4, requestedDepth));
  const includeTypeOnly = args.include_type_only === true;
  const queue: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
  const visited = new Set([root]);
  const rows = new Map<string, string>();
  while (queue.length) {
    const current = queue.shift()!;
    if (current.depth >= depthLimit) continue;
    const source = engine.data.files[current.path];
    if (!source) continue;
    const edges: Array<{ relation: "imports" | "imported_by"; from: string; to: string; names: string[]; typeOnly: boolean }> = [];
    if (direction === "imports" || direction === "both") {
      for (const edge of source.imports) {
        if (!includeTypeOnly && edge.typeOnly) continue;
        edges.push({ relation: "imports", from: current.path, to: edge.from, names: edge.names, typeOnly: edge.typeOnly });
      }
    }
    if (direction === "imported_by" || direction === "both") {
      for (const candidate of Object.values(engine.data.files)) {
        for (const edge of candidate.imports) {
          if (edge.from !== current.path || (!includeTypeOnly && edge.typeOnly)) continue;
          edges.push({ relation: "imported_by", from: candidate.path, to: current.path, names: edge.names, typeOnly: edge.typeOnly });
        }
      }
    }
    for (const edge of edges) {
      const key = `${edge.relation}:${edge.from}:${edge.to}:${edge.typeOnly}:${edge.names.join(",")}`;
      rows.set(key, `- depth ${current.depth + 1} ${edge.from} ${edge.relation} ${edge.to}${edge.names.length ? ` [${edge.names.join(", ")}]` : ""}${edge.typeOnly ? " (type-only)" : ""}`);
      const next = edge.relation === "imports" ? edge.to : edge.from;
      if (engine.data.files[next] && !visited.has(next)) {
        visited.add(next);
        queue.push({ path: next, depth: current.depth + 1 });
      }
    }
  }
  const header = `# Dependencies for ${root}\ndirection=${direction}; depth=${depthLimit}; type-only=${includeTypeOnly}`;
  return clipUtf8(`${header}\n${[...rows.values()].sort().join("\n") || "No matching dependency edges."}`, budget);
}

function codeTests(engine: LoadedEngine, args: Record<string, unknown>, budget: number): string {
  const target = str(args.target).trim();
  if (!target) return "A non-empty feature, file, symbol, or test-name target is required.";
  const kind = ["auto", "feature", "file", "symbol", "text"].includes(str(args.kind)) ? str(args.kind) : "auto";
  const lower = target.toLowerCase();
  let features = Object.values(engine.data.features).filter((feature) =>
    (kind === "feature" || kind === "auto") && (feature.id.toLowerCase() === lower || feature.title.toLowerCase().includes(lower)));
  let filePath = (kind === "file" || kind === "auto") ? resolveIndexedFile(engine.data, target) : null;
  let symbols = (kind === "symbol" || kind === "auto")
    ? Object.values(engine.data.symbols).filter((symbol) => symbol.id === target || symbol.name === target || symbol.id.endsWith(`#${target}`))
    : [];
  if (!features.length && !filePath && !symbols.length && (kind === "feature" || kind === "auto")) {
    features = Object.values(engine.data.features).filter((feature) => feature.id.toLowerCase().includes(lower));
  }
  const featureIds = new Set(features.map((feature) => feature.id));
  if (filePath) for (const id of engine.data.files[filePath]?.features ?? []) featureIds.add(id);
  for (const symbol of symbols) for (const id of symbol.features) featureIds.add(id);
  let cases = engine.data.testCases.filter((test) =>
    (filePath !== null && test.file === filePath) || [...featureIds].some((id) => test.features.includes(id)));
  if (!cases.length && (kind === "text" || kind === "auto")) {
    cases = engine.data.testCases.filter((test) => `${test.name} ${test.file}`.toLowerCase().includes(lower));
  }
  const seen = new Set<string>();
  cases = cases.filter((test) => {
    const key = `${test.file}:${test.line}:${test.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  // Round-robin across files: a plain file-sorted list lets early-alphabet
  // files fill the whole byte budget, hiding later files entirely.
  {
    const byFile = new Map<string, typeof cases>();
    for (const c of cases) byFile.set(c.file, [...(byFile.get(c.file) ?? []), c]);
    const queues = [...byFile.values()];
    cases = [];
    for (let i = 0; cases.length < 80 && queues.some((q) => q.length > i); i++)
      for (const q of queues) if (q[i] && cases.length < 80) cases.push(q[i]);
  }
  const matched = [
    ...features.map((feature) => `feature ${feature.id} — ${feature.title}`),
    ...(filePath ? [`file ${filePath}`] : []),
    ...symbols.map((symbol) => `symbol ${symbol.id}`),
  ];
  const lines = [`# Indexed tests for ${target}`, `match=${matched.join("; ") || "test-name search"}`,
    "Source-file and symbol results are associated through indexed feature tags; they do not prove direct coverage."];
  lines.push(...(cases.length ? cases.map((test) => `- ${test.file}:${test.line} — ${test.name}${test.features.length ? ` [${test.features.join(", ")}]` : ""}`) : ["No related indexed tests found."]));
  return clipUtf8(lines.join("\n"), budget);
}

function codeAudit(engine: LoadedEngine, args: Record<string, unknown>, budget: number): string {
  const filter = str(args.path).trim();
  const files = Object.values(engine.data.files).filter((file) => !filter || file.path === filter || file.path.includes(filter));
  const findings: string[] = [];
  for (const file of files) {
    if (file.unusedImports.length) findings.push(`WARN ${file.path}: unused imports: ${file.unusedImports.join(", ")}`);
    for (const hazard of file.evalOrderHazards) findings.push(`ERROR ${file.path}: ${hazard}`);
    if (file.bytes > 80_000) findings.push(`WARN ${file.path}: ${file.bytes} B exceeds the 80 KB file-size ceiling`);
    else if (file.bytes > 16_384) findings.push(`INFO ${file.path}: ${file.bytes} B is a large-file split candidate`);
  }
  for (const route of engine.data.routes) {
    if (route.openapi || (filter && !route.file.includes(filter))) continue;
    findings.push(`WARN ${route.key} at ${route.file}:${route.line}: absent from openapi.json`);
  }
  if (!filter) {
    for (const cycle of engine.data.cycles) findings.push(`ERROR runtime import cycle: ${cycle.join(" <-> ")}`);
    for (const feature of Object.values(engine.data.features)) {
      if (!feature.tests.length) findings.push(`INFO feature ${feature.id}: no linked tests in the index`);
    }
  }
  const header = `# Indexed structural audit${filter ? ` for ${filter}` : ""}\nFiles examined: ${files.length}; findings: ${findings.length}`;
  return clipUtf8(`${header}\n${findings.join("\n") || "No indexed structural findings."}`, budget);
}

function codeCycles(engine: LoadedEngine, budget: number): string {
  const lines = ["# Runtime module cycles"];
  lines.push(...(engine.data.cycles.length ? engine.data.cycles.map((cycle) => `- ${cycle.join(" <-> ")}`) : ["None."]));
  lines.push("", "# Classic-script load-order hazards");
  const hazards = engine.data.uiLoadOrder.flatMap((path) => {
    const file = engine.data.files[path];
    return (file?.evalOrderHazards ?? []).map((hazard) => `- ${path}: ${hazard}`);
  });
  lines.push(...(hazards.length ? hazards : ["None."]));
  return clipUtf8(lines.join("\n"), budget);
}

export async function callIndexTool(engine: LoadedEngine, name: string, args: Record<string, unknown>): Promise<string> {
  const budget = byteBudget(args.max_bytes);
  switch (name) {
    case "code_overview": return renderOverview(engine.data, budget);
    case "code_query": {
      const hits = hybridSearch(engine.emb, str(args.query), {
        k: integerArg(args.k, 6, 1, 20), source: args.source === true, maxBytes: budget,
        kinds: Array.isArray(args.kinds) ? args.kinds as Array<QueryHit["kind"]> : undefined,
      });
      return renderQueryHits(hits, str(args.query), budget);
    }
    case "code_feature": return renderFeatureBrief(engine.data, str(args.feature), budget);
    case "code_symbol": {
      const id = str(args.symbol);
      const m = engine.data.symbols[id] ?? Object.values(engine.data.symbols).find((s) => s.name === id || s.id.endsWith(`#${id}`));
      const src = m && args.source !== false ? sliceUtf8(engine.sources.get(m.file), m.startByte, m.endByte, budget) : undefined;
      return renderSymbolBrief(engine.data, id, src, budget, args.source !== false);
    }
    case "code_file": return renderFileCard(engine.data, str(args.path), budget);
    case "code_routes": {
      const filter = str(args.filter).toLowerCase();
      const registrations = new Map<string, SymbolRecord>();
      for (const symbol of Object.values(engine.data.symbols)) {
        if (symbol.kind !== "route") continue;
        for (const route of symbol.routes) if (!registrations.has(route)) registrations.set(route, symbol);
      }
      const rows = engine.data.routes.filter((r) => !filter || r.key.toLowerCase().includes(filter) ||
        r.file.toLowerCase().includes(filter) || registrations.get(r.key)?.file.toLowerCase().includes(filter));
      return clipUtf8(rows.map((r) => {
        const registration = registrations.get(r.key);
        const at = registration ? `${registration.file}:${registration.startLine}` : `${r.file}:${r.line}`;
        const handler = registration && (registration.file !== r.file || registration.startLine !== r.line)
          ? ` (handler: ${r.file}:${r.line})` : "";
        return `${r.key} -> ${at}${handler} [${r.feature}]${r.openapi ? "" : " (not in openapi.json)"}`;
      }).join("\n") || "No routes matched.", budget);
    }
    case "code_split_plan": {
      const p = str(args.path);
      const list = p
        ? Object.values(engine.data.files).filter((f) => f.path === p || f.path.endsWith(p)).map((f) => analyzeSplitCandidate(f, engine.data))
        : recommendSplits(engine.data);
      const lines = list.map((a) => `## ${a.file} (${a.bytes} B) — ${a.reason}\n` + a.clusters.map((c) =>
        `- "${c.section}" ${c.bytes} B · edges in=${c.inbound} out=${c.outbound} · shared=[${c.sharedState.join(", ")}] · external=[${c.externalConsumers.map((e) => e.file).join(", ")}]`).join("\n"));
      return clipUtf8(lines.join("\n\n") || "No files matched.", budget);
    }
    case "code_dependencies": return codeDependencies(engine, args, budget);
    case "code_tests": return codeTests(engine, args, budget);
    case "code_audit": return codeAudit(engine, args, budget);
    case "code_cycles": return codeCycles(engine, budget);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

export async function startMcpServer(initial: LoadedEngine): Promise<void> {
  let engine = initial;
  const root = ".";
  const writer = Deno.stdout.writable.getWriter();
  const enc = new TextEncoder();
  const send = async (msg: unknown) => { await writer.write(enc.encode(JSON.stringify(msg) + "\n")); };

  let buf = "";
  const decoder = new TextDecoder();
  for await (const chunk of Deno.stdin.readable) {
    buf += decoder.decode(chunk, { stream: true });
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let req: JsonRpcRequest;
      try { req = JSON.parse(line) as JsonRpcRequest; } catch { continue; }
      const id = req.id ?? null;
      if (req.id === undefined && req.method?.startsWith("notifications/")) continue;
      try {
        if (req.method === "initialize") {
          await send({ jsonrpc: "2.0", id, result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "kono-code-index", version: "1.0.0" },
            instructions: "Use code_overview first; use code_query / code_feature / code_file / code_symbol / code_dependencies / code_tests / code_routes / code_split_plan / code_audit / code_cycles to navigate and inspect the repository. Results are bounded to 4 KB by default; check freshness and do not treat feature-linked tests as proof of direct coverage.",
          } });
        } else if (req.method === "ping") await send({ jsonrpc: "2.0", id, result: {} });
        else if (req.method === "tools/list") await send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
        else if (req.method === "tools/call") {
          const params = (req.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
          // Refresh if sources changed since the cached build.
          engine = await loadEngine(root);
          const text = await callIndexTool(engine, str(params.name), params.arguments ?? {});
          await send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
        } else {
          await send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${req.method}` } });
        }
      } catch (e) {
        await send({ jsonrpc: "2.0", id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
      }
    }
  }
}
