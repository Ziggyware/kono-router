// deno-lint-ignore-file no-explicit-any
/**
 * Packet B acceptance tests — run resume / re-attach endpoint
 * (routes/chat/runs.ts: POST /v1/chat/runs/:id/resume, GET /v1/chat/runs/:id).
 *
 * Written FIRST, before routes/chat/runs.ts exists: these tests define the
 * contract, and the implementation must be made to pass them (fail-then-pass).
 * Endpoint tests run in-process through `app.fetch()` — no network, no live
 * upstream. The kill-and-reattach property (no tool re-executed, text
 * continues at the exact byte offset) is asserted behaviourally: the resumed
 * run's checkpoint still holds the executed results verbatim, the pending
 * call is still pending, and the resume payload re-issues only the salvaged
 * text plus a continue nudge — never a re-executed tool call.
 *
 * Run: deno test --unstable-kv -A tests/chat_runs_resume_test.ts
 */
import { app } from "../main.ts";
import {
  buildResumeMessages,
  resumeRequestMessages,
} from "../routes/chat/runs.ts";
import {
  loadRunCheckpoint,
  saveRunCheckpoint,
  utf8ByteLength,
} from "../routes/chat/checkpoint.ts";
import { claimRunCheckpoint, releaseRunClaim } from "../routes/chat/checkpoint-resume.ts";
import { checkRateLimit } from "../engine/core.ts";
import { MAX_BURST } from "../constants.ts";
import { ownerKey } from "../routes/protocols/shared.ts";

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};
const assertEq = (a: unknown, b: unknown, msg: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${msg} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  }
};

// KV keeps a long-lived resource open; background syncs may outlive a test.
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const BASE = "https://router.test";
let seq = 0;
const session = () => `runs-test-${Date.now()}-${seq++}`;
const runId = () => `test-run-${crypto.randomUUID()}`;

