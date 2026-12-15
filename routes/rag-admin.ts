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
import { embedEndpointStatus } from "../toolbox/embed-client.ts";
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
