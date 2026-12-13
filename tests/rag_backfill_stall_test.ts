// Backfill stall regression (Dec 13 live job 598600c8): the job reached
// listed=100, scanned=1, chunks_added=0 and froze indefinitely. The
// emit/flush path raced only the job signal (no per-operation timeout),
// and a per-run load timeout killed the whole job instead of skipping
// the run. One poison run must never stall the job: it is named in the
// job errors, healthy runs still land, the job completes.
import {
  createBackfillJob,
  runBackfillJob,
  type BackfillRun,
} from "../toolbox/rag-backfill.ts";
import { listChunksScoped } from "../toolbox/rag.ts";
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

Deno.test("rag backfill: poison runs are skipped and named; healthy runs land; job completes", async () => {
  const namespace = `rag-stall-${crypto.randomUUID()}`;
  const ctx: ToolContext = {
    signal: AbortSignal.timeout(60_000),
    now: Date.now(),
    deadlineMs: 60_000,
    locals: {},
    caps: { namespace },
  };
  const runs: BackfillRun[] = [
    {
      runId: "run-poison-load",
      owner: "owner-a",
      // Checkpoint load hangs far past the per-run budget.
      load: async () => {
        await sleep(10_000);
        return checkpoint("run-poison-load", "never lands") as never;
      },
    },
    {
      runId: "run-poison-embed",
      owner: "owner-a",
      load: async () =>
        checkpoint("run-poison-embed", "POISON_EMBED_MARKER text") as never,
    },
    {
      runId: "run-healthy-1",
      owner: "owner-a",
      load: async () =>
        checkpoint("run-healthy-1", "healthy quokka ledger one") as never,
    },
    {
      runId: "run-healthy-2",
      owner: "owner-a",
      load: async () =>
        checkpoint("run-healthy-2", "healthy quokka ledger two") as never,
    },
  ];
  const embed = async (texts: string[]) => {
    if (texts.some((t) => t.includes("POISON_EMBED_MARKER"))) {
      await sleep(10_000); // embedder hangs on this batch
    }
    return {
      vectors: texts.map(() => {
        const v = new Float32Array(384);
        v[0] = 0.5;
        return v;
      }),
      model: "test-stall-384",
    };
  };
  const opts = {
    namespace,
    sources: ["chat" as const],
    ownerHash: "owner-a",
    embed,
    listRuns: async () => runs,
    readTimeoutMs: 300,
    progressIntervalMs: 0,
  };
  const job = await createBackfillJob(ctx, opts);
  const started = Date.now();
  const done = await runBackfillJob(ctx, job.job_id, opts);
  const elapsed = Date.now() - started;
  assert(elapsed < 8_000, `job finished promptly (${elapsed}ms), no stall`);
  assert(done.status === "done", `job done, got ${done.status}: ${done.errors.join("; ")}`);
  const chat = done.per_source.chat;
  assert(chat, "chat stats present");
  assert(chat.scanned === 4, `all 4 runs scanned, got ${chat.scanned}`);
  const errs = [...done.errors, ...chat.errors].join("\n");
  assert(errs.includes("run-poison-load"), `poison load named in errors:\n${errs}`);
  assert(errs.includes("run-poison-embed"), `poison embed named in errors:\n${errs}`);
  const chunks = await listChunksScoped(ctx, "rag-chat", namespace);
  const texts = chunks.map((c) => c.text).join("\n");
  assert(texts.includes("healthy quokka ledger one"), "healthy run 1 indexed");
  assert(texts.includes("healthy quokka ledger two"), "healthy run 2 indexed");
  assert(!texts.includes("POISON_EMBED_MARKER"), "poison embed chunk not indexed");
});