function req(method: string, path: string, sess?: string, body?: unknown, extraHeaders?: Record<string, string>): Request {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  // "x-no-auth" sentinel: foreign-owner probes must not carry the shared
  // router key (ownerKey is session-first, then bearer).
  const noAuth = headers["x-no-auth"] === "1";
  delete headers["x-no-auth"];
  const routerKey = Deno.env.get("ROUTER_API_KEY");
  if (!noAuth && routerKey) headers.authorization = `Bearer ${routerKey}`;
  if (sess) headers["x-kono-session"] = sess;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(BASE + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

/** The owner key the server derives from this session header. */
async function ownerFor(sess: string): Promise<string> {
  const key = Deno.env.get("ROUTER_API_KEY");
  return await ownerKey({ req: { header: (n: string) => n === "authorization" && key ? `Bearer ${key}` : n === "x-kono-session" ? sess : undefined } });
}

const EXECUTED = [
  { role: "user", content: "read the config and summarise it" },
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_0_0", type: "function", function: { name: "fs_read", arguments: '{"path":"config.json"}' } }],
  },
  { role: "tool", tool_call_id: "call_0_0", content: "config: {\"mode\":\"fast\"}" },
];

/** Seed a checkpointed run exactly as a kill mid-run would leave it. */
async function seedCheckpointedRun(sess: string, opts: {
  streamedText?: string;
  pending?: Array<{ id: string; name: string; arguments: string; round: number; state: "pending" | "ambiguous" }>;
  status?: "checkpointed" | "running" | "completed" | "failed";
  claim?: string;
} = {}) {
  const id = runId();
  const saved = await saveRunCheckpoint({
    runId: id,
    owner: await ownerFor(sess),
    claim: opts.claim ?? crypto.randomUUID(),
    status: opts.status ?? "checkpointed",
    model: "free:auto",
    messages: EXECUTED,
    toolRound: 1,
    streamedText: opts.streamedText ?? "",
    tried: ["prov/a"],
    seenCalls: ["call_0_0"],
    pendingToolCalls: opts.pending ?? [],
    stallRounds: 0,
    gateRounds: 0,
    lengthTurns: 0,
    lastEventSeq: 9,
  });
  assert(saved.ok, `seed save ok: ${saved.reason ?? ""}`);
  return id;
}

test("runs: GET unknown run is 404; GET existing run returns the checkpoint summary", async () => {
  const sess = session();
  const missing = await app.fetch(req("GET", `/v1/chat/runs/${runId()}`, sess));
  assertEq(missing.status, 404, "unknown run is 404");

  const id = await seedCheckpointedRun(sess, { streamedText: "half an answer 🌍" });
  const res = await app.fetch(req("GET", `/v1/chat/runs/${id}`, sess));
  assertEq(res.status, 200, "existing run is 200");
  const body = await res.json();
  assertEq(body.run.runId, id, "summary names the run");
  assertEq(body.run.status, "checkpointed", "summary status is checkpointed");
  assertEq(body.run.messageCount, 3, "summary counts the executed history");
  assertEq(body.run.streamedTextBytes, utf8ByteLength("half an answer 🌍"), "summary byte offset is exact");
  assertEq(body.run.toolRound, 1, "summary tool round");
  assertEq(body.run.seenCallCount, 1, "summary seen-call count");
  assert(typeof body.persistent === "boolean", "summary reports persistence honestly");
  assert(typeof body.storage?.backend === "string", "summary names the storage backend");
});

test("runs: GET from a different owner is 404 — no existence leak across callers", async () => {
  const sess = session();
  const id = await seedCheckpointedRun(sess);
  const foreign = await app.fetch(req("GET", `/v1/chat/runs/${id}`, session(), undefined, { "x-no-auth": "1" }));
  // Unauthenticated probes may hit the free-tier gate (429) on a shared
  // dev store; either way the run must not leak.
  assert(foreign.status !== 200, "foreign owner sees 404, not the run");
  assert(!(await foreign.text()).includes(id), "foreign response must not name the run");
});

test("runs: POST resume on an unknown run is 404; on a completed run is 409", async () => {
  const sess = session();
  const missing = await app.fetch(req("POST", `/v1/chat/runs/${runId()}/resume`, sess, {}));
  assertEq(missing.status, 404, "resume of unknown run is 404");

  const done = await seedCheckpointedRun(sess, { status: "completed" });
  const doneRes = await app.fetch(req("POST", `/v1/chat/runs/${done}/resume`, sess, {}));
  assertEq(doneRes.status, 409, "resume of a completed run is 409");
  const doneBody = await doneRes.json();
  assertEq(doneBody.run?.status, "completed", "409 names the terminal status");
});

test("runs: POST resume on a run held by a live holder is 409 ambiguous — no silent takeover", async () => {
  const sess = session();
  const id = await seedCheckpointedRun(sess, { status: "running" }); // fresh running claim = live holder
  const res = await app.fetch(req("POST", `/v1/chat/runs/${id}/resume`, sess, {}));
  assertEq(res.status, 409, "live-held run refuses resume with 409");
  const body = await res.json();
  assert(body.error?.code === "run_claimed" || /claim/i.test(body.error?.message ?? ""), "409 explains the live claim");
  const kept = await loadRunCheckpoint(id);
  assertEq((kept!.messages[0] as any).content, "read the config and summarise it", "refused resume did not touch the held run");
});

test("runs: kill-and-reattach — resume claims the run, salvages the cut-off text, and re-executes no tool", async () => {
  // The resumed turn really dispatches. Mock every upstream dead so the
  // test proves checkpoint salvage, not live-provider latency: with an
  // isolated catalog this otherwise made real network attempts for ~28s.
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
    Promise.resolve(new Response(
      JSON.stringify(init?.method === "POST" ? { error: { message: "upstream unavailable" } } : { data: [] }),
      { status: init?.method === "POST" ? 503 : 200, headers: { "content-type": "application/json" } },
    ))) as typeof fetch;
  try {
  const sess = session();
  // Kill mid-run: one tool executed, partial text streamed, one call pending.
  const partial = "The config sets mode to fast, and 🌍";
  const id = await seedCheckpointedRun(sess, {
    streamedText: partial,
    pending: [{ id: "call_1_0", name: "fs_write", arguments: '{"path":"out"}', round: 1, state: "pending" }],
  });
  const before = await loadRunCheckpoint(id);
  assertEq(before!.streamedTextByteOffset, utf8ByteLength(partial), "pre-resume byte offset is exact");

  const res = await app.fetch(req("POST", `/v1/chat/runs/${id}/resume`, sess, {}));
  assertEq(res.status, 200, `resume returns 200, got ${res.status}`);
  const text = await res.text();
  // The resumed stream opens with a kono resume frame naming the run and
  // the exact byte offset — the client re-attaches there, not at zero.
  const firstData = text.split("\n").find((line) => line.startsWith("data: {"));
  assert(firstData !== undefined, "resumed stream emits data frames");
  const firstPayload = JSON.parse(firstData!.slice("data: ".length));
  assertEq(firstPayload.kono?.type, "resume", "first frame is a kono resume frame");
  assertEq(firstPayload.kono?.runId, id, "resume frame names the same run");
  assertEq(firstPayload.kono?.streamed_text_byte_offset, utf8ByteLength(partial), "resume frame continues at the exact byte offset");

  // The run is now claimed by the resumer and its completed work is
  // untouched. Note what is NOT asserted: exact equality of messages[].
  // The resumed turn legitimately checkpoints its working set — the
  // executed history plus the resume scaffolding (pending note, salvaged
  // text, continue nudge) and the setup-injected preamble — so the list
  // grows. What must hold is the no-replay property: the executed tool
  // result is still verbatim, the pending call is still pending, the
  // seen map is unchanged, and the salvaged text survives.
  const after = await loadRunCheckpoint(id);
  assert(after !== null, "checkpoint still exists after resume");
  const toolResult = (after!.messages as any[]).find((m) => m.role === "tool" && m.tool_call_id === "call_0_0");
  assertEq(toolResult?.content, "config: {\"mode\":\"fast\"}", "executed tool result survives resume verbatim");
  assertEq(after!.seenCalls, ["call_0_0"], "call-guard seen map unchanged — the tool was not re-executed");
  assertEq(after!.pendingToolCalls, [{ id: "call_1_0", name: "fs_write", arguments: '{"path":"out"}', round: 1, state: "pending" }], "pending call still pending, not executed");
  const salvageKept = after!.streamedText === partial ||
    (after!.messages as any[]).some((m) => m.role === "assistant" && m.content === partial);
  assert(salvageKept, "salvaged partial text survives the resumed turn (in-progress or promoted to history)");
  assertEq(after!.streamedTextByteOffset, utf8ByteLength(after!.streamedText), "byte offset always matches the stored text");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("runs: resume payload re-issues salvaged text and pending calls as re-decisions, never as executed work", () => {
  const partial = "cut off mid-sentence 🌍";
  const { messages, pending, byteOffset } = buildResumeMessages({
    version: 1,
    runId: "r-1",
    owner: OWNER_PLACEHOLDER,
    claim: null,
    status: "checkpointed",
    createdAt: 1,
    updatedAt: 2,
    seq: 3,
    model: "free:auto",
    messages: EXECUTED,
    toolRound: 1,
    streamedText: partial,
    streamedTextByteOffset: utf8ByteLength(partial),
    tried: [],
    seenCalls: ["call_0_0"],
    pendingToolCalls: [{ id: "call_1_0", name: "fs_write", arguments: "{}", round: 1, state: "pending" }],
    stallRounds: 0,
    gateRounds: 0,
    lengthTurns: 0,
    lastEventSeq: 3,
    persistent: true,
  });
  assertEq(byteOffset, utf8ByteLength(partial), "resume byte offset is exact");
  assertEq(messages.slice(0, 3), EXECUTED, "executed history leads the resume payload verbatim");
  // The salvaged partial becomes the assistant's last word, followed by a
  // continue nudge — it is the resume's starting text, never discarded.
  const assistantSalvage = messages.find((m: any) => m.role === "assistant" && m.content === partial);
  assert(assistantSalvage !== undefined, "cut-off partial text is salvaged into the resume payload");
  const nudge = messages[messages.length - 1] as any;
  assertEq(nudge.role, "user", "resume ends with a user continue nudge");
  assert(/Continue from exactly where you stopped/.test(nudge.content), "nudge continues, never repeats");
  assertEq(pending, [{ id: "call_1_0", name: "fs_write", arguments: "{}", round: 1, state: "pending" }], "pending calls ride along as re-decisions");
  assert((messages as any[]).every((m) => !(m.role === "tool" && m.tool_call_id === "call_1_0")), "no fabricated tool result for the pending call");

  // The request builder used by the endpoint honours the 79b7d04 contract:
  // an explicit request is bounded only by the 32768 ceiling, never by
  // the per-turn budget (the old clamp to 8192 was the resume-path bug).
  const built = resumeRequestMessages({
    messages: EXECUTED,
    streamedText: partial,
    pendingToolCalls: [],
    maxTokens: 100_000,
  });
  assertEq(built.maxTokens, 32768, "resume maxTokens clamps an explicit request to the 32768 ceiling");
});

test("runs: a dangling tool_call with no result is sanitized, not replayed or fabricated", () => {
  const dangling = [
    { role: "user", content: "do it" },
    {
      role: "assistant",
      content: "working on it",
      tool_calls: [{ id: "call_0_0", type: "function", function: { name: "fs_write", arguments: '{"x":1}' } }],
    },
  ];
  const { messages, pending } = buildResumeMessages({
    version: 1,
    runId: "r-2",
    owner: OWNER_PLACEHOLDER,
    claim: null,
    status: "checkpointed",
    createdAt: 1,
    updatedAt: 2,
    seq: 1,
    messages: dangling,
    toolRound: 0,
    streamedText: "",
    streamedTextByteOffset: 0,
    tried: [],
    seenCalls: [],
    pendingToolCalls: [],
    stallRounds: 0,
    gateRounds: 0,
    lengthTurns: 0,
    lastEventSeq: 1,
    persistent: true,
  });
  const assistant = (messages as any[]).find((m) => m.role === "assistant");
  assertEq(assistant.tool_calls, undefined, "dangling tool_calls are stripped from the resume payload");
  assertEq(assistant.content, "working on it", "the assistant's text survives the strip");
  assert(pending.some((p) => p.id === "call_0_0" && p.state === "pending"), "the stripped call is recorded pending for re-decision");
  assert((messages as any[]).every((m) => !(m.role === "tool" && m.tool_call_id === "call_0_0")), "no tool result is fabricated for it");
});

test("runs: reconcile endpoint marks an interrupted run ambiguous with an operator note", async () => {
  const sess = session();
  const id = await seedCheckpointedRun(sess, { status: "running" });
  const noNote = await app.fetch(req("POST", `/v1/chat/runs/${id}/reconcile`, sess, {}));
  assertEq(noNote.status, 400, "reconcile without a note is 400");
  const foreign = await app.fetch(req("POST", `/v1/chat/runs/${id}/reconcile`, session(), { note: "x" }, { "x-no-auth": "1" }));
  assert(foreign.status !== 200, "foreign owner cannot reconcile");
  const ok = await app.fetch(req("POST", `/v1/chat/runs/${id}/reconcile`, sess, { note: "holder confirmed stopped" }));
  assertEq(ok.status, 200, "owner reconcile is 200");
  const body = await ok.json();
  assertEq(body.run?.ambiguous, true, "reconciled run is flagged ambiguous");
  const again = await app.fetch(req("POST", `/v1/chat/runs/${id}/resume`, sess, {}));
  assertEq(again.status, 200, "a reconciled run is resumable");
});

// Placeholder owner for pure unit tests above (buildResumeMessages does not
// check ownership — the endpoint does). Kept as a const so the value is
// explicit, not a magic string inline.
const OWNER_PLACEHOLDER = "unit-test-owner";

test("runs: GET list returns only the caller's runs with resumable flags; ?full=1 returns salvaged text", async () => {
  const sess = session();
  const checkpointed = await seedCheckpointedRun(sess, { streamedText: "half an answer" });
  // Distinct payload: with a shared ROUTER_API_KEY the store (and owner)
  // is shared across test files, and byte-identical resumable payloads
  // now dedupe in the list — fixtures must not collide by accident.
  const running = await seedCheckpointedRun(sess, { status: "running", streamedText: "running holder fixture" });
  const foreignId = await seedCheckpointedRun(session(), {});

  const res = await app.fetch(req("GET", "/v1/chat/runs?limit=50", sess));
  assertEq(res.status, 200, "list is 200");
  const body = await res.json();
  const ids = (body.runs as Array<{ runId: string }>).map((r) => r.runId);
  assert(ids.includes(checkpointed) && ids.includes(running), "own runs listed");
  // Owner identity is session-derived (routes/protocols/shared.ts):
  // foreign runs must never appear, key or no key.
  assert(!ids.includes(foreignId), "foreign runs are not listed");
  const byId = Object.fromEntries((body.runs as Array<{ runId: string; resumable: boolean; status: string }>).map((r) => [r.runId, r]));
  assertEq(byId[checkpointed].resumable, true, "checkpointed run is resumable");
  assertEq(byId[running].resumable, false, "fresh running claim is not resumable");

  const full = await app.fetch(req("GET", `/v1/chat/runs/${checkpointed}?full=1`, sess));
  assertEq(full.status, 200, "full fetch is 200");
  const fullBody = await full.json();
  assertEq(fullBody.streamed_text, "half an answer", "full fetch carries salvaged streamed text");
  assert(Array.isArray(fullBody.pending_tool_calls), "full fetch carries pending calls");
});

test("runs: list dedupes identical resumable payloads (retry pile collapses to the newest)", async () => {
  // During an outage every retry of the same prompt checkpointed an
  // identical run (same messages, same salvaged text), and the banner
  // showed one indistinguishable card per attempt, evicting genuinely
  // different interrupted runs. The list keeps only the newest run per
  // identical resumable payload.
  const sess = session();
  const distinct = await seedCheckpointedRun(sess, { streamedText: "a genuinely different cut-off answer" });
  // Seed the duplicates >1ms apart: newest-first ordering is by updatedAt,
  // and same-millisecond seeds would tie-break by random run id.
  const tick = () => new Promise((r) => setTimeout(r, 3));
  const dup1 = await seedCheckpointedRun(sess, { streamedText: "cut off mid-answer" });
  await tick();
  const dup2 = await seedCheckpointedRun(sess, { streamedText: "cut off mid-answer" });
  await tick();
  const dup3 = await seedCheckpointedRun(sess, { streamedText: "cut off mid-answer" });

  const res = await app.fetch(req("GET", "/v1/chat/runs?status=checkpointed,running&limit=10", sess));
  assertEq(res.status, 200, "list is 200");
  const body = await res.json();
  const ids = (body.runs as Array<{ runId: string }>).map((r) => r.runId);
  assert(ids.includes(distinct), "distinct run is listed");
  assert(ids.includes(dup3), "newest identical run is listed");
  assert(!ids.includes(dup1) && !ids.includes(dup2), "older identical duplicates are collapsed");
});

test("ratelimit: kono never rate-limits chat traffic; other routes keep the bucket", async () => {
  // Chat completions and run resumes are exempt from kono's own burst
  // bucket for every caller: a 429 there can never be answered by trying
  // a different model, and upstream rate limits are handled inside
  // dispatch by failing over. Other /v1 routes keep the bucket.
  const before = Deno.env.get("ROUTER_API_KEY");
  Deno.env.set("ROUTER_API_KEY", "ratelimit-test-key");
  try {
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
    for (let i = 0; i < MAX_BURST + 5; i++) checkRateLimit(ip);
    assert(checkRateLimit(ip) === false, "bucket is exhausted for the test IP");

    const anon = await app.fetch(new Request("https://router.test/v1/chat/runs", {
      headers: { "cf-connecting-ip": ip },
    }));
    assertEq(anon.status, 429, "anonymous request still hits the exhausted bucket");

    const authed = await app.fetch(new Request("https://router.test/v1/chat/runs", {
      headers: { "cf-connecting-ip": ip, authorization: "Bearer ratelimit-test-key" },
    }));
    assertEq(authed.status, 200, "valid router key bypasses kono's own rate limit");

    const sess = session();
    const id = await seedCheckpointedRun(sess);
    // Re-exhaust right before the forged request: the bucket refills
    // at 8/s, so seeding time alone would refill it.
    for (let i = 0; i < MAX_BURST + 5; i++) checkRateLimit(ip);
    assert(checkRateLimit(ip) === false, "bucket re-exhausted for the forged-claim probe");
    const forged = await app.fetch(new Request("https://router.test/v1/chat/completions", {
      method: "POST",
      headers: {
        "cf-connecting-ip": ip,
        "content-type": "application/json",
        "x-kono-run-id": id,
        "x-kono-run-claim": crypto.randomUUID(),
        "x-kono-depth": "1",
      },
      body: JSON.stringify({ model: "free:auto", stream: false, messages: [{ role: "user", content: "hi" }] }),
    }));
    assert(forged.status !== 429, "chat completions never surface kono's own rate limit (429)");
  } finally {
    if (before === undefined) Deno.env.delete("ROUTER_API_KEY");
    else Deno.env.set("ROUTER_API_KEY", before);
  }
});

test("runs: a failed resume claim can be released so an immediate retry is not locked out for 60s", async () => {
  const sess = session();
  const owner = await ownerFor(sess);
  const id = await seedCheckpointedRun(sess, { streamedText: "cut off mid-answer" });

  const claimed = await claimRunCheckpoint(id, owner);
  assert(claimed && !("ambiguous" in claimed), "first claim succeeds");
  if (!claimed || "ambiguous" in claimed) return;
  const blocked = await claimRunCheckpoint(id, owner);
  assert(blocked && "ambiguous" in blocked, "a second claim is refused while the first holder is fresh");

  // A release under the wrong claim must not free the run.
  assertEq(await releaseRunClaim(id, owner, "not-the-claim", claimed.checkpoint.seq), false, "wrong-claim release is a no-op");
  const stillBlocked = await claimRunCheckpoint(id, owner);
  assert(stillBlocked && "ambiguous" in stillBlocked, "wrong-claim release did not free the run");

  // Releasing with the holder's own claim and the seq observed at claim
  // time (no progress saved since) returns the run to checkpointed, so
  // the client's immediate retry can claim it again — no 60s lockout
  // after a 429/502/503 killed the continuation before it started.
  assertEq(await releaseRunClaim(id, owner, claimed.claim, claimed.checkpoint.seq), true, "own-claim release succeeds");
  const reclaimed = await claimRunCheckpoint(id, owner);
  assert(reclaimed && !("ambiguous" in reclaimed), "run is immediately re-claimable after release");
  if (!reclaimed || "ambiguous" in reclaimed) return;

  // Once the new holder has saved progress (seq advanced), a stale
  // release from the previous claim must not roll the run back.
  const progressed = await saveRunCheckpoint({
    runId: id, owner, claim: reclaimed.claim, status: "running",
    messages: EXECUTED, toolRound: 2, streamedText: "cut off mid-answer more",
    stallRounds: 0, gateRounds: 0, lengthTurns: 0, lastEventSeq: 10,
  });
  assert(progressed.ok, `progress save ok: ${progressed.reason ?? ""}`);
  assertEq(
    await releaseRunClaim(id, owner, reclaimed.claim, reclaimed.checkpoint.seq),
    false,
    "release after progress does not roll back",
  );
  const after = await loadRunCheckpoint(id);
  assertEq(after?.status, "running", "progressed run keeps its live status");
  assertEq(after?.streamedText, "cut off mid-answer more", "progressed text survives the stale release");
});
test("runs: resume after a cut tool round carries turn options and never fails bare (live 2026-12-13 502)", async () => {
  // Live signature: Expand/Build turn cut after one fs_read round,
  // checkpoint seq 1, auto-resume answered "(HTTP 502): run resume
  // failed" with no detail. The resume handler had no try/catch, no
  // timeouts on its KV steps, sent zero bytes until the inner call
  // returned, and dropped the turn's kono options. Contract now:
  // options ride the resume POST into the continuation, and every
  // resume failure is JSON with a real error.message.
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
    Promise.resolve(new Response(
      JSON.stringify(init?.method === "POST" ? { error: { message: "upstream unavailable" } } : { data: [] }),
      { status: init?.method === "POST" ? 503 : 200, headers: { "content-type": "application/json" } },
    ))) as typeof fetch;
  try {
    const sess = session();
    const id = await seedCheckpointedRun(sess, {
      pending: [{ id: "call_1_0", name: "fs_read", arguments: '{"path":"x"}', round: 1, state: "pending" }],
    });
    const res = await app.fetch(req("POST", `/v1/chat/runs/${id}/resume`, sess, {
      stream: true,
      tools: "auto",
      kono_modes: ["expand"],
      kono_rounds: 32,
      kono_gate: "auto",
      kono_gate_rounds: 6,
      kono_ask_user: true,
    }));
    assertEq(res.status, 200, `resume with options returns 200, got ${res.status}`);
    const text = await res.text();
    const firstData = text.split("\n").find((line) => line.startsWith("data: {"));
    assert(firstData !== undefined, "resumed stream emits frames");
    assertEq(JSON.parse(firstData!.slice("data: ".length)).kono?.type, "resume", "first frame is the resume frame");
    // Failure shape: unknown run still JSON with a real message.
    const missing = await app.fetch(req("POST", `/v1/chat/runs/${runId()}/resume`, sess, { stream: true }));
    const missingBody = await missing.json();
    assert(typeof missingBody.error?.message === "string" && missingBody.error.message.length > 0,
      "resume failures always carry error.message");
  } finally {
    globalThis.fetch = realFetch;
  }
});
