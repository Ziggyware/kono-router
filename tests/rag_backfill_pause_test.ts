// Backfill pause / cancel / chat-priority (Dec 13 user order: "Pause
// the backfill so chat gets the host"). Before this packet a running
// job could not be stopped live and the boot sweep resurrected it on
// every restart, competing with chat on a 512 MB host. These tests
// seed each behaviour: pause mid-job stops with the checkpoint intact,
// boot sweep skips paused/cancelled, resume continues, cancel is
// terminal, and embedding windows yield while chat is active.
import {
  createBackfillJob,
  getBackfillJob,
  runBackfillJob,
  type BackfillRun,
} from "../toolbox/rag-backfill.ts";
import {
  controlBackfillJob,
  waitForChatIdle,
} from "../toolbox/rag-backfill-control.ts";
import { sweepOrphanedBackfillJobs } from "../toolbox/rag-backfill-boot.ts";
import {
  BACKFILL_JOB_INDEX_PREFIX,
  type BackfillJobRecord,
} from "../toolbox/rag-backfill-types.ts";
import { store } from "../toolbox/store.ts";
import { loadJsdom } from "./jsdom_harness.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ns = () => `bf_pause_${crypto.randomUUID().replace(/-/g, "_")}`;

function makeCtx(namespace: string, kv?: Deno.Kv): ToolContext {
  return {
    signal: AbortSignal.timeout(60_000),
    now: Date.now(),
    deadlineMs: 60_000,
    locals: {},
    caps: { namespace, ...(kv ? { kv } : {}) },
  };
}

const okEmbed = async (texts: string[]) => ({
  vectors: texts.map(() => {
    const v = new Float32Array(384);
    v[0] = 0.5;
    return v;
  }),
  model: "test-pause-384",
});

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

/** Slow chat runs: each load takes loadMs, so a pause can land mid-job. */
function slowRuns(count: number, loadMs: number): BackfillRun[] {
  return Array.from({ length: count }, (_, i) => ({
    runId: `pause-run-${i}`,
    owner: "owner-a",
    load: async () => {
      await sleep(loadMs);
      return checkpoint(`pause-run-${i}`, `pause seed message ${i} about quokka ledgers and host priority`) as never;
    },
  }));
}

