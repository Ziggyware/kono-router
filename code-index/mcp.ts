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
] as const;

interface JsonRpcRequest { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> }

const num = (v: unknown, d: number) => typeof v === "number" && Number.isFinite(v) ? Math.max(256, Math.min(65536, Math.floor(v))) : d;
const str = (v: unknown, d = "") => typeof v === "string" ? v : d;

export async function callIndexTool(engine: LoadedEngine, name: string, args: Record<string, unknown>): Promise<string> {
  const budget = num(args.max_bytes, 4096);
  switch (name) {
    case "code_overview": return renderOverview(engine.data, budget);
    case "code_query": {
      const hits = hybridSearch(engine.emb, str(args.query), {
        k: num(args.k, 6), source: args.source === true, maxBytes: budget,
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
            instructions: "Use code_overview first, then code_feature / code_query / code_symbol to read ≤4 KB slices instead of whole monolith files.",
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
