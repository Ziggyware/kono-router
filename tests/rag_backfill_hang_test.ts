// Backfill hang regression (Dec 13, third failure mode): job moved
// (scanned 1->2, chunks 11->15) then every progress field froze for
// 22 minutes while health stayed alive. Unbounded awaits underneath
// the per-op races: ONNX inference (no timeout, zombie session),
// libSQL execute (no abort), the ingester flush singleton (one hung
// flush returned to every later emit), and a pre-index job invisible
// to the boot sweep. These tests seed each hang and prove the job
// records a skip and keeps moving.
import {
  createBackfillJob,
  getBackfillJob,
  runBackfillJob,
  type BackfillRun,
} from "../toolbox/rag-backfill.ts";
import { listChunksScoped } from "../toolbox/rag.ts";
import {
  __setNeuralExtractorForTest,
  neuralEmbed,
  neuralEmbedUnloadCount,
  unloadNeuralEmbed,
} from "../toolbox/neural-embed.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function checkpoint(runId: string, text: string) {
  return {
    version: 1,
    runId,
    owner: "owner-a",
    claim: null,
    status: "completed",
    seq: 1,
    persistent: true,
    streamedTextByteOffset: 0,
    model: "test",
    messages: [{ role: "user", content: text }],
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
  };
}

function makeCtx(namespace: string): ToolContext {
  return {
    signal: AbortSignal.timeout(60_000),
    now: Date.now(),
    deadlineMs: 60_000,
    locals: {},
    caps: { namespace },
  };
}

const okEmbed = async (texts: string[]) => ({
  vectors: texts.map(() => {
    const v = new Float32Array(384);
    v[0] = 0.5;
    return v;
  }),
  model: "test-hang-384",
});

Deno.test("neural embed: hanging inference times out, session recreated, next batch works", async () => {
  const prevLocal = Deno.env.get("KONO_EMBED_LOCAL");
  const prevTimeout = Deno.env.get("KONO_EMBED_INFER_TIMEOUT_MS");
  Deno.env.set("KONO_EMBED_LOCAL", "1");
  Deno.env.set("KONO_EMBED_INFER_TIMEOUT_MS", "150");
  try {
    unloadNeuralEmbed();
    const before = neuralEmbedUnloadCount();
    // Session 1 hangs forever inside inference (the zombie).
    __setNeuralExtractorForTest(
      (() => new Promise(() => {})) as never,
    );
    const started = Date.now();
    const hung = await neuralEmbed(["hello"]);
    assert(hung === null, "hanging inference falls back (null), not forever");
    assert(Date.now() - started < 3_000, "inference timeout fired promptly");
    assert(
      neuralEmbedUnloadCount() === before + 1,
      "poisoned session disposed on timeout",
    );
    // Session 2 (recreated) works: later batches are not poisoned.
    __setNeuralExtractorForTest((async (texts: string[]) => ({
      data: new Float32Array(texts.length * 384).fill(0.25),
      dims: [texts.length, 384],
    })) as never);
    const ok = await neuralEmbed(["hello", "world"]);
    assert(ok !== null && ok.vectors.length === 2, "recreated session embeds");
    assert(ok.vectors[0].length === 384, "vector dims preserved");
  } finally {
    __setNeuralExtractorForTest(null);
    unloadNeuralEmbed();
    if (prevLocal === undefined) Deno.env.delete("KONO_EMBED_LOCAL");
    else Deno.env.set("KONO_EMBED_LOCAL", prevLocal);
    if (prevTimeout === undefined) {
      Deno.env.delete("KONO_EMBED_INFER_TIMEOUT_MS");
    } else Deno.env.set("KONO_EMBED_INFER_TIMEOUT_MS", prevTimeout);
  }
});

