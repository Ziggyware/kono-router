// Backfill + reindex acceptance tests (Packet 3).
// Written BEFORE the implementation: these must FAIL until
// toolbox/rag-backfill.ts (and the routes/rag.ts endpoints) exist.
//
// Contract: an async, checkpointed, resumable, bounded backfill job fills
// the kind collections from every in-scope source (chat, tool, code, docs,
// trace, catalog, skills; eval has no durable store and reports zero),
// lands in the CALLER's namespace, never indexes another owner's runs,
// never inherits Packet 2's delete-before-build for changed files
// (build fresh, then swap), and a second run is a free no-op (dupes).
import {
  createBackfillJob,
  getBackfillJob,
  resumeBackfillJob,
  runBackfillJob,
  type BackfillJobRecord,
  type BackfillRun,
  type BackfillSource,
  type BackfillSourceStats,
} from "../toolbox/rag-backfill.ts";
import { reindexCollection } from "../toolbox/rag-reindex.ts";
import { listChunksScoped } from "../toolbox/rag.ts";
import { store } from "../toolbox/store.ts";
import { putFile } from "../toolbox/files/store.ts";
import { startTrace } from "../trace.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const ns = () => `rag-bf-${crypto.randomUUID()}`;
const ctxFor = (namespace: string): ToolContext => ({
  signal: AbortSignal.timeout(30_000),
  now: Date.now(),
  deadlineMs: 30_000,
  locals: {},
  caps: { namespace },
});

/** Deterministic stub embedder: 384-dim, model name recorded per chunk. */
const stubEmbed = async (texts: string[]) => ({
  vectors: texts.map((t) => {
    const v = new Float32Array(384);
    v[0] = 0.5 + (t.length % 10) / 100;
    v[1] = 0.25;
    return v;
  }),
  model: "test-backfill-384",
});

const stubEmbedV2 = async (texts: string[]) => ({
  vectors: texts.map((t) => {
    const v = new Float32Array(384);
    v[0] = 0.1 + (t.length % 7) / 100;
    v[1] = 0.75;
    return v;
  }),
  model: "test-backfill-384-v2",
});

/** Fake checkpoint runs: run-bf-1 belongs to owner-a (the caller), run-bf-2
 *  belongs to owner-b (another owner — must NEVER be indexed). */
