// Invalid row/index removal + query assortment.
import {
  ragAdminAudit,
  ragAdminCleanup,
  ragAdminQuery,
} from "../toolbox/rag-admin-query.ts";
import { buildTypeScriptChunks } from "../toolbox/rag-ts.ts";
import { store } from "../toolbox/store.ts";
import { quantize } from "../toolbox/vec.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
const ctxFor = (namespace: string): ToolContext => ({
  signal: AbortSignal.timeout(30_000),
  now: Date.now(),
  deadlineMs: 30_000,
  locals: {},
  caps: { namespace },
});

Deno.test("audit + cleanup removes invalid rows and empty indexes only", async () => {
  const ns = `audit-${crypto.randomUUID()}`;
  const ctx = ctxFor(ns);
  const s = store(ctx.caps);
  const vec = quantize(new Float32Array(384).fill(0.01));
  const good = {
    id: "good1", coll: "rag-code", doc: "src/a.ts", source: "code:src/a.ts#alpha",
    ord: 1, text: "function alpha returns one", vec, hash: "good1",
    at: Date.now(), kind: "code", scope: { namespace: ns },
    links: { filePath: "src/a.ts", symbol: "alpha" },
    embed_model: "test-384", dims: 384,
    meta: { descriptor: "function alpha · identity" },
  };
  await s.put(["rag", "d", "rag-code", "good1"], good);
  await s.put(["rag", "d", "rag-code", "empty1"], { ...good, id: "empty1", text: "   ", ord: 2 });
  await s.put(["rag", "d", "rag-code", "pending1"], { ...good, id: "pending1", text: "real text here", ord: 3, embed_model: "pending", vec: "", dims: 0 });
  await s.put(["rag", "d", "rag-code", "wrongns"], { ...good, id: "wrongns", text: "other namespace text", ord: 4, scope: { namespace: "elsewhere" } });
  await s.put(["rag", "d", "rag-code", "dupe1"], { ...good, id: "dupe1" });
  await s.put(["rag", "c", "empty-index"], { name: "empty-index", created: 1, updated: 1, docs: 0, chunks: 0, chars: 0, searches: 0 });
  await s.put(["rag", "c", "broken"], { name: "other-name" });
  await s.put(["rag", "file", "src/a.ts"], { sha: "x", coll: "rag-code", ids: ["good1", "empty1"], at: 1 });

  const audit = await ragAdminAudit(ctx);
  assert(audit.totals.valid === 1, `valid ${JSON.stringify(audit.totals)}`);
  assert(audit.totals.invalid === 4, `invalid ${audit.totals.invalid}`);
  assert(audit.invalid_indexes.includes("empty-index"));
  assert(audit.invalid_indexes.includes("broken"));

  const dry = await ragAdminCleanup(ctx);
  assert(!dry.applied && dry.would_remove_rows === 4 && dry.removed_rows === 0);
  assert(await s.get(["rag", "d", "rag-code", "empty1"]), "dry run deletes nothing");

  const done = await ragAdminCleanup(ctx, { apply: true });
  assert(done.removed_rows === 4, `removed ${done.removed_rows}`);
  assert(done.removed_indexes.includes("empty-index"));
  assert(await s.get(["rag", "d", "rag-code", "good1"]), "valid row kept");
  assert(!(await s.get(["rag", "d", "rag-code", "pending1"])), "invalid gone");
  assert(!(await s.get(["rag", "c", "empty-index"])), "empty index gone");
  const rec = await s.get<{ ids: string[] }>(["rag", "file", "src/a.ts"]);
  assert(rec?.ids.length === 1 && rec.ids[0] === "good1", "file record pruned");
  const after = await ragAdminAudit(ctx);
  assert(after.totals.invalid === 0, "clean after cleanup");
});

Deno.test("query assortment: facets, groups, similar, invalid, context", async () => {
  const ns = `query-${crypto.randomUUID()}`;
  const ctx = ctxFor(ns);
  const s = store(ctx.caps);
  const chunks = await buildTypeScriptChunks(
    "github/acme-app/src/shapes.ts",
    "export interface Circle { radius: number; area(): number; }\nexport const PI2: number = 6.28;\n",
    { namespace: ns, fileSha: "sha" },
  );
  const vec = quantize(new Float32Array(384).fill(0.02));
  for (const c of chunks) {
    await s.put(["rag", "d", "rag-code", c.id], {
      ...c, vec, embed_model: "test-384", dims: 384,
    });
  }
  const byFacet = await ragAdminQuery(ctx, { mode: "facet", q: "types" });
  assert("results" in byFacet && (byFacet.total ?? 0) >= 2, "facet query");
  const first = (byFacet as { results: Array<Record<string, unknown>> }).results[0];
  const context = first.context as Record<string, string>;
  assert(context.solution === "github/acme-app" && context.filename === "shapes.ts");
  assert(String(first.descriptor).includes("types"));

  const grouped = await ragAdminQuery(ctx, { mode: "group", group_by: "facet" });
  assert("groups" in grouped && grouped.groups?.some((g) => g.key === "identity"));
  const byProject = await ragAdminQuery(ctx, { mode: "project", q: "acme-app" });
  assert("results" in byProject && (byProject.total ?? 0) === chunks.length);
  const similar = await ragAdminQuery(ctx, { mode: "similar", q: chunks[0].id });
  assert("results" in similar && (similar.total ?? 0) === chunks.length - 1);
  const invalid = await ragAdminQuery(ctx, { mode: "invalid" });
  assert("results" in invalid && (invalid.total ?? 0) === 0, "all valid");
  const desc = await ragAdminQuery(ctx, { mode: "descriptor", q: "Circle.radius" });
  assert("results" in desc && (desc.total ?? 0) >= 3, "member descriptor facets");
});
