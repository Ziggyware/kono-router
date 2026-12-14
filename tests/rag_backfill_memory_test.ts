// Backfill memory bound (Dec 13): the 512 MB live host OOM-restarted
// when the first backfill ran beside the local embedder, and the job
// still froze at listed=100/scanned=1. In-flight work is now capped
// by count AND bytes, existing-chunk dedupe lists ids only (paged,
// keys-only), and a heap guard shrinks/pauses the job under memory
// pressure instead of killing the host.
import {
  createBackfillJob,
  runBackfillJob,
  type BackfillRun,
} from "../toolbox/rag-backfill.ts";
import { createMemoryGuard } from "../toolbox/rag-backfill-memory.ts";
import { createRagIngester } from "../toolbox/rag-ingest.ts";
import { buildChunkDraft } from "../toolbox/rag-schema.ts";
import { listChunkIdsScoped } from "../toolbox/rag.ts";
import { kvListPageSql } from "../kv-store.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const MB = 1024 * 1024;

Deno.test("memory guard: shrink then pause then recover, slice adapts", async () => {
  const readings = [100 * MB, 340 * MB, 500 * MB, 500 * MB, 120 * MB];
  let i = 0;
  const guard = createMemoryGuard({
    ceilingBytes: 384 * MB,
    sampler: () => ({
      rssBytes: readings[Math.min(i++, readings.length - 1)],
      heapUsedBytes: 0,
    }),
  });
  assert(guard.check().pressure === "ok", "under ceiling is ok");
  const shrink = guard.check();
  assert(shrink.pressure === "shrink", "85% of ceiling shrinks");
  assert(shrink.sliceSize === 8, `shrink slice 8, got ${shrink.sliceSize}`);
  let sleeps = 0;
  const relieved = await guard.relieve(async () => {
    sleeps++;
  });
  assert(sleeps >= 1, "guard paused/yielded over the ceiling");
  assert(relieved.pressure === "ok", "guard recovered after pressure fell");
  assert(relieved.sliceSize === 32, "full slice restored");
  assert(relieved.pauses >= 1, "pauses counted");
});

Deno.test("keys-only listing never selects the value column", () => {
  const sql = kvListPageSql("ASC", undefined, true);
  assert(sql.includes("NULL AS v"), `keys-only SQL: ${sql}`);
  assert(!sql.includes(", v,"), "value column not selected");
});

Deno.test("ingester: large synthetic source stays within in-flight caps", async () => {
  const namespace = `rag-mem-${crypto.randomUUID()}`;
  let maxBatch = 0;
  let maxBatchBytes = 0;
  const embed = async (texts: string[]) => {
    maxBatch = Math.max(maxBatch, texts.length);
    maxBatchBytes = Math.max(
      maxBatchBytes,
      texts.reduce((n, t) => n + t.length * 2 + 512, 0),
    );
    return {
      vectors: texts.map(() => {
        const v = new Float32Array(384);
        v[0] = 0.5;
        return v;
      }),
      model: "test-mem-384",
    };
  };
  const ingester = createRagIngester({
    embed,
    caps: { namespace },
    cacheExisting: true,
    batchSize: 16,
    maxInFlightDrafts: 64,
    maxInFlightBytes: 512 * 1024,
    maxEmbedBytes: 64 * 1024,
  });
  // 600 drafts x ~4 KB text: far beyond one window; fed in waves the
  // way backfill emit does, every wave must drain within the caps.
  let indexed = 0;
  for (let wave = 0; wave < 6; wave++) {
    const drafts = [];
    for (let n = 0; n < 100; n++) {
      drafts.push(await buildChunkDraft({
        kind: "chat",
        namespace,
        text: `synthetic ${wave}-${n} ` + "x".repeat(4096),
        doc: `run-${wave}-${n}`,
        source: "chat:synthetic",
        ord: n,
      }));
    }
    ingester.ingestDrafts(drafts);
    const stats = await ingester.flush();
    indexed += stats.indexed;
    assert(stats.failed === 0, `wave ${wave} no failures`);
  }
  assert(indexed === 600, `all 600 indexed, got ${indexed}`);
  assert(maxBatch <= 16, `embed batch count capped, saw ${maxBatch}`);
  assert(
    maxBatchBytes <= 64 * 1024 + 8192,
    `embed batch bytes capped, saw ${maxBatchBytes}`,
  );
  // Dedupe listing is ids-only and paged: count matches, no payloads.
  const ctx: ToolContext = {
    signal: AbortSignal.timeout(30_000),
    now: Date.now(),
    deadlineMs: 30_000,
    locals: {},
    caps: { namespace },
  };
  const { ids, count } = await listChunkIdsScoped(ctx, "rag-chat", namespace, 64);
  assert(count === 600 && ids.size === 600, `ids paged to 600, got ${count}`);
});

Deno.test("backfill job: heap guard pauses under pressure, job completes", async () => {
  const namespace = `rag-mem-job-${crypto.randomUUID()}`;
  const ctx: ToolContext = {
    signal: AbortSignal.timeout(60_000),
    now: Date.now(),
    deadlineMs: 60_000,
    locals: {},
    caps: { namespace },
  };
  const runs: BackfillRun[] = Array.from({ length: 12 }, (_, n) => ({
    runId: `run-mem-${n}`,
    owner: "owner-a",
    load: async () =>
      ({
        version: 1,
        runId: `run-mem-${n}`,
        owner: "owner-a",
        claim: null,
        status: "completed",
        seq: 1,
        persistent: true,
        streamedTextByteOffset: 0,
        model: "test",
        messages: [{ role: "user", content: `memory bound run ${n} ` + "y".repeat(2048) }],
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
      }) as never,
  }));
  // Over the ceiling for the first samples, then recovered: the job
  // must pause/yield, record memory in progress, and still finish.
  let samples = 0;
  const memorySampler = () => {
    samples++;
    return {
      rssBytes: samples <= 4 ? 600 * MB : 150 * MB,
      heapUsedBytes: 0,
    };
  };
  const embed = async (texts: string[]) => ({
    vectors: texts.map(() => {
      const v = new Float32Array(384);
      v[0] = 0.5;
      return v;
    }),
    model: "test-mem-384",
  });
  const opts = {
    namespace,
    sources: ["chat" as const],
    ownerHash: "owner-a",
    embed,
    listRuns: async () => runs,
    progressIntervalMs: 0,
    memoryCeilingBytes: 384 * MB,
    memorySampler,
  };
  const job = await createBackfillJob(ctx, opts);
  const started = Date.now();
  const done = await runBackfillJob(ctx, job.job_id, opts);
  assert(Date.now() - started < 20_000, "job finished promptly");
  assert(done.status === "done", `job done, got ${done.status}: ${done.errors.join("; ")}`);
  assert(done.chunks_added === 12, `12 chunks landed, got ${done.chunks_added}`);
  assert(
    typeof done.progress?.memory_mb === "number",
    "memory reading recorded in progress",
  );
});
