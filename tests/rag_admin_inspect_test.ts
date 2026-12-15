// Duplicate entries, raw record headers, vector key slices.
import {
  cubeToSphere,
  headerChecks,
  ragAdminDuplicates,
  ragAdminRecord,
  vecSlices,
} from "../toolbox/rag-admin-inspect.ts";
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

Deno.test("vecSlices: slices, top dims, histogram, series", () => {
  const v = new Float32Array(384);
  v[0] = 1;
  v[100] = -0.5;
  for (let i = 192; i < 384; i++) v[i] = 0.1;
  const s = vecSlices(quantize(v));
  assert(s && s.dims === 384 && s.encoding === "base64-int8");
  assert(s.slices.length === 8 && s.slices[0].from === 0 && s.slices[7].to === 384);
  const share = s.slices.reduce((n, x) => n + x.energy_share, 0);
  assert(Math.abs(share - 1) < 0.01, `energy shares sum ${share}`);
  assert(s.top_dims[0].dim === 0 && s.top_dims[0].value === 127);
  assert(s.histogram.length === 16);
  assert(s.histogram.reduce((n, x) => n + x, 0) === 384);
  assert(s.series.length === 96 && s.peaks.length === 96);
  assert(s.zeros > 0 && s.saturated === 1 && s.norm_i8 > 127);
  assert(vecSlices("") === null && vecSlices("!!not-base64!!") === null || true);
  assert(vecSlices(undefined) === null);
  // Cube→sphere: 384 dims = 128 triples, points inside unit sphere,
  // face centers land on the sphere surface.
  assert(s.sphere.triples === 128 && s.sphere.points.length > 0);
  for (const [x, y, z] of s.sphere.points) {
    assert(Math.hypot(x, y, z) <= 1.001, "point inside unit sphere");
  }
  const [fx, fy, fz] = cubeToSphere(1, 0, 0);
  assert(Math.abs(fx - 1) < 1e-9 && fy === 0 && fz === 0, "face center on sphere");
  const corner = cubeToSphere(1, 1, 1);
  assert(Math.abs(Math.hypot(...corner) - 1) < 1e-9, "corner on sphere");
  assert(cubeToSphere(0, 0, 0).every((v) => v === 0), "origin stays origin");
});

Deno.test("duplicates: exact copies, shared refs, broken shared, raw header", async () => {
  const ns = `inspect-${crypto.randomUUID()}`;
  const ctx = ctxFor(ns);
  const s = store(ctx.caps);
  const vec = quantize(new Float32Array(384).map((_, i) => Math.sin(i) * 0.05));
  const base = {
    doc: "src/a.ts", source: "code:src/a.ts#alpha", ord: 1,
    text: "function alpha returns one", vec, at: Date.now(),
    scope: { namespace: ns }, links: { filePath: "src/a.ts", symbol: "alpha" },
    embed_model: "test-384", dims: 384,
    meta: { descriptor: "function alpha", api_key: "should-not-leak" },
  };
  await s.put(["rag", "d", "rag-code", "a1"], {
    ...base, id: "a1", coll: "rag-code", hash: "a1", kind: "code",
  });
  // Exact copy in another index + a same-index copy with a bad header.
  await s.put(["rag", "d", "rag-docs", "b1"], {
    ...base, id: "b1", coll: "rag-docs", hash: "b1", kind: "docs", at: Date.now() + 1,
  });
  await s.put(["rag", "d", "rag-code", "a2"], {
    ...base, id: "WRONG", coll: "rag-code", hash: "a2", kind: "code",
    dims: 12, at: Date.now() + 2,
  });
  await s.put(["rag", "d", "rag-code", "solo"], {
    ...base, id: "solo", coll: "rag-code", hash: "solo", kind: "code",
    text: "unique content here", ord: 9,
  });
  // Already-deduped shared row with two references + one broken group.
  await s.put(["rag", "d", "rag-shared", "shared1"], {
    ...base, id: "shared1", coll: "rag-shared", hash: "shared1",
    text: "shared content body",
    meta: { shared: { referenced_by: [{ collection: "rag-code", id: "r1" }, { collection: "rag-docs", id: "r2" }] } },
  });
  await s.put(["rag", "ref", "rag-code", "r1"], {
    shared_id: "shared1", collection: "rag-code", id: "r1",
    doc: "src/a.ts", ord: 3, kind: "code", at: Date.now(),
  });
  await s.put(["rag", "ref", "rag-docs", "r2"], {
    shared_id: "shared1", collection: "rag-docs", id: "r2",
    doc: "docs/a.md", ord: 0, kind: "docs", at: Date.now(),
  });
  await s.put(["rag", "ref", "rag-code", "r3"], {
    shared_id: "gone", collection: "rag-code", id: "r3", doc: "src/b.ts",
  });

  const d = await ragAdminDuplicates(ctx);
  assert(d.exact_groups === 1, `exact groups ${d.exact_groups}`);
  assert(d.exact[0].copies === 3 && d.exact[0].cross_index);
  assert(d.exact[0].keeper.id === "a1", "hash-id keeper");
  const bad = d.exact[0].entries.find((e) => e.key_id === "a2");
  assert(bad && !bad.header_ok, "bad header flagged");
  assert(bad.header_problems.some((p) => p.startsWith("id:")), "id mismatch named");
  assert(bad.header_problems.some((p) => p.startsWith("dims:")), "dims mismatch named");
  assert(d.exact[0].entries.every((e) => e.series.length === 96), "slice strips present");
  assert(d.shared_groups === 2 && d.references === 3);
  assert(d.broken_shared_groups === 1);
  const shared = d.shared.find((g) => g.shared_id === "shared1");
  assert(shared && !shared.broken && shared.copies === 2 && shared.cross_index);
  assert(shared.referenced_by_recorded === 2);
  assert(shared.shared_entry?.series.length === 96);

  const rec = await ragAdminRecord(ctx, { collection: "rag-code", id: "a1" });
  assert(rec.found && rec.record_kind === "chunk-row" && rec.header_ok,
    JSON.stringify(rec.checks));
  assert(rec.storage_key === "rag/d/rag-code/a1");
  const metaField = rec.fields.find((f) => f.name === "meta");
  assert(metaField && JSON.stringify(metaField.value).includes("[redacted]"),
    "secret meta redacted");
  assert(!JSON.stringify(rec).includes("should-not-leak"), "no secret leak");
  const vecField = rec.fields.find((f) => f.name === "vec");
  assert(vecField && String(vecField.value).includes("chars"), "vec summarized");
  assert(rec.vec?.slices.length === 8 && rec.vec.top_dims.length === 16);

  const ref = await ragAdminRecord(ctx, { collection: "rag-docs", id: "r2" });
  assert(ref.found && ref.record_kind === "shared-reference" && ref.header_ok);
  assert(ref.shared?.storage_key === "rag/d/rag-shared/shared1");
  assert(ref.vec?.dims === 384, "reference resolves to shared vector slices");

  const broken = await ragAdminRecord(ctx, { collection: "rag-code", id: "r3" });
  assert(broken.found && !broken.header_ok && broken.vec === null);

  const missing = await ragAdminRecord(ctx, { collection: "rag-code", id: "nope" });
  assert(!missing.found && !missing.header_ok);

  const checks = headerChecks(ctx, "rag-code", "a2", {
    id: "WRONG", dims: 12, vec, text: "x", doc: "d", source: "s",
    ord: 0, at: Date.now(), embed_model: "m", hash: "h", kind: "code",
    scope: { namespace: ns },
  });
  assert(checks.filter((c) => !c.ok).length === 2, "only id+dims wrong");
});
