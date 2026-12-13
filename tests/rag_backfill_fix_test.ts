// Acceptance tests for the Dec 13 live-host backfill failures: caps were
// dropped between create and run, chat/tool listing collected every run
// before processing (and could hang past the job deadline), workspace
// reads were unbounded, progress only appeared after a whole source, and
// the collections listing hid the per-kind backfill collections.
import {
  createBackfillJob,
  getBackfillJob,
  runBackfillJob,
  type BackfillRun,
} from "../toolbox/rag-backfill.ts";
import { ragTools } from "../toolbox/rag.ts";
import { store } from "../toolbox/store.ts";
import { putFile } from "../toolbox/files/store.ts";
import { encodeKey, kvListRange } from "../kv-store.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const ns = () => `rag-bf-fix-${crypto.randomUUID()}`;
const ctxFor = (namespace: string, timeoutMs = 30_000): ToolContext => ({
  signal: AbortSignal.timeout(timeoutMs),
  now: Date.now(),
  deadlineMs: timeoutMs,
  locals: {},
  caps: { namespace },
});

const stubEmbed = async (texts: string[]) => ({
  vectors: texts.map((t) => {
    const v = new Float32Array(384);
    v[0] = 0.5 + (t.length % 10) / 100;
    v[1] = 0.25;
    return v;
  }),
  model: "test-backfill-fix-384",
});

function fakeRun(runId: string, text: string): BackfillRun {
  return {
    runId,
    owner: "owner-a",
    load: async () => ({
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
    } as never),
  };
}

const skill = (tool: string) => ({
  tool,
  calls: 3,
  errors: 0,
  repairs: 0,
  alpha: 3,
  beta: 1,
  mu_log_ms: 1,
  var_log_ms: 0.1,
  updated_at: Date.now(),
  last_ok_at: Date.now(),
  last_error: null,
  error_codes: {},
});

Deno.test("rag backfill fix: caps persist on the job and bind a run that does not repeat them", async () => {
  const namespace = ns();
  const ctx = ctxFor(namespace);
  const records = ["a", "b", "c", "d", "e"].map(skill);
  const job = await createBackfillJob(ctx, {
    namespace,
    sources: ["skills"],
    maxChunks: 2,
    maxFiles: 7,
    maxRuns: 9,
    embed: stubEmbed,
    skillRecords: async () => records,
  });
  assert((job as any).options?.maxChunks === 2, "maxChunks persisted on the record");
  assert((job as any).options?.maxFiles === 7, "maxFiles persisted on the record");
  assert((job as any).options?.maxRuns === 9, "maxRuns persisted on the record");

  // The HTTP background runner historically passed only namespace/repoRoot.
  const done = await runBackfillJob(ctx, job.job_id, {
    namespace,
    embed: stubEmbed,
    skillRecords: async () => records,
  });
  assert(done.status === "done", `job done, got ${done.status}`);
  assert(done.chunks_added === 2, `persisted cap enforced, got ${done.chunks_added}`);
  assert(done.bounded_stop === true, "cap exhaustion reported as bounded_stop");
});

Deno.test("rag backfill fix: persisted maxFiles binds the workspace scan", async () => {
  const namespace = ns();
  const s = store({ namespace });
  for (const name of ["a", "b", "c"]) {
    await putFile(
      s,
      `docs/${name}.md`,
      new TextEncoder().encode(`# ${name}\n\nBackfill fix document ${name} with enough text.\n`),
    );
  }
  const ctx = ctxFor(namespace);
  const job = await createBackfillJob(ctx, {
    namespace,
    sources: ["docs"],
    maxFiles: 1,
    embed: stubEmbed,
  });
  const done = await runBackfillJob(ctx, job.job_id, {
    namespace,
    embed: stubEmbed,
  });
  assert(done.status === "done", `job done, got ${done.status}: ${done.errors}`);
  assert(done.files_scanned === 1, `one file scanned, got ${done.files_scanned}`);
  assert(done.per_source.docs?.scanned === 1, "source stats respect maxFiles");
});

