// routes/rag.ts — HTTP surface for embeddings and retrieval.
//
// The RAG engine itself lives in the tool plane (toolbox/rag.ts,
// toolbox/vector.ts, toolbox/vec.ts) so chat models and API clients share
// one implementation; these routes are thin OpenAI-shaped adapters over
// runTracedTool, with the caller's session namespace scoping collections.
//
//   POST   /v1/embeddings            OpenAI-compatible embedding vectors
//   POST   /v1/rag/index             index docs/URLs into a collection
//   POST   /v1/rag/search            hybrid BM25 + dense search with citations
//   GET    /v1/rag/collections       list collections / inspect one
//   DELETE /v1/rag/collections/:name purge a collection (admin)

import { honoApp } from "../state.ts";
import { startTrace, sessionHash } from "../trace.ts";
import { requireAdmin } from "../engine/core.ts";
import { runTracedTool, toolCaps } from "../engine/dispatch.ts";
import { store } from "../toolbox/store.ts";
import { validName } from "../toolbox/rag.ts";
import type { Json } from "../types.ts";
import type { Context } from "hono";

const err = (c: Context, status: 400 | 502, message: string, type = "invalid_request_error") =>
  c.json({ error: { message, type } }, status);

async function runTool(c: Context, name: string, args: Json, timeoutMs?: number) {
  const session = await sessionHash(c);
  const root = startTrace("rag.http", { tool: name, ...(session ? { session } : {}) }, c.req.header("traceparent"));
  const execution = await runTracedTool(c, root, { id: `${name}-http`, name, arguments: args }, { locals: {}, timeoutMs });
  root.end(execution.ok ? "ok" : "error", execution.ok ? {} : { error: String(execution.error).slice(0, 200) });
  return execution;
}

export function registerRagRoutes() {
  // OpenAI-compatible embeddings. Model: the configured remote endpoint's
  // model when KONO_EMBED_URL is set, otherwise the keyless local
  // hash-384 embedder. `floats` is the only supported encoding_format.
  honoApp.post("/v1/embeddings", async (c) => {
    const body = await c.req.json().catch(() => ({} as Json)) as Json;
    if (body.encoding_format !== undefined && body.encoding_format !== "floats") {
      return err(c, 400, "only encoding_format \"floats\" is supported");
    }
    const inputs = typeof body.input === "string"
      ? [body.input]
      : Array.isArray(body.input)
      ? body.input.map((v) => String(v ?? ""))
      : null;
    if (!inputs || inputs.length === 0 || inputs.some((t) => !t.trim())) {
      return err(c, 400, "input must be a non-empty string or array of strings");
    }
    if (inputs.length > 64) return err(c, 400, "at most 64 inputs per request");
    const execution = await runTool(c, "embed", { text: inputs, format: "floats" }, 120_000);
    if (!execution.ok) return err(c, 502, String(execution.error), "upstream_error");
    const result = execution.result as unknown as {
      model?: string;
      vectors?: number[][];
      inputs?: Array<{ estimated_tokens?: number }>;
    };
    const vectors = result.vectors ?? [];
    if (vectors.length !== inputs.length) return err(c, 502, "embedding provider returned a mismatched vector count", "upstream_error");
    const promptTokens = (result.inputs ?? []).reduce((n, i) => n + (i.estimated_tokens ?? 0), 0);
    return c.json({
      object: "list",
      data: vectors.map((embedding, index) => ({ object: "embedding", embedding, index })),
      model: result.model ?? "hash-384",
      usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
    });
  });

  honoApp.post("/v1/rag/index", async (c) => {
    const body = await c.req.json().catch(() => ({} as Json)) as Json;
    const execution = await runTool(c, "rag_index", body, 300_000);
    if (!execution.ok) return err(c, 400, String(execution.error));
    return c.json(execution.result as Json);
  });

  honoApp.post("/v1/rag/search", async (c) => {
    const body = await c.req.json().catch(() => ({} as Json)) as Json;
    if (typeof body.query !== "string" || !body.query.trim()) return err(c, 400, "query is required");
    const execution = await runTool(c, "rag_search", body, 120_000);
    if (!execution.ok) return err(c, 400, String(execution.error));
    return c.json(execution.result as Json);
  });

  honoApp.get("/v1/rag/collections", async (c) => {
    const args: Json = {};
    const collection = c.req.query("collection");
    if (collection) args.collection = collection;
    const limit = Number(c.req.query("limit"));
    if (Number.isFinite(limit) && limit > 0) args.limit = Math.min(200, Math.round(limit));
    const execution = await runTool(c, "rag_collections", args, 60_000);
    if (!execution.ok) return err(c, 400, String(execution.error));
    return c.json(execution.result as Json);
  });

  honoApp.delete("/v1/rag/collections/:name", requireAdmin, async (c) => {
    let coll: string;
    try {
      coll = validName(c.req.param("name"));
    } catch (e) {
      return err(c, 400, String((e as Error).message));
    }
    const s = store(toolCaps(c));
    const chunks = await s.list<unknown>(["rag", "d", coll], { limit: 5000 });
    // Delete by constructed key (the facade's list keys carry its internal
    // namespace prefix; deleting by them would double-prefix and miss).
    for (const row of chunks) await s.del(["rag", "d", coll, String(row.key[row.key.length - 1])]);
    await s.del(["rag", "c", coll]);
    return c.json({ ok: true, collection: coll, deleted_chunks: chunks.length });
  });
}
