// Acceptance tests for batched checkpoint-manifest listing (Packet B).
//
// Live symptom (Dec 13): the chat source listed ~1,297 run subtrees one
// kv.list(limit 1) query at a time and saved no progress while listing,
// so the job sat at scanned 0 for minutes. These tests seed the real
// global KV with hundreds of runs (chunk subtrees, foreign owners,
// malformed manifests, orphan chunk subtrees) and prove listing now
// pages in batches of 100, progress is visible mid-listing, counts are
// exact, caps bind, and a slow page times out into the job errors
// instead of grinding silently.
//
// Run: KONO_KV_PATH=:memory: deno test --unstable-kv -A \
//   tests/rag_backfill_listing_test.ts
import {
  createBackfillJob,
  getBackfillJob,
  runBackfillJob,
} from "../toolbox/rag-backfill.ts";
import { kv } from "../state.ts";
import { kvListPageSql } from "../kv-store.ts";
import { RUN_CHECKPOINT_KEY } from "../routes/chat/checkpoint-store.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const ns = () => `rag-bf-list-${crypto.randomUUID()}`;
const ctxFor = (namespace: string, timeoutMs = 60_000): ToolContext => ({
  signal: AbortSignal.timeout(timeoutMs),
  now: Date.now(),
  deadlineMs: timeoutMs,
  locals: {},
  caps: { namespace },
});

// deno-lint-ignore require-await
const stubEmbed = async (texts: string[]) => ({
  vectors: texts.map((t) => {
    const v = new Float32Array(384);
    v[0] = 0.5 + (t.length % 10) / 100;
    v[1] = 0.25;
    return v;
  }),
  model: "test-backfill-listing-384",
});

const seededKeys: unknown[][] = [];

async function seedValidRun(
  runId: string,
  owner: string,
  text: string,
): Promise<void> {
  const now = Date.now();
  const checkpoint = {
    version: 1,
    runId,
    owner,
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
    createdAt: now,
    updatedAt: now,
  };
  const manifest = {
    chunkedRun: true,
    version: 1,
    runId,
    owner,
    claim: null,
    status: "completed",
    createdAt: now,
    updatedAt: now,
    generation: "g1",
    chunks: 1,
    seq: 1,
    lastEventSeq: 0,
    toolRound: 0,
    messageCount: 1,
    streamedTextBytes: 0,
    pendingToolCalls: [],
    triedCount: 0,
    seenCallCount: 0,
    stallRounds: 0,
    gateRounds: 0,
    lengthTurns: 0,
    persistent: true,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(checkpoint));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const rows: Array<[unknown[], unknown]> = [
    [[RUN_CHECKPOINT_KEY, runId], manifest],
    [[RUN_CHECKPOINT_KEY, runId, "chunks", "g1", 0], btoa(binary)],
    // Stale-generation chunk rows: the subtree a listing page must jump
    // over without treating them as runs.
    [[RUN_CHECKPOINT_KEY, runId, "chunks", "g0", 0], "x".repeat(1000)],
    [[RUN_CHECKPOINT_KEY, runId, "chunks", "g0", 1], "y".repeat(1000)],
  ];
  for (const [key, value] of rows) {
    seededKeys.push(key);
    await kv.set(key as Deno.KvKey, value);
  }
}

async function cleanupSeeded(): Promise<void> {
  const keys = seededKeys.splice(0);
  for (let i = 0; i < keys.length; i += 100) {
    await Promise.all(keys.slice(i, i + 100).map((k) => kv.delete(k as Deno.KvKey)));
  }
}

/** Wrap kv.list to count checkpoint-listing page queries. Returns the
 *  recorded limits and a restore function. `gatePage` (1-based) holds
 *  that page's entries until released, so a test can read the job
 *  record mid-listing. */