Deno.test("rag backfill fix: hanging run page ends bounded, with intra-source progress persisted", async () => {
  const namespace = ns();
  const ctx = ctxFor(namespace, 2_000);
  async function* runs(): AsyncIterable<BackfillRun> {
    yield fakeRun("run-fix-1", "First page indexes before the listing hangs");
    await new Promise<never>(() => {});
  }
  const opts = {
    namespace,
    sources: ["chat"] as const,
    ownerHash: "owner-a",
    embed: stubEmbed,
    listRuns: () => runs(),
    pageSize: 1,
    readTimeoutMs: 40,
    progressIntervalMs: 0,
  } as any;
  const job = await createBackfillJob(ctx, opts);
  const running = runBackfillJob(ctx, job.job_id, opts);

  await new Promise((r) => setTimeout(r, 20));
  const mid = await getBackfillJob(ctx, job.job_id) as any;
  assert(mid?.current_source === "chat", `current source persisted mid-run, got ${JSON.stringify(mid)}`);
  assert(mid?.progress?.source === "chat", "intra-source progress persisted");
  assert(mid?.progress?.scanned >= 1, "progress counts the first run before the hang");

  const done = await Promise.race([
    running,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("backfill hung past its read deadline")), 1_500)
    ),
  ]);
  assert(done.status === "failed", `deadline ends the job failed, got ${done.status}`);
  assert(done.bounded_stop === true, "deadline stop is bounded");
  assert(done.checkpoint.next_source === 0, "cursor stays on the unfinished source for resume");
  assert(done.chunks_added >= 1, "first page was indexed incrementally");
  assert((done.per_source.chat?.scanned ?? 0) >= 1, "partial source stats are retained");
  assert(done.errors.some((e) => /deadline|timed out/i.test(e)), `deadline error recorded: ${done.errors}`);
});

Deno.test("rag backfill fix: hanging workspace listing is deadline-bounded", async () => {
  const namespace = ns();
  const ctx = ctxFor(namespace, 2_000);
  const opts = {
    namespace,
    sources: ["docs"] as const,
    embed: stubEmbed,
    readTimeoutMs: 40,
    progressIntervalMs: 0,
    workspaceManifests: () => new Promise<never>(() => {}),
  } as any;
  const job = await createBackfillJob(ctx, opts);
  const done = await Promise.race([
    runBackfillJob(ctx, job.job_id, opts),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("workspace listing hung past its read deadline")), 1_500)
    ),
  ]);
  assert(done.status === "failed", `job failed bounded, got ${done.status}`);
  assert(done.bounded_stop === true, "bounded_stop set");
  assert(done.errors.some((e) => /deadline|timed out/i.test(e)), `deadline error recorded: ${done.errors}`);
});

Deno.test("rag backfill fix: collections listing includes backfilled kind collections", async () => {
  const namespace = ns();
  const s = store({ namespace });
  await putFile(
    s,
    "docs/guide.md",
    new TextEncoder().encode("# Guide\n\nThe kind collection listing must show this backfilled guide.\n"),
  );
  const ctx = ctxFor(namespace);
  const job = await createBackfillJob(ctx, {
    namespace,
    sources: ["docs"],
    embed: stubEmbed,
  });
  const done = await runBackfillJob(ctx, job.job_id, {
    namespace,
    embed: stubEmbed,
  });
  assert(done.status === "done" && done.chunks_added >= 1, "docs backfilled");

  const tool = ragTools.find((t) => t.name === "rag_collections");
  assert(tool, "rag_collections tool exists");
  const listed = await tool.run({}, ctx) as any;
  const docs = listed.collections?.find((c: any) => c.name === "rag-docs");
  assert(docs, `rag-docs listed, got ${JSON.stringify(listed)}`);
  assert(docs.chunks >= 1, `rag-docs chunk count is real, got ${docs.chunks}`);
  assert(listed.total_chunks >= docs.chunks, "total includes kind collections");

  const one = await tool.run({ collection: "rag-docs" }, ctx) as any;
  assert(one.chunks >= 1, `single kind collection count is real, got ${JSON.stringify(one)}`);
  assert(one.documents?.length >= 1, "single kind collection documents listed");
});

Deno.test("rag backfill fix: KV range start can jump a checkpoint chunk subtree", () => {
  const range = kvListRange({
    prefix: ["kono_run_v1"],
    start: ["kono_run_v1", "run-a", "\uffff"],
  });
  const chunk = encodeKey(["kono_run_v1", "run-a", "chunks", "gen", 0]);
  const nextManifest = encodeKey(["kono_run_v1", "run-b"]);
  const outside = encodeKey(["other", "run-a"]);
  assert(chunk < range.lo, "chunk subtree is before the resume start");
  assert(nextManifest >= range.lo && nextManifest < range.hi, "next manifest is inside the range");
  assert(outside >= range.hi, "other prefixes stay outside");
});