async function waitFor(
  label: string,
  probe: () => Promise<boolean>,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

Deno.test("backfill pause: stops mid-job, checkpoint intact, resume continues to done", async () => {
  const namespace = ns();
  const ctx = makeCtx(namespace);
  const job = await createBackfillJob(ctx, { namespace, sources: ["chat"] });
  const opts = {
    namespace,
    embed: okEmbed,
    listRuns: async () => slowRuns(60, 25),
    progressIntervalMs: 0,
    yieldToChat: false,
  };
  const running = runBackfillJob(ctx, job.job_id, opts);
  await waitFor("job to scan a few runs", async () => {
    const rec = await getBackfillJob(ctx, job.job_id);
    return (rec?.progress?.scanned ?? 0) >= 3;
  });
  const paused = await controlBackfillJob(ctx, job.job_id, "pause");
  assert(paused.ok && paused.record.status === "paused", "pause persists paused immediately");
  const stopped = await running;
  assert(stopped.status === "paused", `runner stops paused, got ${stopped.status}`);
  assert(stopped.checkpoint.next_source === 0, "cursor stays on the unfinished chat source");
  assert(stopped.paused_at !== undefined, "paused_at stamped");
  assert(stopped.finished_at === undefined, "paused is not finished");
  const partial = stopped.per_source.chat;
  assert(partial && partial.scanned >= 3 && partial.scanned < 60,
    `partial stats noted, got ${JSON.stringify(partial)}`);
  const persisted = await getBackfillJob(ctx, job.job_id);
  assert(persisted?.status === "paused", "persisted record is paused, not resurrected running");
  assert(persisted?.checkpoint.next_source === 0, "persisted checkpoint intact");

  // Resume: same job, cursor source re-runs (dupes are free), finishes.
  const resumed = await runBackfillJob(ctx, job.job_id, {
    ...opts,
    listRuns: async () => slowRuns(60, 1),
  });
  assert(resumed.status === "done", `resume finishes done, got ${resumed.status}: ${resumed.errors.join("; ")}`);
  assert(resumed.checkpoint.next_source === 1, "cursor advances past chat after resume");
  assert((resumed.per_source.chat?.scanned ?? 0) === 60, "resume scanned every run");
  assert(resumed.chunks_added >= 60, `chunks landed across pause+resume: ${resumed.chunks_added}`);
});

Deno.test("backfill cancel: terminal — never runs again, pause refused", async () => {
  const namespace = ns();
  const ctx = makeCtx(namespace);
  const job = await createBackfillJob(ctx, { namespace, sources: ["chat"] });
  const opts = {
    namespace,
    embed: okEmbed,
    listRuns: async () => slowRuns(60, 25),
    progressIntervalMs: 0,
    yieldToChat: false,
  };
  const running = runBackfillJob(ctx, job.job_id, opts);
  await waitFor("job to scan", async () =>
    ((await getBackfillJob(ctx, job.job_id))?.progress?.scanned ?? 0) >= 2);
  const cancelled = await controlBackfillJob(ctx, job.job_id, "cancel");
  assert(cancelled.ok && cancelled.record.status === "cancelled", "cancel persists cancelled");
  const stopped = await running;
  assert(stopped.status === "cancelled", `runner stops cancelled, got ${stopped.status}`);
  assert(stopped.cancelled_at !== undefined && stopped.finished_at !== undefined,
    "cancel stamps recorded");
  assert(stopped.checkpoint.next_source === 0, "checkpoint kept for inspection");

  // Terminal: direct run and pause both refuse; cancel is idempotent.
  const rerun = await runBackfillJob(ctx, job.job_id, opts);
  assert(rerun.status === "cancelled", "cancelled job never runs again");
  const pause = await controlBackfillJob(ctx, job.job_id, "pause");
  assert(!pause.ok && pause.status === 409, "pause of cancelled is 409");
  const again = await controlBackfillJob(ctx, job.job_id, "cancel");
  assert(again.ok && again.record.status === "cancelled", "cancel idempotent");
  const unknown = await controlBackfillJob(ctx, "no-such-job", "pause");
  assert(!unknown.ok && unknown.status === 404, "unknown job pause is 404");
});

function seedRecord(patch: Partial<BackfillJobRecord>): BackfillJobRecord {
  const now = Date.now();
  return {
    job_id: crypto.randomUUID(),
    status: "running",
    namespace: "shared",
    sources: ["chat"],
    created_at: now - 3_600_000,
    started_at: now - 3_600_000,
    embed_model: "pending",
    files_scanned: 0,
    files_indexed: 0,
    chunks_added: 7,
    dupes_skipped: 0,
    errors: [],
    per_source: {},
    checkpoint: { next_source: 0 },
    progress: { source: "chat", scanned: 2, indexed: 2, chunks: 7, dupes: 0, updated_at: now - 3_600_000 },
    ...patch,
  };
}

Deno.test("boot sweep: paused/cancelled are held, never resumed; stale running still resumes", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const paused = seedRecord({ status: "paused", paused_at: Date.now() - 60_000 });
    const cancelled = seedRecord({ status: "cancelled", cancelled_at: Date.now() - 60_000 });
    const stale = seedRecord({});
    for (const r of [paused, cancelled, stale]) {
      await store({ kv, namespace: r.namespace }).put(["rag", "jobs", r.job_id], r);
      await kv.set([BACKFILL_JOB_INDEX_PREFIX, r.job_id], { namespace: r.namespace });
    }
    const resumed: string[] = [];
    const result = await sweepOrphanedBackfillJobs({
      kv,
      log: () => {},
      resume: (r) => {
        resumed.push(r.job_id);
        return Promise.resolve();
      },
    });
    assert(JSON.stringify(result.resumed) === JSON.stringify([stale.job_id]),
      `only stale running resumes, got ${JSON.stringify(result.resumed)}`);
    assert(result.held.includes(paused.job_id) && result.held.includes(cancelled.job_id),
      `paused+cancelled held, got ${JSON.stringify(result.held)}`);
    // Paused stays indexed (dashboard list + manual resume find it);
    // cancelled is terminal and pruned.
    assert((await kv.get([BACKFILL_JOB_INDEX_PREFIX, paused.job_id])).value !== null,
      "paused stays indexed");
    assert((await kv.get([BACKFILL_JOB_INDEX_PREFIX, cancelled.job_id])).value === null,
      "cancelled pruned");
    const rec = await store({ kv, namespace: "shared" })
      .get<BackfillJobRecord>(["rag", "jobs", paused.job_id]);
    assert(rec?.status === "paused" && rec.checkpoint.next_source === 0,
      "paused record untouched by sweep");
  } finally {
    kv.close();
  }
});

Deno.test("backfill pause: finds the job across session namespaces via the index", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const job = seedRecord({ namespace: "owner_session_ns" });
    await store({ kv, namespace: job.namespace }).put(["rag", "jobs", job.job_id], job);
    await kv.set([BACKFILL_JOB_INDEX_PREFIX, job.job_id], { namespace: job.namespace });
    // Caller is a different session namespace (operator dashboard).
    const ctx = makeCtx("operator_ns", kv);
    const paused = await controlBackfillJob(ctx, job.job_id, "pause");
    assert(paused.ok && paused.record.status === "paused",
      "cross-namespace pause lands instead of 404");
    const persisted = await store({ kv, namespace: job.namespace })
      .get<BackfillJobRecord>(["rag", "jobs", job.job_id]);
    assert(persisted?.status === "paused", "persisted in the job's own namespace");
  } finally {
    kv.close();
  }
});