Deno.test("rag backfill: hanging embed batch times out; job continues and lands healthy runs", async () => {
  const namespace = `rag-hang-embed-${crypto.randomUUID()}`;
  const ctx = makeCtx(namespace);
  let embedCalls = 0;
  const embed = async (texts: string[]) => {
    embedCalls++;
    if (texts.some((t) => t.includes("HANG_EMBED_MARKER"))) {
      await new Promise(() => {}); // never resolves; timeout must cut it
    }
    return okEmbed(texts);
  };
  const runs: BackfillRun[] = [
    {
      runId: "run-hang-embed",
      owner: "owner-a",
      load: async () =>
        checkpoint("run-hang-embed", "HANG_EMBED_MARKER text") as never,
    },
    {
      runId: "run-healthy",
      owner: "owner-a",
      load: async () =>
        checkpoint("run-healthy", "healthy hang ledger") as never,
    },
  ];
  const opts = {
    namespace,
    sources: ["chat" as const],
    ownerHash: "owner-a",
    embed,
    listRuns: async () => runs,
    readTimeoutMs: 300,
    watchdogMs: 5_000,
    progressIntervalMs: 0,
  };
  const job = await createBackfillJob(ctx, opts);
  const started = Date.now();
  const done = await runBackfillJob(ctx, job.job_id, opts);
  assert(Date.now() - started < 20_000, "job did not hang on embed");
  assert(done.status === "done", `job done, got ${done.status}`);
  assert(embedCalls >= 2, "embed retried for the healthy run");
  const chunks = await listChunksScoped(ctx, "rag-chat", namespace);
  const texts = chunks.map((c) => c.text).join("\n");
  assert(texts.includes("healthy hang ledger"), "healthy run indexed");
  assert(!texts.includes("HANG_EMBED_MARKER"), "hung batch not indexed");
});

Deno.test("rag backfill: hanging KV load is watchdog-skipped and recorded; job continues", async () => {
  const namespace = `rag-hang-kv-${crypto.randomUUID()}`;
  const ctx = makeCtx(namespace);
  const runs: BackfillRun[] = [
    {
      runId: "run-hang-load",
      owner: "owner-a",
      // KV get hangs far past the watchdog; read budget is generous
      // so only the watchdog can save the job.
      load: () => new Promise(() => {}) as never,
    },
    {
      runId: "run-healthy",
      owner: "owner-a",
      load: async () =>
        checkpoint("run-healthy", "healthy watchdog ledger") as never,
    },
  ];
  const opts = {
    namespace,
    sources: ["chat" as const],
    ownerHash: "owner-a",
    embed: okEmbed,
    listRuns: async () => runs,
    readTimeoutMs: 10_000,
    watchdogMs: 300,
    progressIntervalMs: 0,
  };
  const job = await createBackfillJob(ctx, opts);
  const started = Date.now();
  const done = await runBackfillJob(ctx, job.job_id, opts);
  assert(Date.now() - started < 20_000, "watchdog cut the hang");
  assert(done.status === "done", `job done, got ${done.status}`);
  const chat = done.per_source.chat;
  assert(chat, "chat stats present");
  const errs = [...done.errors, ...chat.errors].join("\n");
  assert(errs.includes("run-hang-load"), `skip names the run:\n${errs}`);
  assert(errs.includes("watchdog"), `skip reason recorded:\n${errs}`);
  assert(
    (done.progress?.watchdog_skips ?? 0) >= 1,
    "watchdog_skips visible in job progress",
  );
  const chunks = await listChunksScoped(ctx, "rag-chat", namespace);
  assert(
    chunks.some((c) => c.text.includes("healthy watchdog ledger")),
    "healthy run indexed after skip",
  );
});

Deno.test("rag backfill: three consecutive watchdog skips advance the source", async () => {
  const namespace = `rag-hang-advance-${crypto.randomUUID()}`;
  const ctx = makeCtx(namespace);
  const hang = (runId: string): BackfillRun => ({
    runId,
    owner: "owner-a",
    load: () => new Promise(() => {}) as never,
  });
  const runs = [hang("hang-1"), hang("hang-2"), hang("hang-3"), hang("hang-4")];
  const opts = {
    namespace,
    sources: ["chat" as const, "eval" as const],
    ownerHash: "owner-a",
    embed: okEmbed,
    listRuns: async () => runs,
    readTimeoutMs: 10_000,
    watchdogMs: 200,
    progressIntervalMs: 0,
  };
  const job = await createBackfillJob(ctx, opts);
  const started = Date.now();
  const done = await runBackfillJob(ctx, job.job_id, opts);
  assert(Date.now() - started < 20_000, "source advanced");
  assert(done.status === "done", `job done, got ${done.status}`);
  assert(
    done.per_source.chat?.scanned === 3,
    `stopped after 3 skips, scanned=${done.per_source.chat?.scanned}`,
  );
  assert(
    (done.per_source.chat?.note ?? "").includes("3 consecutive watchdog"),
    "advance reason recorded",
  );
  assert(done.per_source.eval, "next source still ran");
});