function fakeRuns(): BackfillRun[] {
  return [
    {
      runId: "run-bf-1",
      owner: "owner-a",
      load: async () => ({
        version: 1,
        runId: "run-bf-1",
        owner: "owner-a",
        claim: null,
        status: "completed",
        seq: 1,
        persistent: true,
        streamedTextByteOffset: 0,
        model: "test",
        messages: [
          { role: "user", content: "Backfill the quokka ledger decision please" },
          { role: "assistant", content: null, tool_calls: [{ id: "bf-call-1", type: "function", function: { name: "fs_read", arguments: "{\"path\":\"backfill-notes.txt\"}" } }] },
          { role: "tool", tool_call_id: "bf-call-1", content: "backfill file body: quokka ledger" },
          { role: "assistant", content: "Done — the quokka ledger is migrated." },
        ],
        toolRound: 1,
        streamedText: "",
        tried: [],
        seenCalls: [],
        pendingToolCalls: [],
        stallRounds: 0,
        gateRounds: 0,
        lengthTurns: 0,
        lastEventSeq: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    },
    {
      runId: "run-bf-2",
      owner: "owner-b",
      load: async () => ({
        version: 1,
        runId: "run-bf-2",
        owner: "owner-b",
        claim: null,
        status: "completed",
        seq: 1,
        persistent: true,
        streamedTextByteOffset: 0,
        model: "test",
        messages: [
          { role: "user", content: "Owner B secret plans for the vault" },
        ],
        toolRound: 0,
        streamedText: "",
        tried: [],
        seenCalls: [],
        pendingToolCalls: [],
        stallRounds: 0,
        gateRounds: 0,
        lengthTurns: 0,
        lastEventSeq: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    },
  ];
}

async function seedVfs(namespace: string): Promise<void> {
  const s = store({ namespace });
  await putFile(s, "src/alpha.ts", new TextEncoder().encode(
    "export function alphaFunction(x: number): number {\n  // Computes the alpha total for the quokka ledger.\n  return x * 2;\n}\n",
  ));
  await putFile(s, "docs/guide.md", new TextEncoder().encode(
    "# Guide\n\n## Quokka ledger\n\nThe quokka ledger backfill runbook lives here.\n",
  ));
}

const ALL_SOURCES: BackfillSource[] = ["chat", "tool", "code", "docs", "trace", "eval", "catalog", "skills"];

/** per_source is Partial — unwrap one source's stats or fail loudly. */
function srcStats(rec: BackfillJobRecord, source: BackfillSource): BackfillSourceStats {
  const v = rec.per_source[source];
  assert(v !== undefined, `per_source.${source} present`);
  return v;
}

Deno.test("rag backfill: all sources land in the caller's namespace; other owners' runs are never indexed", async () => {
  const namespace = ns();
  await seedVfs(namespace);
  const root = startTrace("tools.execute", {});
  const child = root.child("tool", { name: "fs_read", id: "bf-trace-1" });
  child.io("request", { id: "bf-trace-1", name: "fs_read", arguments: { path: "backfill-trace.txt" } });
  child.io("response", { ok: true, result: "backfill trace body" });
  child.end("ok", { ms: 9 });
  root.end("ok");

  const ctx = ctxFor(namespace);
  const job = await createBackfillJob(ctx, {
    namespace,
    sources: ALL_SOURCES,
    ownerHash: "owner-a",
    embed: stubEmbed,
    listRuns: async () => fakeRuns(),
    catalogRows: async () => [{ provider: "quokka-provider", models: ["quokka-1", "quokka-2"] }],
    skillRecords: async () => [{
      tool: "fs_read",
      calls: 12,
      errors: 1,
      repairs: 0,
      alpha: 11,
      beta: 2,
      mu_log_ms: 2.1,
      var_log_ms: 0.4,
      updated_at: Date.now(),
      last_ok_at: Date.now(),
      last_error: null,
      error_codes: { NOT_FOUND: 1 },
    }],
  });
  assert(job.status === "running", "job starts running");
  const done = await runBackfillJob(ctx, job.job_id, {
    namespace,
    embed: stubEmbed,
    listRuns: async () => fakeRuns(),
    catalogRows: async () => [{ provider: "quokka-provider", models: ["quokka-1", "quokka-2"] }],
    skillRecords: async () => [{
      tool: "fs_read",
      calls: 12,
      errors: 1,
      repairs: 0,
      alpha: 11,
      beta: 2,
      mu_log_ms: 2.1,
      var_log_ms: 0.4,
      updated_at: Date.now(),
      last_ok_at: Date.now(),
      last_error: null,
      error_codes: { NOT_FOUND: 1 },
    }],
  });
  assert(done.status === "done", `job finishes done, got ${done.status}: ${JSON.stringify(done.errors)}`);
  assert(done.chunks_added > 0, "chunks were added");
  assert(srcStats(done, "chat").indexed >= 3, `chat source indexed the caller's turns, got ${srcStats(done, "chat").indexed}`);
  assert(srcStats(done, "tool").indexed >= 1, `tool source reconstructed the call+result, got ${srcStats(done, "tool").indexed}`);
  assert(srcStats(done, "code").indexed >= 1, `code source indexed the VFS file, got ${srcStats(done, "code").indexed}`);
  assert(srcStats(done, "docs").indexed >= 1, `docs source indexed the guide, got ${srcStats(done, "docs").indexed}`);
  assert(srcStats(done, "trace").indexed >= 1, `trace source indexed the ring span, got ${srcStats(done, "trace").indexed}`);
  assert(srcStats(done, "eval").indexed === 0, "eval has no durable store: zero, with a note");
  const evalNote = srcStats(done, "eval").note;
  assert(typeof evalNote === "string" && evalNote.length > 0, "eval zero is explained, not silent");
  assert(srcStats(done, "catalog").indexed >= 1, `catalog source indexed the provider, got ${srcStats(done, "catalog").indexed}`);
  assert(srcStats(done, "skills").indexed >= 1, `skills source indexed the record, got ${srcStats(done, "skills").indexed}`);

  // Nothing from owner-b leaked into the caller's namespace.
  const chat = await listChunksScoped(ctx, "rag-chat", namespace);
  assert(chat.every((c) => !c.text.includes("Owner B secret plans")), "other owner's run was not indexed");
  assert(chat.some((c) => c.text.includes("quokka ledger decision")), "caller's turn indexed");
  const tool = await listChunksScoped(ctx, "rag-tool", namespace);
  assert(tool.some((c) => c.text.includes("backfill-notes.txt") && c.text.includes("quokka ledger")), "tool call+result in one unit");
  const code = await listChunksScoped(ctx, "rag-code", namespace);
  assert(code.some((c) => c.links?.symbol === "alphaFunction"), "VFS function indexed");
  const docs = await listChunksScoped(ctx, "rag-docs", namespace);
  assert(docs.some((c) => c.text.includes("Quokka ledger")), "guide section indexed");
  const trace = await listChunksScoped(ctx, "rag-trace", namespace);
  assert(trace.some((c) => c.text.includes("backfill-trace.txt")), "trace summary indexed");
  // Persistence: the finished record is readable back.
  const reloaded = await getBackfillJob(ctx, job.job_id);
  assert(reloaded !== null && reloaded.status === "done", "job record persisted");
});

Deno.test("rag backfill: a second run is a free no-op (content-addressed dupes)", async () => {
  const namespace = ns();
  await seedVfs(namespace);
  const ctx = ctxFor(namespace);
  const opts = {
    namespace,
    sources: ["chat", "code", "docs"] as BackfillSource[],
    ownerHash: "owner-a",
    embed: stubEmbed,
    listRuns: async () => fakeRuns(),
  };
  const first = await createBackfillJob(ctx, opts);
  const firstDone = await runBackfillJob(ctx, first.job_id, opts);
  assert(firstDone.status === "done" && firstDone.chunks_added > 0, "first run adds chunks");
  const second = await createBackfillJob(ctx, opts);
  const secondDone = await runBackfillJob(ctx, second.job_id, opts);
  assert(secondDone.status === "done", "second run finishes");
  assert(secondDone.chunks_added === 0, `second run adds nothing, got ${secondDone.chunks_added}`);
  assert(secondDone.dupes_skipped > 0, `second run reports dupes, got ${secondDone.dupes_skipped}`);
});

Deno.test("rag backfill: changed files build fresh THEN swap (stale chunks survive a failed flush)", async () => {
  const namespace = ns();
  const s = store({ namespace });
  await putFile(s, "src/swap.ts", new TextEncoder().encode(
    "export function swapFunction(): string {\n  return \"version one\";\n}\n",
  ));
  const ctx = ctxFor(namespace);
  const opts = {
    namespace,
    sources: ["code"] as BackfillSource[],
    embed: stubEmbed,
  };
  const first = await createBackfillJob(ctx, opts);
  const firstDone = await runBackfillJob(ctx, first.job_id, opts);
  assert(srcStats(firstDone, "code").indexed === 1, "v1 indexed");
  let chunks = await listChunksScoped(ctx, "rag-code", namespace);
  assert(chunks.some((c) => c.text.includes("version one")), "v1 chunk present");

  // Change the file, then backfill with a DEAD embedder: the fresh build
  // cannot be written, so the stale v1 chunk must SURVIVE (Packet 2's
  // delete-before-build would have removed it first).
  await putFile(s, "src/swap.ts", new TextEncoder().encode(
    "export function swapFunction(): string {\n  return \"version two\";\n}\n",
  ));
  const dead = await createBackfillJob(ctx, {
    namespace,
    sources: ["code"] as BackfillSource[],
    embed: async () => {
      throw new Error("embedder is down");
    },
  });
  const deadDone = await runBackfillJob(ctx, dead.job_id, {
    namespace,
    sources: ["code"] as BackfillSource[],
    embed: async () => {
      throw new Error("embedder is down");
    },
  });
  assert(deadDone.status === "done", "failed-source job still finishes (errors recorded, not thrown)");
  assert(srcStats(deadDone, "code").errors.length > 0, "embedder failure recorded on the source");
  chunks = await listChunksScoped(ctx, "rag-code", namespace);
  assert(chunks.some((c) => c.text.includes("version one")), "stale v1 chunk SURVIVES the failed flush");
  assert(!chunks.some((c) => c.text.includes("version two")), "v2 was never written");

  // Healthy re-run swaps v1 out for v2.
  const third = await createBackfillJob(ctx, opts);
  const thirdDone = await runBackfillJob(ctx, third.job_id, opts);
  assert(srcStats(thirdDone, "code").indexed >= 1, "v2 indexed on the healthy re-run");
  chunks = await listChunksScoped(ctx, "rag-code", namespace);
  assert(chunks.some((c) => c.text.includes("version two")), "v2 chunk present after swap");
  assert(!chunks.some((c) => c.text.includes("version one")), "stale v1 chunk removed by the swap");
});

Deno.test("rag backfill: bounded per run — a tiny chunk budget stops the job with bounded_stop", async () => {
  const namespace = ns();
  await seedVfs(namespace);
  const ctx = ctxFor(namespace);
  const opts = {
    namespace,
    sources: ["chat", "code", "docs"] as BackfillSource[],
    ownerHash: "owner-a",
    embed: stubEmbed,
    listRuns: async () => fakeRuns(),
    maxChunks: 2,
  };
  const job = await createBackfillJob(ctx, opts);
  const done = await runBackfillJob(ctx, job.job_id, opts);
  assert(done.status === "done", "bounded job finishes");
  assert(done.bounded_stop === true, "budget exhaustion is reported");
  assert(done.chunks_added <= 2, `at most the budget was added, got ${done.chunks_added}`);
});

Deno.test("rag backfill: resume continues from the persisted checkpoint cursor", async () => {
  const namespace = ns();
  await seedVfs(namespace);
  const ctx = ctxFor(namespace);
  const opts = {
    namespace,
    sources: ["chat", "code"] as BackfillSource[],
    ownerHash: "owner-a",
    embed: stubEmbed,
    listRuns: async () => fakeRuns(),
  };
  const job = await createBackfillJob(ctx, opts);
  const done = await runBackfillJob(ctx, job.job_id, opts);
  assert(done.status === "done", "first run completes");
  assert(srcStats(done, "code").indexed >= 1, "first run indexed the code source");
  // Simulate an interrupted job in a FRESH namespace: a record whose
  // cursor says source 0 (chat) is done and source 1 (code) is next.
  // Resuming must run only the remainder — the code source indexes its
  // one new chunk on top of the four carried chat chunks.
  const namespace2 = ns();
  await seedVfs(namespace2);
  const ctx2 = ctxFor(namespace2);
  const opts2 = { ...opts, namespace: namespace2 };
  const interrupted = await createBackfillJob(ctx2, opts2);
  const stored = await getBackfillJob(ctx2, interrupted.job_id);
  assert(stored !== null, "interrupted record exists");
  stored.checkpoint = { next_source: 1 };
  stored.per_source = { chat: { scanned: 4, indexed: 4, chunks: 4, dupes: 0, errors: [] } };
  stored.files_scanned = 1;
  stored.chunks_added = 4;
  await store({ namespace: namespace2 }).put(["rag", "jobs", interrupted.job_id], stored);
  const resumed = await resumeBackfillJob(ctx2, interrupted.job_id, opts2);
  assert(resumed.status === "done", "resume finishes");
  assert(srcStats(resumed, "code").indexed >= 1, "resume ran the remaining code source");
  assert(resumed.chunks_added === 5, `resume added only the code chunks (4 carried + 1 new), got ${resumed.chunks_added}`);
  assert(resumed.per_source.chat?.indexed === 4, "carried chat stats survive the resume");
});

Deno.test("rag reindex: re-embeds every chunk under the current model and reports mismatches fixed", async () => {
  const namespace = ns();
  const ctx = ctxFor(namespace);
  // Seed with the v1 stub embedder (384-dim), then reindex with v2.
  const { createRagIngester } = await import("../toolbox/rag-ingest.ts");
  const { buildCodeChunk } = await import("../toolbox/rag-code.ts");
  const ingester = createRagIngester({ embed: stubEmbed });
  ingester.ingestDrafts([await buildCodeChunk({
    namespace,
    filePath: "src/reindex.ts",
    symbol: "reindexMe",
    symbolKind: "function",
    signature: "export function reindexMe(): void",
    docstring: "Reindex this function.",
    body: "export function reindexMe(): void {}",
    lineStart: 1,
    lineEnd: 1,
  })]);
  const flushed = await ingester.flush();
  assert(flushed.indexed === 1, "seeded one chunk under v1");
  // Simulate a stale chunk from another model family: rewrite its dims to
  // 512 (code-index dims) directly in the store.
  const before = await listChunksScoped(ctx, "rag-code", namespace);
  assert(before.length === 1 && before[0].embed_model === "test-backfill-384", "v1 model recorded");
  const stale = { ...before[0], dims: 512 };
  await store({ namespace }).put(["rag", "d", "rag-code", stale.id], stale);
  const result = await reindexCollection(ctx, "rag-code", { embed: stubEmbedV2 });
  assert(result.before.chunks === 1, "before count reported");
  assert(result.after.chunks === 1, "after count reported");
  assert(result.reembedded === 1, "one chunk re-embedded");
  assert(result.dimension_mismatch_fixed === 1, "the 512-dim mismatch is counted as fixed");
  assert(result.embed_model === "test-backfill-384-v2", "current model recorded");
  const after = await listChunksScoped(ctx, "rag-code", namespace);
  assert(after[0].embed_model === "test-backfill-384-v2" && after[0].dims === 384, "chunk carries the new model + dims");
});

// --- HTTP surface (routes/rag.ts + openapi.json lockstep) --------------------
// These exercise the real endpoints (and the real MiniLM embedder chain)
// through app.fetch, the same way rag_api_test.ts does.

import { app } from "../main.ts";
import { kv } from "../state.ts";

const authHeaders = (): Record<string, string> => {
  const key = Deno.env.get("ROUTER_API_KEY");
  return key ? { authorization: `Bearer ${key}` } : {};
};
const adminHeaders = (): Record<string, string> => {
  // Admin routes are fail-closed: pin a test secret when the ambient
  // environment has none, instead of relying on an open admin tier.
  let secret = Deno.env.get("ADMIN_SECRET");
  if (!secret?.trim()) {
    secret = "rag-backfill-test-admin";
    Deno.env.set("ADMIN_SECRET", secret);
  }
  return { "x-admin-secret": secret };
};
async function httpPost(path: string, body: unknown, ns: string) {
  const res = await app.fetch(new Request(`http://router.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-kono-session": ns, ...authHeaders(), ...adminHeaders() },
    body: JSON.stringify(body),
  }));
  return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
}
async function httpGet(path: string, ns: string) {
  const res = await app.fetch(new Request(`http://router.test${path}`, {
    headers: { "x-kono-session": ns, ...authHeaders(), ...adminHeaders() },
  }));
  return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
}

Deno.test("rag backfill HTTP: POST starts a job, GET polls it to done", async () => {
  // The HTTP path normalizes the session header via toolNamespace()
  // (hyphens -> underscores), so the test namespace must already be in
  // normalized form or the seeded VFS lands in a different keyspace.
  const namespace = `rag_bf_${crypto.randomUUID().replace(/-/g, "_")}`;
  // Seed the VFS through the KV-backed store the HTTP path reads: the
  // unit seedVfs() uses the in-isolate MEM store, which the HTTP job
  // cannot see (toolCaps hands the routes the durable KV).
  const ks = store({ namespace, kv });
  await putFile(ks, "src/alpha.ts", new TextEncoder().encode(
    "export function alphaFunction(x: number): number {\n  return x * 2;\n}\n",
  ));
  await putFile(ks, "docs/guide.md", new TextEncoder().encode(
    "# Guide\n\n## Quokka ledger\n\nThe quokka ledger backfill runbook lives here.\n",
  ));
  await putFile(ks, "docs/second.md", new TextEncoder().encode(
    "# Second\n\nA second document proves the HTTP chunk cap binds.\n",
  ));
  const started = await httpPost("/v1/rag/backfill", { sources: ["docs"], max_chunks: 1 }, namespace);
  assert(started.status === 202, `backfill starts with 202, got ${started.status}: ${JSON.stringify(started.json)}`);
  assert(typeof started.json.job_id === "string" && started.json.status === "running", "job_id + running status returned");
  const jobId = started.json.job_id as string;
  let job: Record<string, any> | null = null;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const polled = await httpGet(`/v1/rag/jobs/${jobId}`, namespace);
    assert(polled.status === 200, `job poll is 200, got ${polled.status}`);
    job = polled.json;
    if (job.status === "done" || job.status === "failed") break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert(job !== null && job.status === "done", `job finishes done, got ${JSON.stringify(job)}`);
  assert((job.per_source?.docs?.indexed ?? 0) >= 1, `docs source indexed via HTTP, got ${JSON.stringify(job.per_source)}`);
  assert(job.chunks_added === 1, `HTTP max_chunks cap enforced, got ${job.chunks_added}`);
  assert(job.options?.maxChunks === 1, "HTTP cap persisted on the job record");
  const docsCtx: ToolContext = {
    signal: AbortSignal.timeout(30_000),
    now: Date.now(),
    deadlineMs: 30_000,
    locals: {},
    caps: { namespace, kv },
  };
  const docs = await listChunksScoped(docsCtx, "rag-docs", namespace);
  assert(docs.length === 1, "the one capped doc chunk is readable afterwards");

  const unknown = await httpGet("/v1/rag/jobs/does-not-exist", namespace);
  assert(unknown.status === 404, "unknown job is 404");
  const bad = await httpPost("/v1/rag/backfill", { sources: ["nope"] }, namespace);
  assert(bad.status === 400, "unknown source is 400");
  const badBudget = await httpPost("/v1/rag/backfill", { sources: ["docs"], max_chunks: 0 }, namespace);
  assert(badBudget.status === 400, "out-of-range max_chunks is 400");
});

Deno.test("rag reindex HTTP: re-embeds a collection under the current model", async () => {
  const namespace = ns();
  const indexed = await httpPost("/v1/rag/index", {
    collection: "reindex-http",
    docs: [{ id: "rh1", text: "Reindex the quokka ledger runbook section about Postgres migration." }],
  }, namespace);
  assert(indexed.status === 200, JSON.stringify(indexed.json));
  const reindexed = await httpPost("/v1/rag/collections/reindex-http/reindex", {}, namespace);
  assert(reindexed.status === 200, `reindex is 200, got ${reindexed.status}: ${JSON.stringify(reindexed.json)}`);
  assert(reindexed.json.before?.chunks >= 1, "before count reported");
  assert(reindexed.json.after?.chunks === reindexed.json.before?.chunks, "after count matches");
  assert(reindexed.json.reembedded >= 1, "chunks re-embedded");
  assert(typeof reindexed.json.embed_model === "string" && reindexed.json.embed_model.length > 0, "current model reported");
});