function instrumentList(gatePage = 0, delayMs = 0) {
  const orig = kv.list.bind(kv);
  const limits: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => release = r);
  let gateHit!: () => void;
  const gateHitP = new Promise<void>((r) => gateHit = r);
  // deno-lint-ignore no-explicit-any
  (kv as any).list = (selector: any, options: any) => {
    if (selector?.prefix?.[0] !== RUN_CHECKPOINT_KEY) {
      return orig(selector, options);
    }
    limits.push(options?.limit);
    const call = limits.length;
    const inner = orig(selector, options);
    return (async function* () {
      if (call === gatePage) {
        gateHit();
        await gate;
      }
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      yield* inner;
    })();
  };
  return {
    limits,
    gateHitP,
    release: () => release(),
    // deno-lint-ignore no-explicit-any
    restore: () => ((kv as any).list = orig),
  };
}

Deno.test("rag backfill listing: hundreds of runs page in batches with visible progress and exact counts", async () => {
  const TOTAL = 360; // 320 owner-a + 40 foreign owner-b (every 9th)
  const seeds: Array<Promise<void>> = [];
  for (let i = 0; i < TOTAL; i++) {
    const foreign = i % 9 === 8;
    seeds.push(seedValidRun(
      `bf-list-${String(i).padStart(4, "0")}`,
      foreign ? "owner-b" : "owner-a",
      `Listing seed message ${i} with unique text for chunk ${i}`,
    ));
  }
  await Promise.all(seeds);
  // Malformed manifests (right key depth, wrong value) and orphan
  // chunk subtrees (no manifest at all), early and late in key order.
  for (let i = 0; i < 10; i++) {
    const key = [RUN_CHECKPOINT_KEY, `bf-list-m${i}`];
    seededKeys.push(key);
    await kv.set(key, { nope: true });
  }
  for (const id of ["bf-list-!o0", "bf-list-!o1", "bf-list-z0", "bf-list-z1"]) {
    for (let c = 0; c < 3; c++) {
      const key = [RUN_CHECKPOINT_KEY, id, "chunks", "g1", c];
      seededKeys.push(key);
      await kv.set(key, "orphan chunk payload");
    }
  }

  const namespace = ns();
  const ctx = ctxFor(namespace);
  const probe = instrumentList(2);
  try {
    const opts = {
      namespace,
      sources: ["chat" as const],
      ownerHash: "owner-a",
      maxChunks: 10_000,
      maxRuns: 1_000,
      embed: stubEmbed,
      readTimeoutMs: 10_000,
      // progressIntervalMs left at the 1s default: the first listing
      // page and first scanned run must still save promptly.
    };
    const job = await createBackfillJob(ctx, opts);
    const running = runBackfillJob(ctx, job.job_id, opts);

    // Hold page 2: the job record must already show listing progress.
    await Promise.race([
      probe.gateHitP,
      running.then(() => {
        throw new Error("job finished before page 2 was requested");
      }),
    ]);
    const mid = await getBackfillJob(ctx, job.job_id);
    assert(mid?.current_source === "chat", `mid-listing source, got ${JSON.stringify(mid)}`);
    assert(
      (mid?.progress?.listed ?? 0) >= 10,
      `listed progress saved during listing, got ${JSON.stringify(mid?.progress)}`,
    );
    assert(
      (mid?.progress?.scanned ?? 0) >= 1,
      `scanned progress saved before first load/embed finished, got ${JSON.stringify(mid?.progress)}`,
    );
    probe.release();

    const done = await running;
    assert(done.status === "done", `job done, got ${done.status}: ${done.errors}`);
    const chat = done.per_source.chat;
    assert(chat?.scanned === TOTAL, `scanned counts valid manifests incl. foreign, got ${chat?.scanned}`);
    assert(chat?.listed === TOTAL, `listed counts every valid manifest, got ${chat?.listed}`);
    assert(chat?.indexed === 320, `only owner-a runs indexed, got ${chat?.indexed}`);
    assert(chat?.dupes === 0, `no dupes, got ${chat?.dupes}`);
    assert(chat?.errors.length === 0, `malformed/orphan entries are skipped, not errors: ${chat?.errors}`);
    assert(done.chunks_added === 320, `chunks added, got ${done.chunks_added}`);

    // Batching proof: ~1,480 seeded rows listed in a handful of
    // limit-100 page queries, never one query per run subtree.
    assert(
      probe.limits.every((l) => l === 100),
      `every listing query is a 100-row page, got ${probe.limits}`,
    );
    assert(
      probe.limits.length <= 20,
      `listing took ${probe.limits.length} page queries for ${TOTAL} runs (old code: ${TOTAL})`,
    );
    console.log(
      `listing proof: ${TOTAL} runs, ${probe.limits.length} page queries, limits=${probe.limits.join(",")}`,
    );
  } finally {
    probe.release();
    probe.restore();
    await cleanupSeeded();
  }
});

