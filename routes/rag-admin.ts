// routes/rag-admin.ts — embedding service status, admin index view,
// and manual embedding/indexing actions. Split from routes/rag.ts for
// the file-size ceiling; registered by registerRagRoutes with its
// job-context factory.

import { bustResponseCache } from "../engine/response-cache.ts";
import { honoApp } from "../state.ts";
import { requireAdmin } from "../engine/core.ts";
import { store } from "../toolbox/store.ts";
import { createRagIngester } from "../toolbox/rag-ingest.ts";
import { indexFileText, indexWorkspaceLive } from "../toolbox/rag-live.ts";
import { ragAdminChunks, ragAdminOverview } from "../toolbox/rag-admin.ts";
import {
  ragAdminAudit,
  ragAdminCleanup,
  ragAdminQuery,
} from "../toolbox/rag-admin-query.ts";
import { embedEndpointStatus } from "../toolbox/embed-client.ts";
import { dedupeEmbeddingsAcrossIndexes } from "../toolbox/rag-shared.ts";
import {
  ragAdminDuplicates,
  ragAdminRecord,
} from "../toolbox/rag-admin-inspect.ts";
import { embedTexts } from "../toolbox/vector.ts";
import { ensureRemoteCatchup, remoteCatchupStats } from "../toolbox/rag-remote-catchup.ts";
import { allManifests, readAll } from "../toolbox/files/store.ts";
import type { Json } from "../types.ts";
import type { ToolContext } from "../toolbox/types.ts";
import type { Context } from "hono";

const err = (c: Context, status: 400 | 502, message: string, type = "invalid_request_error") =>
  c.json({ error: { message, type } }, status);

export function registerRagAdminRoutes(jobCtx: (c: Context) => ToolContext) {
// --- embedding service + admin index view + manual actions --------------
// Service status for the panel: available or not, named, with links
// to the service dashboard (/) and its JSON health (/health).
honoApp.get("/v1/rag/service", (c) => {
  ensureRemoteCatchup(jobCtx(c).caps ?? {});
  return c.json({ ...embedEndpointStatus(), catchup: remoteCatchupStats() } as unknown as Json);
});

// Admin: every index/collection in this namespace + service + ingest.
honoApp.get("/v1/rag/admin/overview", requireAdmin, async (c) => {
  return c.json(await ragAdminOverview(jobCtx(c)) as unknown as Json);
});

// Admin: paged browser over all stored embeddings (vector preview).
honoApp.get("/v1/rag/admin/chunks", requireAdmin, async (c) => {
  try {
    const result = await ragAdminChunks(jobCtx(c), {
      collection: c.req.query("collection") || undefined,
      limit: Number(c.req.query("limit")) || undefined,
      offset: Number(c.req.query("offset")) || undefined,
      q: c.req.query("q") || undefined,
    });
    return c.json(result as unknown as Json);
  } catch (e) {
    return err(c, 400, String((e as Error).message));
  }
});

// Admin: validity audit of every row/index (invalid rows, empty or
// all-invalid custom indexes, registry damage).
honoApp.get("/v1/rag/admin/audit", requireAdmin, async (c) => {
  return c.json(await ragAdminAudit(jobCtx(c)) as unknown as Json);
});

// Admin: remove invalid rows/indexes. Dry-run unless apply:true.
honoApp.post("/v1/rag/admin/cleanup", requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({} as Json)) as Json;
  const result = await ragAdminCleanup(jobCtx(c), {
    apply: body.apply === true,
  });
  if (result.applied) bustResponseCache("/v1/rag/collections");
  return c.json(result as unknown as Json);
});

// Admin: assortment of query tools/views over stored embeddings —
// text/regex/descriptor/path/project/model/kind/facet/invalid/
// duplicates/stale-model/largest/newest/oldest/by-doc/neighbors/
// similar/group.
honoApp.get("/v1/rag/admin/query", requireAdmin, async (c) => {
  try {
    const result = await ragAdminQuery(jobCtx(c), {
      mode: c.req.query("mode") || undefined,
      q: c.req.query("q") || undefined,
      collection: c.req.query("collection") || undefined,
      group_by: c.req.query("group_by") || undefined,
      limit: Number(c.req.query("limit")) || undefined,
    });
    return c.json(result as unknown as Json);
  } catch (e) {
    return err(c, 400, String((e as Error).message));
  }
});