Deno.test("yield-to-chat: embedding windows wait out active chat + idle tail, then proceed", async () => {
  // Unit: the gate itself, with a fake active-run flag.
  let active = true;
  let endedAt = 0;
  let ticks = 0;
  const gate = waitForChatIdle({
    jobId: "yield-unit",
    signal: new AbortController().signal,
    idleMs: 120,
    pollMs: 10,
    isChatActive: () => active,
    lastChatEndedAt: () => endedAt,
    onYieldTick: () => ticks++,
  });
  await sleep(60);
  assert(ticks > 0, "gate polls while chat is active");
  active = false;
  endedAt = Date.now();
  const t0 = Date.now();
  assert(await gate === true, "gate reports it waited");
  assert(Date.now() - t0 >= 100, "idle tail honoured after chat ends");

  // Integration: a job whose chat flag is active embeds nothing until
  // the flag clears, then completes normally (no watchdog skip).
  const namespace = ns();
  const ctx = makeCtx(namespace);
  const job = await createBackfillJob(ctx, { namespace, sources: ["chat"] });
  let chatActive = true;
  let embedded = 0;
  const countingEmbed = async (texts: string[]) => {
    embedded += texts.length;
    return okEmbed(texts);
  };
  const running = runBackfillJob(ctx, job.job_id, {
    namespace,
    embed: countingEmbed,
    listRuns: async () => slowRuns(4, 1),
    progressIntervalMs: 0,
    chatActive: () => chatActive,
    lastChatEndedAt: () => 0,
    chatIdleMs: 30,
    yieldPollMs: 10,
    watchdogMs: 200,
  });
  await sleep(350);
  assert(embedded === 0, `no embedding while chat active, got ${embedded}`);
  const during = await getBackfillJob(ctx, job.job_id);
  assert(during?.status === "running", "job stays running while yielded");
  chatActive = false;
  const done = await running;
  assert(done.status === "done", `job completes after chat idle, got ${done.status}: ${done.errors.join("; ")}`);
  assert(embedded > 0 && done.chunks_added > 0, "embedding proceeded after yield");
  assert(!done.errors.some((e) => e.includes("watchdog")),
    `yield never watchdog-skipped: ${done.errors.join("; ")}`);
});

Deno.test("yield-to-chat: pause during a yield stops the job instead of trapping it", async () => {
  const namespace = ns();
  const ctx = makeCtx(namespace);
  const job = await createBackfillJob(ctx, { namespace, sources: ["chat"] });
  const running = runBackfillJob(ctx, job.job_id, {
    namespace,
    embed: okEmbed,
    listRuns: async () => slowRuns(4, 1),
    progressIntervalMs: 0,
    chatActive: () => true,
    lastChatEndedAt: () => 0,
    chatIdleMs: 30,
    yieldPollMs: 10,
  });
  await sleep(120);
  const paused = await controlBackfillJob(ctx, job.job_id, "pause");
  assert(paused.ok, "pause accepted during yield");
  const stopped = await running;
  assert(stopped.status === "paused", `pause escapes the yield, got ${stopped.status}`);
});

// --- HTTP surface -------------------------------------------------------------

import { app } from "../main.ts";

const adminHeaders = (): Record<string, string> => {
  let secret = Deno.env.get("ADMIN_SECRET");
  if (!secret?.trim()) {
    secret = "bf-pause-test-secret";
    Deno.env.set("ADMIN_SECRET", secret);
  }
  return { "x-admin-secret": secret };
};
async function http(method: string, path: string, namespace: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://router.test${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-kono-session": namespace,
      ...adminHeaders(),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
  return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
}

