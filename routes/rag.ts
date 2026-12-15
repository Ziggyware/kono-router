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

import { bustResponseCache } from "../engine/response-cache.ts";
import { honoApp } from "../state.ts";
import { ownerKey } from "./protocols/shared.ts";
import { startTrace, sessionHash } from "../trace.ts";
import { requireAdmin } from "../engine/core.ts";
import { runTracedTool, toolCaps } from "../engine/dispatch.ts";
import { store } from "../toolbox/store.ts";
import { validName } from "../toolbox/rag.ts";
import { denseFloorFor, passesGate, type RetrievalMode } from "../toolbox/rag-fusion.ts";
import {
  searchRagKinds,
  type RagSearchFilters,
} from "../toolbox/rag-retrieval.ts";
import { RAG_KINDS, type RagKind } from "../toolbox/rag-schema.ts";
import {
  BACKFILL_SOURCES,
  createBackfillJob,
  getBackfillJob,
  runBackfillJob,
  type BackfillSource,
} from "../toolbox/rag-backfill.ts";
import { reindexCollection } from "../toolbox/rag-reindex.ts";
import {
  clearBackfillControl,
  controlBackfillJob,
} from "../toolbox/rag-backfill-control.ts";
import { listBackfillJobs } from "../toolbox/rag-backfill-jobs.ts";
import {
  claimBackfillRun,
  isBackfillRunActive,
  releaseBackfillRun,
} from "../toolbox/rag-backfill-boot.ts";
import { ensureRagAutoFlush, setRagIngestCaps } from "../toolbox/rag-ingest.ts";
import {
  installLiveFileIndexing,
  setLiveIndexCaps,
} from "../toolbox/rag-live.ts";
import { registerRagAdminRoutes } from "./rag-admin.ts";
import { ensureRemoteCatchup } from "../toolbox/rag-remote-catchup.ts";
import { startRagTraceSink } from "../toolbox/rag-trace-sink.ts";
import { kv } from "../state.ts";
import type { Json } from "../types.ts";
import type { ToolContext } from "../toolbox/types.ts";
import type { Context } from "hono";

const err = (c: Context, status: 400 | 502, message: string, type = "invalid_request_error") =>
  c.json({ error: { message, type } }, status);

// --- Packet 2 search params (kinds / filters / threshold) ------------------
// `kinds` (or singular `kind`) + `filters` select the multi-kind
// orchestrator (toolbox/rag-retrieval.ts) over the rag-* collections;
// without them the request stays on the single-collection rag_search tool
// with the relevance gate applied post-hoc. Either way the response keeps
// the dashboard shape (hits[].source/chunk/score/text, citations,
// embed_model, took_ms); gating fields are additive only.

const RAG_MODES: RetrievalMode[] = ["hybrid", "bm25", "vector"];

function parseKinds(body: Json): RagKind[] | undefined {
  const raw = body.kinds ?? (typeof body.kind === "string" ? [body.kind] : undefined);
  if (raw === undefined) return undefined;
  if (
    !Array.isArray(raw) ||
    raw.some((k) => typeof k !== "string" || !(RAG_KINDS as string[]).includes(k))
  ) {
    throw new Error(`kinds must be an array of: ${RAG_KINDS.join(", ")}`);
  }
  return [...new Set(raw as RagKind[])];
}

const FILTER_KEYS = new Set([
  "kinds",
  "conversationId",
  "toolName",
  "filePath",
  "symbol",
  "success",
  "errorKind",
  "from",
  "to",
]);

function parseFilters(body: Json): RagSearchFilters | undefined {
  const raw = body.filters;
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("filters must be an object");
  }
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (!FILTER_KEYS.has(key)) throw new Error(`unknown filter: ${key}`);
  }
  const f = raw as Record<string, unknown>;
  if (f.kinds !== undefined) {
    if (
      !Array.isArray(f.kinds) ||
      f.kinds.some((k) => typeof k !== "string" || !(RAG_KINDS as string[]).includes(k))
    ) {
      throw new Error(`filters.kinds must be an array of: ${RAG_KINDS.join(", ")}`);
    }
  }
  for (const key of ["conversationId", "toolName", "filePath", "symbol", "errorKind"]) {
    if (f[key] !== undefined && typeof f[key] !== "string") {
      throw new Error(`filters.${key} must be a string`);
    }
  }
  if (f.success !== undefined && typeof f.success !== "boolean") {
    throw new Error("filters.success must be a boolean");
  }
  for (const key of ["from", "to"]) {
    if (f[key] !== undefined && typeof f[key] !== "number") {
      throw new Error(`filters.${key} must be an epoch-ms number`);
    }
  }
  return f as unknown as RagSearchFilters;
}