// Admin: dedupe identical embeddings across indexes into the shared
// index, referenced by each originating index. Dry-run unless apply.
honoApp.post("/v1/rag/admin/dedupe", requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({} as Json)) as Json;
  const result = await dedupeEmbeddingsAcrossIndexes(jobCtx(c), {
    apply: body.apply === true,
  });
  if (result.applied) bustResponseCache("/v1/rag/collections");
  return c.json(result as unknown as Json);
});

// Admin: duplicate index entries — exact copies still stored in
// several places, plus deduped shared rows with their references.
honoApp.get("/v1/rag/admin/duplicates", requireAdmin, async (c) => {
  try {
    const result = await ragAdminDuplicates(jobCtx(c), {
      collection: c.req.query("collection") || undefined,
      limit: Number(c.req.query("limit")) || undefined,
      offset: Number(c.req.query("offset")) || undefined,
    });
    return c.json(result as unknown as Json);
  } catch (e) {
    return err(c, 400, String((e as Error).message));
  }
});

// Admin: raw record header + appropriateness checks + vector key
// slices (for visualization) for one stored row or shared reference.
honoApp.get("/v1/rag/admin/record", requireAdmin, async (c) => {
  try {
    const result = await ragAdminRecord(jobCtx(c), {
      collection: c.req.query("collection") || "",
      id: c.req.query("id") || "",
    });
    return c.json(result as unknown as Json);
  } catch (e) {
    return err(c, 400, String((e as Error).message));
  }
});

// Manual embeddings: embed arbitrary texts now, full vectors back.
honoApp.post("/v1/rag/admin/embed", requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({} as Json)) as Json;
  const texts = typeof body.text === "string"
    ? [body.text]
    : Array.isArray(body.texts)
    ? body.texts.map((t) => String(t ?? ""))
    : [];
  if (texts.length === 0 || texts.some((t) => !t.trim())) {
    return err(c, 400, "text or texts[] of non-empty strings is required");
  }
  if (texts.length > 32) return err(c, 400, "at most 32 texts per request");
  if (texts.some((t) => t.length > 8000)) {
    return err(c, 400, "each text must be at most 8000 characters");
  }
  const { vectors, model } = await embedTexts(texts);
  return c.json({
    model,
    dims: vectors[0]?.length ?? 0,
    service: embedEndpointStatus(),
    embeddings: vectors.map((v, index) => ({
      index,
      chars: texts[index].length,
      norm: Math.sqrt([...v].reduce((n, x) => n + x * x, 0)),
      vector: [...v],
    })),
  } as unknown as Json);
});

// Manual indexing: whole workspace now (incremental by sha unless
// force), or one file by path. Awaits embedding; counts are real.
honoApp.post("/v1/rag/admin/index-workspace", requireAdmin, async (c) => {
  bustResponseCache("/v1/rag/collections");
  const body = await c.req.json().catch(() => ({} as Json)) as Json;
  const result = await indexWorkspaceLive(jobCtx(c), {
    force: body.force === true,
  });
  return c.json(result as unknown as Json);
});

honoApp.post("/v1/rag/admin/index-file", requireAdmin, async (c) => {
  bustResponseCache("/v1/rag/collections");
  const body = await c.req.json().catch(() => ({} as Json)) as Json;
  const path = typeof body.path === "string" ? body.path.trim() : "";
  if (!path) return err(c, 400, "path is required");
  const ctx = jobCtx(c);
  const s = store(ctx.caps);
  const manifests = await allManifests(s);
  const m = manifests.find((x) => x.path === path);
  if (!m) {
    return c.json(
      { error: { message: `no such workspace file: ${path}`, type: "not_found" } },
      404,
    );
  }
  if (m.binary) return err(c, 400, `${path} is binary; not indexable`);
  const text = new TextDecoder().decode(await readAll(s, m));
  const ingester = createRagIngester({ caps: ctx.caps });
  const result = await indexFileText(
    ctx.caps,
    ctx.caps?.namespace ?? "shared",
    path,
    text,
    m.sha,
    { force: body.force === true, ingester },
  );
  const stats = await ingester.flush();
  return c.json({ ...result, ...stats } as unknown as Json);
});
}