Deno.test("rag backfill listing: maxRuns cap stops after one batched page", async () => {
  const seeds: Array<Promise<void>> = [];
  for (let i = 0; i < 30; i++) {
    seeds.push(seedValidRun(
      `bf-cap-${String(i).padStart(3, "0")}`,
      "owner-a",
      `Cap seed message ${i} unique`,
    ));
  }
  await Promise.all(seeds);
  const namespace = ns();
  const ctx = ctxFor(namespace);
  const probe = instrumentList();
  try {
    const opts = {
      namespace,
      sources: ["chat" as const],
      ownerHash: "owner-a",
      maxChunks: 100,
      maxRuns: 5,
      embed: stubEmbed,
    };
    const job = await createBackfillJob(ctx, opts);
    const done = await runBackfillJob(ctx, job.job_id, opts);
    assert(done.status === "done", `job done, got ${done.status}: ${done.errors}`);
    assert(done.per_source.chat?.scanned === 5, `scanned capped, got ${done.per_source.chat?.scanned}`);
    assert(done.per_source.chat?.listed === 5, `listed capped, got ${done.per_source.chat?.listed}`);
    assert(done.per_source.chat?.indexed === 5, `indexed capped, got ${done.per_source.chat?.indexed}`);
    assert(probe.limits.length === 1, `one page query served the cap, got ${probe.limits.length}`);
  } finally {
    probe.restore();
    await cleanupSeeded();
  }
});

Deno.test("rag backfill listing: a slow page times out into the job errors, bounded", async () => {
  await seedValidRun("bf-slow-000", "owner-a", "Slow page seed message");
  const namespace = ns();
  const ctx = ctxFor(namespace, 10_000);
  const probe = instrumentList(0, 400);
  try {
    const opts = {
      namespace,
      sources: ["chat" as const],
      ownerHash: "owner-a",
      embed: stubEmbed,
      readTimeoutMs: 40,
      progressIntervalMs: 0,
    };
    const job = await createBackfillJob(ctx, opts);
    const done = await runBackfillJob(ctx, job.job_id, opts);
    assert(done.status === "failed", `slow page ends the job failed, got ${done.status}`);
    assert(done.bounded_stop === true, "bounded_stop set");
    assert(done.checkpoint.next_source === 0, "cursor stays on chat for resume");
    assert(
      done.errors.some((e) => /timed out after 40ms during list checkpoint runs page 1/.test(e)),
      `per-page timeout surfaced with its page label: ${done.errors}`,
    );
    assert(done.per_source.chat?.scanned === 0, "nothing scanned past the slow page");
    assert(done.per_source.chat?.listed === 0, "nothing listed past the slow page");
    // Let the abandoned page fetch settle before restoring kv.list.
    await new Promise((r) => setTimeout(r, 500));
  } finally {
    probe.restore();
    await cleanupSeeded();
  }
});

Deno.test("rag backfill listing: Turso page SQL filters key depth server-side", () => {
  const filtered = kvListPageSql("ASC", 2);
  assert(
    filtered.includes("json_array_length(kj) = ?"),
    `manifest-depth filter in SQL: ${filtered}`,
  );
  assert(filtered.includes("ORDER BY k ASC LIMIT ?"), `paged range scan: ${filtered}`);
  assert(
    !kvListPageSql("ASC").includes("json_array_length"),
    "unfiltered lists keep the plain range scan",
  );
});