Deno.test("rag backfill: heartbeat advances progress while a unit hangs", async () => {
  const namespace = `rag-hang-heartbeat-${crypto.randomUUID()}`;
  const ctx = makeCtx(namespace);
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const runs: BackfillRun[] = [{
    runId: "run-gated",
    owner: "owner-a",
    load: async () => {
      await gate;
      return checkpoint("run-gated", "gated heartbeat ledger") as never;
    },
  }];
  const opts = {
    namespace,
    sources: ["chat" as const],
    ownerHash: "owner-a",
    embed: okEmbed,
    listRuns: async () => runs,
    readTimeoutMs: 10_000,
    watchdogMs: 10_000,
    heartbeatMs: 100,
    progressIntervalMs: 0,
  };
  const job = await createBackfillJob(ctx, opts);
  const running = runBackfillJob(ctx, job.job_id, opts);
  // Poll the persisted record while the load hangs: updated_at must
  // keep advancing on the independent heartbeat timer.
  const seen = new Set<number>();
  for (let i = 0; i < 40 && seen.size < 3; i++) {
    await sleep(100);
    const rec = await getBackfillJob(ctx, job.job_id);
    if (rec?.progress?.updated_at) seen.add(rec.progress.updated_at);
    assert(
      rec?.progress?.scanned === 1,
      "still on the hanging unit while heartbeat ticks",
    );
  }
  assert(
    seen.size >= 3,
    `heartbeat advanced updated_at during hang (saw ${seen.size} values)`,
  );
  release();
  const done = await running;
  assert(done.status === "done", `job done after release, got ${done.status}`);
});

Deno.test("rag backfill: oversize runs are skipped and recorded, never loaded whole", async () => {
  const namespace = `rag-hang-oversize-${crypto.randomUUID()}`;
  const ctx = makeCtx(namespace);
  let oversizeLoaded = false;
  const runs: BackfillRun[] = [
    {
      runId: "run-oversize-listed",
      owner: "owner-a",
      bytes: 64 * 1024 * 1024,
      load: async () => {
        oversizeLoaded = true;
        return checkpoint("run-oversize-listed", "huge") as never;
      },
    },
    {
      runId: "run-oversize-loaded",
      owner: "owner-a",
      load: async () =>
        checkpoint("run-oversize-loaded", "x".repeat(200_000)) as never,
    },
    {
      runId: "run-healthy",
      owner: "owner-a",
      load: async () =>
        checkpoint("run-healthy", "healthy oversize ledger") as never,
    },
  ];
  const opts = {
    namespace,
    sources: ["chat" as const],
    ownerHash: "owner-a",
    embed: okEmbed,
    listRuns: async () => runs,
    readTimeoutMs: 2_000,
    maxRunBytes: 64 * 1024,
    progressIntervalMs: 0,
  };
  const job = await createBackfillJob(ctx, opts);
  const done = await runBackfillJob(ctx, job.job_id, opts);
  assert(done.status === "done", `job done, got ${done.status}`);
  assert(!oversizeLoaded, "listed-oversize run never loaded");
  const errs = [...done.errors, ...(done.per_source.chat?.errors ?? [])]
    .join("\n");
  assert(errs.includes("run-oversize-listed"), `listed skip recorded:\n${errs}`);
  assert(errs.includes("run-oversize-loaded"), `loaded skip recorded:\n${errs}`);
  assert(errs.includes("per-run cap"), `cap named in skip:\n${errs}`);
  const chunks = await listChunksScoped(ctx, "rag-chat", namespace);
  assert(
    chunks.some((c) => c.text.includes("healthy oversize ledger")),
    "healthy run indexed",
  );
});
