// Cross-index dedupe: one shared row, referenced by each index.
import { listChunksScoped, putRagChunk } from "../toolbox/rag.ts";
import {
  dedupeEmbeddingsAcrossIndexes,
  listSharedRefs,
  SHARED_COLLECTION,
} from "../toolbox/rag-shared.ts";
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
const vec = quantize(new Float32Array(384).fill(0.01));
const chunk = (ns: string, coll: string, kind: string, id: string, text: string) => ({
  id, coll, doc: `${coll}.md`, source: `${coll}:${id}`, ord: 1, text,
  vec, hash: id, at: Date.now(), kind, scope: { namespace: ns },
  links: { filePath: `${coll}.md` }, embed_model: "test-384", dims: 384,
  meta: { descriptor: `${kind} ${id}` },
});

Deno.test("dedupe job: duplicate across indexes -> shared + references", async () => {
  const ns = `dedupe-${crypto.randomUUID()}`;
  const ctx = ctxFor(ns);
  const s = store(ctx.caps);
  const text = "identical embedding content in two indexes";
  await s.put(["rag", "d", "rag-code", "a1"], chunk(ns, "rag-code", "code", "a1", text));
  await s.put(["rag", "d", "rag-docs", "b1"], chunk(ns, "rag-docs", "doc", "b1", text));
  await s.put(["rag", "d", "rag-code", "solo"], chunk(ns, "rag-code", "code", "solo", "unique code content"));

  const dry = await dedupeEmbeddingsAcrossIndexes(ctx);
  assert(!dry.applied && dry.groups === 1 && dry.duplicate_rows === 2);
  assert(await s.get(["rag", "d", "rag-code", "a1"]), "dry run keeps rows");

  const done = await dedupeEmbeddingsAcrossIndexes(ctx, { apply: true });
  assert(done.shared_rows === 1 && done.references === 2);
  assert(!(await s.get(["rag", "d", "rag-code", "a1"])), "copy removed from code");
  assert(!(await s.get(["rag", "d", "rag-docs", "b1"])), "copy removed from docs");
  const shared = await s.list<{ id: string }>(["rag", "d", SHARED_COLLECTION], { limit: 10 });
  assert(shared.length === 1, `one shared row: ${shared.length}`);
  const refs = await listSharedRefs(ctx);
  assert(refs.length === 2 && refs.every((r) => r.shared_id === shared[0].value.id));

  // Each index still sees the embedding, with its own identity/context.
  const code = await listChunksScoped(ctx, "rag-code", ns);
  const docs = await listChunksScoped(ctx, "rag-docs", ns);
  assert(code.some((c) => c.id === "a1" && c.text === text && c.kind === "code"));
  assert(code.some((c) => c.id === "solo"), "unique row untouched");
  assert(docs.some((c) => c.id === "b1" && c.text === text && c.kind === "doc"));
});

Deno.test("write path: second index copy auto-shares instead of duplicating", async () => {
  const ns = `dedupe-write-${crypto.randomUUID()}`;
  const ctx = ctxFor(ns);
  const text = "written twice into different indexes";
  // deno-lint-ignore no-explicit-any
  await putRagChunk(ctx, chunk(ns, "rag-code", "code", "w1", text) as any);
  // deno-lint-ignore no-explicit-any
  await putRagChunk(ctx, chunk(ns, "rag-docs", "doc", "w2", text) as any);
  const s = store(ctx.caps);
  assert(!(await s.get(["rag", "d", "rag-code", "w1"])), "first migrated to shared");
  assert(!(await s.get(["rag", "d", "rag-docs", "w2"])), "second stored as reference");
  const shared = await s.list<{ id: string }>(["rag", "d", SHARED_COLLECTION], { limit: 10 });
  assert(shared.length === 1);
  assert((await listSharedRefs(ctx)).length === 2);
  assert((await listChunksScoped(ctx, "rag-code", ns)).length === 1);
  assert((await listChunksScoped(ctx, "rag-docs", ns)).length === 1);
});