function parseThreshold(body: Json): number | undefined {
  if (body.threshold === undefined) return undefined;
  const t = Number(body.threshold);
  if (!Number.isFinite(t) || t < 0 || t > 1) {
    throw new Error("threshold must be a number between 0 and 1");
  }
  return t;
}

function parseMode(body: Json): RetrievalMode {
  return typeof body.mode === "string" &&
      (RAG_MODES as string[]).includes(body.mode)
    ? body.mode as RetrievalMode
    : "hybrid";
}

async function runTool(c: Context, name: string, args: Json, timeoutMs?: number) {
  const session = await sessionHash(c);
  const root = startTrace("rag.http", { tool: name, ...(session ? { session } : {}) }, c.req.header("traceparent"));
  const execution = await runTracedTool(c, root, { id: `${name}-http`, name, arguments: args }, { locals: {}, timeoutMs });
  root.end(execution.ok ? "ok" : "error", execution.ok ? {} : { error: String(execution.error).slice(0, 200) });
  return execution;
}

export function registerRagRoutes() {
  // Point the shared ingester at the durable KV FIRST: without this,
  // hook- and sink-indexed chunks land in the in-isolate MEM map and
  // the KV-backed search path never sees them (Packet 3 fix, proven by
  // the HTTP backfill test — a job's chunks were counted but invisible
  // to search). Packet 3 background drivers (idempotent; safe to call
  // on every register — the server registers routes once at import):
  // the shared ingester's 30s auto-flush drains what the checkpoint/
  // tool hooks enqueue, and the trace sink subscribes to span ends.
  // Without these, hooks enqueue forever and nothing is ever indexed.
  setRagIngestCaps({ kv });
  ensureRagAutoFlush();
  startRagTraceSink();
  // Live incremental indexing: workspace file writes/deletes index as
  // they land (debounced/coalesced in rag-live). New content only —
  // the paused bulk backfill stays paused.
  setLiveIndexCaps({ kv });
  installLiveFileIndexing();
  // System knowledge: index the tool catalogue + configuration surface
  // (names/descriptions only, never values) into the shared namespace so
  // rag_search can find what the system itself offers. Content-addressed:
  // reboots dedupe before embedding. Fire-and-forget.
  void (async () => {
    try {
      const [{ listTools }, { indexSystemKnowledge }] = await Promise.all([
        import("../tool-plane/registry.ts"),
        import("../toolbox/rag-external.ts"),
      ]);
      let configLines: string[] = [];
      try {
        const example = await Deno.readTextFile(
          new URL("../.env.example", import.meta.url),
        );
        configLines = example.split("\n")
          .filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l))
          .map((l) => l.split("=")[0]);
      } catch { /* config surface optional */ }
      indexSystemKnowledge({
        tools: listTools().map((t) => ({
          name: t.name,
          description: t.description,
          aliases: t.aliases,
          kind: t.kind,
          parameters: t.parameters,
        })),
        configLines,
      });
    } catch { /* boot indexing must never fail startup */ }
  })();
  // Existing corpus was embedded pre-remote (hash/local) and dedupe
  // skips re-embedding: catch it up on the remote model at boot.
  ensureRemoteCatchup({ kv });

  // --- Packet 3 backfill / reindex ---------------------------------------
  // Jobs run async after the response: POST returns { job_id, status }
  // immediately; GET /v1/rag/jobs/:id polls progress. The shared
  // in-process registry (toolbox/rag-backfill-boot.ts) prevents the same
  // job running twice — resume while running is a 409, and the boot
  // sweep's auto-resume claims through the same registry so a manual
  // resume and a sweep resume can never double-start. Job records
  // persist in the caller's namespace store.
  const jobCtx = (c: Context): ToolContext => {
    const caps = toolCaps(c);
    return {
      signal: AbortSignal.timeout(30 * 60_000),
      now: Date.now(),
      deadlineMs: 30 * 60_000,
      locals: {},
      caps,
    };
  };
  const runJobInBackground = (c: Context, jobId: string) => {
    if (!claimBackfillRun(jobId)) return null;
    const ctx = jobCtx(c);
    const namespace = ctx.caps?.namespace ?? "shared";
    return runBackfillJob(ctx, jobId, {
      namespace,
      repoRoot: Deno.cwd(),
    }).catch((e) => {
      console.error(`rag backfill ${jobId} failed:`, e);
    }).finally(() => {
      releaseBackfillRun(jobId);
    });
  };

  honoApp.post("/v1/rag/backfill", requireAdmin, async (c) => {
    bustResponseCache("/v1/rag/collections");
    const body = await c.req.json().catch(() => ({} as Json)) as Json;
    // Resume: re-run an interrupted job from its persisted cursor.
    if (typeof body.resume_job_id === "string" && body.resume_job_id) {
      const ctx = jobCtx(c);
      const existing = await getBackfillJob(ctx, body.resume_job_id);
      if (!existing) return c.json({ error: { message: `unknown backfill job ${body.resume_job_id}`, type: "not_found" } }, 404);
      if (existing.status === "done") return c.json(existing as unknown as Json);
      // Cancel is terminal: resume is refused, never silently revived.
      if (existing.status === "cancelled") {
        return c.json({ error: { message: `backfill job ${existing.job_id} is cancelled (terminal)`, type: "conflict" } }, 409);
      }
      // Resuming a paused job clears the operator stop (runBackfillJob
      // also clears it; doing it here closes the race with a pause
      // that landed after the record was read).
      if (existing.status === "paused") clearBackfillControl(existing.job_id);
      if (isBackfillRunActive(existing.job_id)) {
        return c.json({ error: { message: `backfill job ${existing.job_id} is already running`, type: "conflict" } }, 409);
      }
      void runJobInBackground(c, existing.job_id);
      return c.json({ job_id: existing.job_id, status: "running" });
    }
    let sources: BackfillSource[] | undefined;
    if (body.sources !== undefined) {
      if (
        !Array.isArray(body.sources) || body.sources.length === 0 ||
        body.sources.some((s) => typeof s !== "string" || !(BACKFILL_SOURCES as string[]).includes(s))
      ) {
        return err(c, 400, `sources must be a non-empty array of: ${BACKFILL_SOURCES.join(", ")}`);
      }
      sources = [...new Set(body.sources as BackfillSource[])];
    }
    const maxChunks = body.max_chunks === undefined ? undefined : Number(body.max_chunks);
    if (maxChunks !== undefined && (!Number.isFinite(maxChunks) || maxChunks < 1 || maxChunks > 5000)) {
      return err(c, 400, "max_chunks must be between 1 and 5000");
    }
    const maxFiles = body.max_files === undefined ? undefined : Number(body.max_files);
    if (maxFiles !== undefined && (!Number.isFinite(maxFiles) || maxFiles < 1 || maxFiles > 1000)) {
      return err(c, 400, "max_files must be between 1 and 1000");
    }
    if (body.owner_hash !== undefined && (typeof body.owner_hash !== "string" || body.owner_hash.length > 128)) {
      return err(c, 400, "owner_hash must be a string of at most 128 characters");
    }
    // `collection` is accepted for shape compatibility with the index
    // endpoint but ignored: backfill always writes the per-kind
    // rag-* collections (D2), never a named collection.
    if (body.collection !== undefined && typeof body.collection !== "string") {
      return err(c, 400, "collection must be a string");
    }
    const ctx = jobCtx(c);
    const namespace = ctx.caps?.namespace ?? "shared";
    // Chat/tool backfill is owner-gated by default: the caller's own
    // owner hash (sha256 of the auth/session header) scopes which runs
    // are indexed, so one operator's backfill never ingests another
    // owner's conversations. An explicit owner_hash overrides it.
    const callerOwner = await ownerKey(c);
    const job = await createBackfillJob(ctx, {
      namespace,
      ...(sources ? { sources } : {}),
      ownerHash: typeof body.owner_hash === "string" ? body.owner_hash : callerOwner,
      ...(maxChunks !== undefined ? { maxChunks: Math.round(maxChunks) } : {}),
      ...(maxFiles !== undefined ? { maxFiles: Math.round(maxFiles) } : {}),
    });
    void runJobInBackground(c, job.job_id);
    return c.json({ job_id: job.job_id, status: "running", namespace, sources: job.sources }, 202);
  });

  // Recent jobs in the caller's namespace (dashboard job row: find +
  // pause a job this page session did not start).
  honoApp.get("/v1/rag/jobs", requireAdmin, async (c) => {
    const ctx = jobCtx(c);
    const namespace = ctx.caps?.namespace ?? "shared";
    const limit = Number(c.req.query("limit"));
    const jobs = await listBackfillJobs(
      ctx,
      namespace,
      Number.isFinite(limit) && limit > 0 ? Math.round(limit) : 10,
    );
    return c.json({ jobs: jobs as unknown as Json[] });
  });

  honoApp.get("/v1/rag/jobs/:id", requireAdmin, async (c) => {
    const job = await getBackfillJob(jobCtx(c), c.req.param("id"));
    if (!job) return c.json({ error: { message: "unknown backfill job", type: "not_found" } }, 404);
    return c.json(job as unknown as Json);
  });

  // Operator stop (Dec 13: "Pause the backfill so chat gets the
  // host"). Pause preserves the checkpoint and unloads the embedder;
  // resume via POST /v1/rag/backfill { resume_job_id }. Cancel is
  // terminal. Both persist immediately, so the boot sweep can never
  // resurrect a stopped job after a restart.
  for (const kind of ["pause", "cancel"] as const) {
    honoApp.post(`/v1/rag/jobs/:id/${kind}`, requireAdmin, async (c) => {
      const result = await controlBackfillJob(jobCtx(c), c.req.param("id"), kind);
      if (!result.ok) {
        return c.json(
          { error: { message: result.message, type: result.status === 404 ? "not_found" : "conflict" } },
          result.status,
        );
      }
      return c.json(result.record as unknown as Json);
    });
  }

  honoApp.post("/v1/rag/collections/:name/reindex", requireAdmin, async (c) => {
    bustResponseCache("/v1/rag/collections");
    let coll: string;
    try {
      coll = validName(c.req.param("name"));
    } catch (e) {
      return err(c, 400, String((e as Error).message));
    }
    try {
      const result = await reindexCollection(jobCtx(c), coll);
      return c.json(result as unknown as Json);
    } catch (e) {
      return err(c, 400, String((e as Error).message));
    }
  });

  // OpenAI-compatible embeddings. Model: the configured remote endpoint's
  // model when KONO_EMBED_SERVICE_URL is set, otherwise the keyless local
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
    bustResponseCache("/v1/rag/collections");
    const body = await c.req.json().catch(() => ({} as Json)) as Json;
    const execution = await runTool(c, "rag_index", body, 300_000);
    if (!execution.ok) return err(c, 400, String(execution.error));
    return c.json(execution.result as Json);
  });

  honoApp.post("/v1/rag/search", async (c) => {
    const body = await c.req.json().catch(() => ({} as Json)) as Json;
    if (typeof body.query !== "string" || !body.query.trim()) return err(c, 400, "query is required");
    let kinds: RagKind[] | undefined;
    let filters: RagSearchFilters | undefined;
    let threshold: number | undefined;
    try {
      kinds = parseKinds(body);
      filters = parseFilters(body);
      threshold = parseThreshold(body);
    } catch (e) {
      return err(c, 400, String((e as Error).message));
    }
    const mode = parseMode(body);
    const k = typeof body.k === "number" && Number.isFinite(body.k)
      ? Math.max(1, Math.min(30, Math.round(body.k)))
      : 8;

    // Multi-kind search: kinds/filters select the gated orchestrator over
    // the rag-* kind collections (the `collection` body field is ignored
    // on this path — kinds are the collection selector).
    if (kinds !== undefined || filters !== undefined) {
      const caps = toolCaps(c);
      ensureRemoteCatchup(caps);
      const namespace = caps.namespace ?? "shared";
      const ctx: ToolContext = {
        signal: AbortSignal.timeout(120_000),
        now: Date.now(),
        deadlineMs: 120_000,
        locals: {},
        caps,
      };
      try {
        const result = await searchRagKinds(ctx, {
          query: body.query,
          namespace,
          kinds,
          filters,
          mode,
          k,
          floorOverride: threshold,
          ...(typeof body.budget_chars === "number"
            ? { budgetChars: body.budget_chars }
            : {}),
        });
        return c.json(result as unknown as Json);
      } catch (e) {
        return err(c, 400, String((e as Error).message));
      }
    }

    // Single-collection search via the rag_search tool, with the Packet 2
    // relevance gate applied post-hoc: hits below the per-embedder floor
    // (and with no lexical evidence) are withheld, never returned
    // best-effort. The tool itself is unchanged (tool-plane callers keep
    // the old behavior); the HTTP surface is the gated contract.
    const toolArgs: Json = { ...body, mode };
    delete toolArgs.kinds;
    delete toolArgs.kind;
    delete toolArgs.filters;
    delete toolArgs.threshold;
    const execution = await runTool(c, "rag_search", toolArgs, 120_000);
    if (!execution.ok) return err(c, 400, String(execution.error));
    const result = execution.result as unknown as Record<string, unknown>;
    const hits = Array.isArray(result.hits)
      ? result.hits as Array<Record<string, unknown>>
      : [];
    const model = String(result.embed_model ?? "hash-384");
    const floor = threshold ?? denseFloorFor(model);
    const kept = hits.filter((h) =>
      passesGate(
        {
          lexical: Number(h.lexical ?? 0),
          dense: Number(h.similarity ?? -1),
        },
        model,
        floor,
        mode,
      )
    );
    return c.json({
      ...result,
      hits: kept,
      returned: kept.length,
      gated: true,
      threshold: { model, dense_floor: floor },
      dropped_below_threshold: hits.length - kept.length,
    });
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

  registerRagAdminRoutes(jobCtx);
}