Deno.test("backfill HTTP: list finds the job; pause/cancel/resume semantics over the wire", async () => {
  const namespace = ns();
  const started = await http("POST", "/v1/rag/backfill", namespace, { sources: ["eval"] });
  assert(started.status === 202, `start 202, got ${started.status}: ${JSON.stringify(started.json)}`);
  const jobId = started.json.job_id as string;
  await waitFor("eval job done", async () =>
    (await http("GET", `/v1/rag/jobs/${jobId}`, namespace)).json.status === "done");

  const list = await http("GET", "/v1/rag/jobs?limit=5", namespace);
  assert(list.status === 200 && Array.isArray(list.json.jobs), "job list returns jobs");
  assert(list.json.jobs.some((j: any) => j.job_id === jobId),
    "list finds a job this session can control");

  const pauseDone = await http("POST", `/v1/rag/jobs/${jobId}/pause`, namespace, {});
  assert(pauseDone.status === 409, `pause of done is 409, got ${pauseDone.status}`);
  const cancelDone = await http("POST", `/v1/rag/jobs/${jobId}/cancel`, namespace, {});
  assert(cancelDone.status === 409, `cancel of done is 409, got ${cancelDone.status}`);
  const unknown = await http("POST", "/v1/rag/jobs/nope/pause", namespace, {});
  assert(unknown.status === 404, `pause of unknown is 404, got ${unknown.status}`);

  // Seed a cancelled record in this namespace: resume must refuse.
  const { kv } = await import("../state.ts");
  const cancelled = seedRecord({
    status: "cancelled",
    namespace,
    cancelled_at: Date.now(),
  });
  await store({ kv, namespace }).put(["rag", "jobs", cancelled.job_id], cancelled);
  const resume = await http("POST", "/v1/rag/backfill", namespace, {
    resume_job_id: cancelled.job_id,
  });
  assert(resume.status === 409, `resume of cancelled is 409, got ${resume.status}: ${JSON.stringify(resume.json)}`);
});

// --- UI (jsdom): job row controls --------------------------------------------

Deno.test("[ui] rag panel: job row shows pause/resume/cancel wired to the endpoints", async () => {
  const jsdom = loadJsdom();
  if (!jsdom) return; // harness convention: ignored shows in counts via other suites
  const { JSDOM } = jsdom;
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  const dom = new JSDOM(html, { url: "http://router.test/", runScripts: "outside-only" });
  const w = dom.window as any;
  const calls: Array<{ path: string; method: string; body: any }> = [];
  let job: any = {
    job_id: "job-ui-1",
    status: "running",
    chunks_added: 11,
    dupes_skipped: 0,
    embed_model: "test",
    per_source: {},
    progress: { source: "chat", scanned: 2, listed: 100, yielding_to_chat: true, memory_mb: 300 },
  };
  w.req = async (path: string, opts: any = {}) => {
    calls.push({ path, method: opts.method || "GET", body: opts.body });
    if (path.startsWith("/v1/rag/jobs?")) return { jobs: [job] };
    if (path === "/v1/rag/collections") return { collections: [], count: 0, total_chunks: 0 };
    if (path.endsWith("/pause")) { job = { ...job, status: "paused" }; return job; }
    if (path.endsWith("/cancel")) { job = { ...job, status: "cancelled" }; return job; }
    if (path === "/v1/rag/backfill" && opts.body?.resume_job_id) {
      job = { ...job, status: "running" };
      return { job_id: job.job_id, status: "running" };
    }
    if (path === `/v1/rag/jobs/${job.job_id}`) return job;
    throw new Error(`unexpected req ${path}`);
  };
  w.toast = () => {};
  const src = await Deno.readTextFile(new URL("../ui/rag-panel.js", import.meta.url));
  w.eval(src);
  const doc = w.document;
  const details = doc.querySelector("#rag-panel-details");
  details.open = true;
  details.dispatchEvent(new w.Event("toggle"));
  await sleep(30);
  const pauseBtn = doc.getElementById("rag-backfill-pause");
  const resumeBtn = doc.getElementById("rag-backfill-resume");
  const cancelBtn = doc.getElementById("rag-backfill-cancel");
  const status = doc.getElementById("rag-backfill-status");
  assert(pauseBtn && !pauseBtn.hidden, "pause visible while running");
  assert(cancelBtn && !cancelBtn.hidden, "cancel visible while running");
  assert(resumeBtn?.hidden, "resume hidden while running");
  assert(status.textContent.includes("running") && status.textContent.includes("yielded to chat"),
    `status shows yielded state: ${status.textContent}`);

  pauseBtn.click();
  await sleep(30);
  assert(calls.some((c) => c.path === "/v1/rag/jobs/job-ui-1/pause" && c.method === "POST"),
    "pause POSTs the pause endpoint");
  assert(!resumeBtn.hidden && pauseBtn.hidden, "paused: resume shows, pause hides");
  assert(status.textContent.includes("paused"), `status paused: ${status.textContent}`);

  resumeBtn.click();
  await sleep(30);
  assert(calls.some((c) => c.path === "/v1/rag/backfill" && c.body?.resume_job_id === "job-ui-1"),
    "resume POSTs resume_job_id");
  assert(!pauseBtn.hidden, "running again: pause shows");

  cancelBtn.click();
  await sleep(30);
  assert(calls.some((c) => c.path === "/v1/rag/jobs/job-ui-1/cancel"),
    "cancel POSTs the cancel endpoint");
  assert(status.textContent.includes("cancelled"), `status cancelled: ${status.textContent}`);
  assert(pauseBtn.hidden && resumeBtn.hidden && cancelBtn.hidden,
    "terminal: all controls hide");
  dom.window.close();
});
