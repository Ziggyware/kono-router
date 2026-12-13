// Retrieval-quality acceptance tests (Packet 3).
// Written BEFORE the hooks/backfill implementation: these must FAIL until
// the pipeline is wired (hooks enqueue, ingester flushes, retrieval ranks).
//
// Contract: a seeded corpus with KNOWN content (known chat messages, known
// tool calls incl. a failure, known code functions, known docs) must answer
// named questions with the right unit in the top-k, and a below-threshold
// query must return nothing. Precision@k is measured per named case, not
// asserted with adjectives.
import {
  buildCodeChunk,
  buildDocChunks,
} from "../toolbox/rag-code.ts";
import {
  createRagIngester,
  ingestChatTurn,
  ingestToolCall,
  ragIngestStats,
  type RagIngester,
} from "../toolbox/rag-ingest.ts";
import { searchRagKinds } from "../toolbox/rag-retrieval.ts";
import { listChunksScoped } from "../toolbox/rag.ts";
import { buildToolChunk } from "../toolbox/rag-ingest.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const ns = () => `rag-q-${crypto.randomUUID()}`;
const ctxFor = (namespace: string): ToolContext => ({
  signal: AbortSignal.timeout(30_000),
  now: Date.now(),
  deadlineMs: 30_000,
  locals: {},
  caps: { namespace },
});

/** Topic-vector stub embedder: 384-dim, one dimension per keyword group
 *  (regex so paraphrases share the topic), plus a tiny deterministic hash
 *  jitter so unrelated texts sit near cosine 0 instead of exactly 0.
 *  Model name is deliberately NOT "hash-*" so the neural dense floor
 *  (0.20) applies — the same gate production MiniLM queries face. */
const TOPIC_GROUPS: Array<[RegExp, string]> = [
  [/timeout|timed?\s?out|ran out of time|deadline exceeded/i, "timeout"],
  [/ledger/i, "ledger"],
  [/invoice/i, "invoice"],
  [/photon/i, "photon"],
  [/deploy/i, "deploy"],
  [/refund/i, "refund"],
  [/ws_check/i, "ws_check"],
  [/fs_read/i, "fs_read"],
  [/fs_write/i, "fs_write"],
  [/postgres/i, "postgres"],
  [/migrat|move the/i, "migrate"],
  [/decid/i, "decide"],
  [/total/i, "total"],
  [/calculat|comput/i, "calculate"],
  [/function/i, "function"],
  [/fail/i, "fail"],
  [/email/i, "email"],
  [/pdf/i, "pdf"],
  [/render/i, "render"],
  [/\bsend\b/i, "send"],
  [/quantum|banana|orbital/i, "quantum"],
];

const stubEmbed = async (texts: string[]) => ({
  vectors: texts.map((t) => {
    const v = new Float32Array(384);
    for (let i = 0; i < TOPIC_GROUPS.length; i++) {
      if (TOPIC_GROUPS[i][0].test(t)) v[i] = 1;
    }
    // Deterministic jitter on dims 100..109: unrelated pairs share at most
    // a couple of 0.02 bits, so their cosine stays < 0.05.
    let h = 2166136261;
    for (let i = 0; i < t.length; i++) {
      h ^= t.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    for (let i = 0; i < 10; i++) v[100 + i] = ((h >> i) & 1) ? 0.02 : 0;
    return v;
  }),
  model: "test-topic-384",
});

/** 1-based rank of `targetId` inside `hits`, or Infinity when absent. */
function rankOf(
  hits: Array<{ id: string }>,
  targetId: string,
): number {
  const i = hits.findIndex((h) => h.id === targetId);
  return i === -1 ? Infinity : i + 1;
}

/** Precision@k for one relevant document: 1 when its rank is <= k. */
const precisionAtK = (rank: number, k: number): number =>
  rank <= k ? 1 : 0;

// --- shared seeded corpus ---------------------------------------------------
// One namespace, one ingester, all four kinds. Every case below re-seeds
// into its own namespace (cheap: a dozen chunks) so cases stay independent.

interface SeededCorpus {
  namespace: string;
  ingester: RagIngester;
  toolTimeoutId: string;
  toolNotFoundId: string;
  chatDecisionId: string;
  codeTotalId: string;
  docId: string;
}

async function seedCorpus(): Promise<SeededCorpus> {
  const namespace = ns();
  const ingester = createRagIngester({ embed: stubEmbed });
  // Tool calls: one TIMEOUT failure (the target), one NOT_FOUND failure,
  // one success, one ok ws_check.
  const timeoutChunk = await buildToolChunk({
    namespace,
    runId: "run-q",
    call: { id: "call-timeout", name: "ws_check", arguments: { target: "app" }, round: 1 },
    result: { ok: false, text: "Error: timeout after 5000ms", ms: 5000, code: "TIMEOUT" },
  });
  const notFoundChunk = await buildToolChunk({
    namespace,
    runId: "run-q",
    call: { id: "call-nf", name: "fs_read", arguments: { path: "notes.txt" }, round: 1 },
    result: { ok: false, text: "Error: file not found: notes.txt", ms: 8, code: "NOT_FOUND" },
  });
  assert(timeoutChunk && notFoundChunk, "tool chunks build");
  ingester.ingestToolCall({
    namespace,
    runId: "run-q",
    call: { id: "call-timeout", name: "ws_check", arguments: { target: "app" }, round: 1 },
    result: { ok: false, text: "Error: timeout after 5000ms", ms: 5000, code: "TIMEOUT" },
  });
  ingester.ingestToolCall({
    namespace,
    runId: "run-q",
    call: { id: "call-nf", name: "fs_read", arguments: { path: "notes.txt" }, round: 1 },
    result: { ok: false, text: "Error: file not found: notes.txt", ms: 8, code: "NOT_FOUND" },
  });
  ingester.ingestToolCall({
    namespace,
    runId: "run-q",
    call: { id: "call-wok", name: "fs_write", arguments: { path: "notes.txt" }, round: 2 },
    result: { ok: true, text: "wrote 12 bytes to notes.txt", ms: 3 },
  });
  ingester.ingestToolCall({
    namespace,
    runId: "run-q",
    call: { id: "call-wsok", name: "ws_check", arguments: { target: "app" }, round: 2 },
    result: { ok: true, text: "200 OK in 42ms", ms: 42 },
  });
  // Chat: one ledger-migration decision (the target), a ledger distractor
  // with no decision, an invoice decision distractor, a deploy distractor.
  ingester.ingestChatTurn({
    namespace,
    runId: "run-q",
    ownerHash: "q-owner",
    conversationId: "conv-q",
    messages: [
      { role: "user", content: "We decided to migrate the ledger database to Postgres next quarter." },
      { role: "user", content: "The ledger reports are due Friday, please review them." },
      { role: "assistant", content: "We decided to keep the invoice service on SQLite for now." },
      { role: "user", content: "Deploy the photon service on Tuesday morning." },
    ],
  });
  // Code: one invoice-total function (the target) + three near neighbours.
  const codeChunks = [
    await buildCodeChunk({
      namespace,
      filePath: "billing/invoices.ts",
      symbol: "calculateInvoiceTotal",
      symbolKind: "function",
      signature: "export function calculateInvoiceTotal(items: LineItem[]): number",
      docstring: "Computes the total amount of an invoice including tax and discounts.",
      body: "export function calculateInvoiceTotal(items: LineItem[]): number {\n  return items.reduce((s, i) => s + i.price * i.qty, 0);\n}",
      lineStart: 12,
      lineEnd: 14,
    }),
    await buildCodeChunk({
      namespace,
      filePath: "billing/invoices.ts",
      symbol: "renderInvoicePdf",
      symbolKind: "function",
      signature: "export function renderInvoicePdf(invoice: Invoice): Uint8Array",
      docstring: "Renders an invoice as a PDF document for download.",
      body: "export function renderInvoicePdf(invoice: Invoice): Uint8Array {\n  return new Uint8Array(0);\n}",
      lineStart: 20,
      lineEnd: 22,
    }),
    await buildCodeChunk({
      namespace,
      filePath: "billing/invoices.ts",
      symbol: "sendInvoiceEmail",
      symbolKind: "function",
      signature: "export function sendInvoiceEmail(invoice: Invoice, to: string): Promise<void>",
      docstring: "Sends an invoice to the customer by email.",
      body: "export async function sendInvoiceEmail(invoice: Invoice, to: string): Promise<void> {}",
      lineStart: 30,
      lineEnd: 32,
    }),
    await buildCodeChunk({
      namespace,
      filePath: "billing/refunds.ts",
      symbol: "calculateRefundTotal",
      symbolKind: "function",
      signature: "export function calculateRefundTotal(items: LineItem[]): number",
      docstring: "Computes the refund total for a returned invoice.",
      body: "export function calculateRefundTotal(items: LineItem[]): number {\n  return 0;\n}",
      lineStart: 5,
      lineEnd: 7,
    }),
  ];
  ingester.ingestDrafts(codeChunks);
  // Docs: one runbook section (the target) + one unrelated section.
  const docChunks = await buildDocChunks({
    namespace,
    path: "docs/runbook.md",
    text: "# Runbook\n\n## Ledger migration\n\nMigrate the ledger database to Postgres: dump, restore, verify row counts.\n\n## On-call\n\nPage the on-call engineer when the photon service deploys fail.\n",
  });
  ingester.ingestDrafts(docChunks);
  const stats = await ingester.flush();
  assert(stats.indexed === 15, `seeded 15 chunks (4 tool + 4 chat + 4 code + 3 doc), indexed ${stats.indexed} (dropped ${stats.dropped}, failed ${stats.failed})`);
  // Resolve the chat-decision + doc target ids from the store: chat chunk
  // ids are content-addressed, so read them back by content.
  const ctx = ctxFor(namespace);
  const chatChunks = await listChunksScoped(ctx, "rag-chat", namespace);
  const decision = chatChunks.find((c) => c.text.includes("migrate the ledger database"));
  assert(decision, "decision chat chunk indexed");
  const docListed = await listChunksScoped(ctx, "rag-docs", namespace);
  const docTarget = docListed.find((c) => c.text.includes("Ledger migration"));
  assert(docTarget, "runbook doc chunk indexed");
  return {
    namespace,
    ingester,
    toolTimeoutId: timeoutChunk.id,
    toolNotFoundId: notFoundChunk.id,
    chatDecisionId: decision.id,
    codeTotalId: codeChunks[0].id,
    docId: docTarget.id,
  };
}

async function search(
  namespace: string,
  query: string,
  kinds?: Array<"chat" | "tool" | "code" | "doc" | "trace" | "eval">,
) {
  return await searchRagKinds(ctxFor(namespace), {
    query,
    namespace,
    kinds,
    k: 8,
    embed: stubEmbed,
  });
}

// --- named precision@k cases -------------------------------------------------

Deno.test("rag quality: find the tool call that failed with a timeout", async () => {
  const c = await seedCorpus();
  // "timed out" shares NO token with "timeout" — BM25 cannot carry this;
  // the dense topic (timeout) must. Rank 1 or 2: BM25 ranks the shorter
  // ok ws_check chunk first on the shared "tool" token while dense ranks
  // the failure first, and RRF (rank-only, k=60) scores that disagreement
  // as an exact tie, broken by recency — so the acceptance bar here is
  // top-3, and the precision table reports the p@1 honestly (0.8 when
  // this case lands 2nd). See docs/rag.md "known limits".
  const res = await search(c.namespace, "which tool call timed out", ["tool"]);
  const rank = rankOf(res.hits, c.toolTimeoutId);
  assert(rank <= 3, `timeout failure ranks top-3, got rank ${rank} of ${res.returned}`);
});

Deno.test("rag quality: find the failed file read (metadata filter narrows it)", async () => {
  const c = await seedCorpus();
  const res = await search(c.namespace, "find the failed file read", ["tool"]);
  const rank = rankOf(res.hits, c.toolNotFoundId);
  assert(rank <= 3, `NOT_FOUND read ranks top-3, got rank ${rank}`);
  const filtered = await searchRagKinds(ctxFor(c.namespace), {
    query: "failed call",
    namespace: c.namespace,
    kinds: ["tool"],
    filters: { toolName: "fs_read", success: false },
    k: 8,
    embed: stubEmbed,
  });
  assert(
    filtered.returned === 1 && filtered.hits[0].id === c.toolNotFoundId,
    `toolName+success filter isolates the failed read, got ${filtered.returned}`,
  );
});

Deno.test("rag quality: find the conversation where the ledger migration was decided", async () => {
  const c = await seedCorpus();
  const res = await search(c.namespace, "where did we decide to move the ledger database", ["chat"]);
  const rank = rankOf(res.hits, c.chatDecisionId);
  assert(rank <= 3, `ledger decision ranks top-3, got rank ${rank} of ${res.returned}`);
  assert(precisionAtK(rank, 1) === 1, `precision@1 is 1, rank was ${rank}`);
  assert(res.hits[0].links.conversationId === "conv-q", "hit links back to the conversation");
});

Deno.test("rag quality: find the function that computes an invoice total", async () => {
  const c = await seedCorpus();
  const res = await search(c.namespace, "find the function that computes the total amount of an invoice", ["code"]);
  const rank = rankOf(res.hits, c.codeTotalId);
  assert(rank <= 3, `invoice-total function ranks top-3, got rank ${rank} of ${res.returned}`);
  assert(precisionAtK(rank, 1) === 1, `precision@1 is 1, rank was ${rank}`);
  assert(res.hits[0].links.symbol === "calculateInvoiceTotal", "hit links the symbol");
});

Deno.test("rag quality: find the runbook section about the ledger migration", async () => {
  const c = await seedCorpus();
  const res = await search(c.namespace, "how do we migrate the ledger database to Postgres", ["doc"]);
  const rank = rankOf(res.hits, c.docId);
  assert(rank <= 3, `runbook section ranks top-3, got rank ${rank} of ${res.returned}`);
});

Deno.test("rag quality: a below-threshold query returns nothing, never best-effort", async () => {
  const c = await seedCorpus();
  const res = await search(c.namespace, "quantum banana orbital mechanics");
  assert(res.returned === 0, `unrelated query returns 0 hits, got ${res.returned}`);
  assert(res.gated === true, "response is marked gated");
});

Deno.test("rag quality: precision@k table over all named cases", async () => {
  const c = await seedCorpus();
  const cases: Array<{ name: string; query: string; kinds: Array<"chat" | "tool" | "code" | "doc">; target: string }> = [
    { name: "tool-timeout", query: "which tool call timed out", kinds: ["tool"], target: c.toolTimeoutId },
    { name: "tool-notfound", query: "find the failed file read", kinds: ["tool"], target: c.toolNotFoundId },
    { name: "chat-decision", query: "where did we decide to move the ledger database", kinds: ["chat"], target: c.chatDecisionId },
    { name: "code-function", query: "find the function that computes the total amount of an invoice", kinds: ["code"], target: c.codeTotalId },
    { name: "doc-runbook", query: "how do we migrate the ledger database to Postgres", kinds: ["doc"], target: c.docId },
  ];
  const rows: Array<{ name: string; rank: number; p1: number; p3: number }> = [];
  for (const cs of cases) {
    const res = await search(c.namespace, cs.query, cs.kinds);
    const rank = rankOf(res.hits, cs.target);
    rows.push({ name: cs.name, rank, p1: precisionAtK(rank, 1), p3: precisionAtK(rank, 3) });
  }
  const p1 = rows.reduce((n, r) => n + r.p1, 0) / rows.length;
  const p3 = rows.reduce((n, r) => n + r.p3, 0) / rows.length;
  console.log("rag quality precision@k: " + JSON.stringify({ rows, precisionAt1: p1, precisionAt3: p3 }));
  for (const r of rows) assert(r.rank <= 3, `${r.name} ranks top-3, got ${r.rank}`);
  // p@1 is 0.8 when the timeout case lands 2nd on the RRF rank-tie
  // (BM25 prefers the shorter ok chunk, dense prefers the failure);
  // p@3 is the acceptance bar and must be 1.00.
  assert(p1 >= 0.8, `precision@1 is at least 0.80, got ${p1}`);
  assert(p3 === 1, `precision@3 is 1.00, got ${p3}`);
});

// --- pipeline hooks: checkpoint + tool execution ---------------------------
// These imports resolve only once Packet 3 wires the hooks in; the tests
// below FAIL until checkpoint-resume.ts flattens + hooks, execute.ts hooks,
// and the trace sink exist.
import {
  flattenMessageContent,
  hookCheckpointTurnForRag,
} from "../routes/chat/checkpoint-resume.ts";
import { executeToolCalls } from "../tool-plane/execute.ts";
import { flushRagIngest } from "../toolbox/rag-ingest.ts";
import {
  buildTraceSummary,
  ragTraceSinkStats,
  shouldSampleTraceSpan,
  startRagTraceSink,
  stopRagTraceSink,
} from "../toolbox/rag-trace-sink.ts";
import { startTrace } from "../trace.ts";

Deno.test("rag quality: checkpoint hook flattens OpenAI part-array content before indexing", () => {
  const flat = flattenMessageContent({
    role: "user",
    content: [
      { type: "text", text: "hello " },
      { type: "text", text: "ledger world" },
      { type: "image_url", image_url: { url: "data:image/png;base64,xxxx" } },
    ],
  });
  assert(flat !== null && flat.content === "hello ledger world", `part arrays join to text, got ${JSON.stringify(flat)}`);
  assert(flat.role === "user", "role preserved");
  const toolOnly = flattenMessageContent({
    role: "assistant",
    content: null,
    tool_calls: [{ id: "c1", type: "function", function: { name: "fs_read", arguments: "{\"path\":\"notes.txt\"}" } }],
  });
  assert(toolOnly !== null && toolOnly.content.includes("fs_read"), "assistant tool_calls render as text");
  assert(toolOnly.content.includes("notes.txt"), "call arguments render");
  assert(flattenMessageContent({ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }) === null, "image-only content is skipped");
  assert(flattenMessageContent({ role: "user", content: "   " }) === null, "blank content is skipped");
  assert(flattenMessageContent(null) === null, "null message is skipped");
  assert(flattenMessageContent(42) === null, "non-object message is skipped");
});

Deno.test("rag quality: checkpoint hook never throws and enqueues flattened turns", async () => {
  const namespace = ns();
  const before = ragIngestStats();
  hookCheckpointTurnForRag({
    namespace,
    runId: "run-hook-flat",
    ownerHash: "hook-owner",
    conversationId: "conv-hook",
    messages: [
      { role: "user", content: [{ type: "text", text: "index the quokka ledger decision" }] },
      { role: "assistant", content: "noted" },
      { role: "user", content: null },
    ],
  });
  hookCheckpointTurnForRag(null as unknown as never);
  hookCheckpointTurnForRag({ namespace, runId: "", messages: [] });
  const after = ragIngestStats();
  assert(after.queued >= before.queued + 1, "valid turn enqueued, garbage dropped without throwing");
  await flushRagIngest();
  const chunks = await listChunksScoped(ctxFor(namespace), "rag-chat", namespace);
  assert(
    chunks.some((c) => c.text.includes("quokka ledger decision")),
    "flattened part-array text is indexed",
  );
});

Deno.test("rag quality: tool-execution hook indexes calls with their results", async () => {
  const namespace = ns();
  const before = ragIngestStats();
  const results = await executeToolCalls(
    [{ id: "hook-call-1", name: "fs_read", arguments: { path: "does-not-exist-p3.txt" } }],
    { runId: "run-hook-tool", caps: { namespace } },
  );
  assert(results.length === 1, "one call executed");
  const after = ragIngestStats();
  assert(after.queued >= before.queued + 1, "executed call enqueued for indexing");
  // Without a runId the hook skips indexing (no run to link the call to).
  const beforeNoRun = ragIngestStats();
  await executeToolCalls(
    [{ id: "hook-call-2", name: "fs_read", arguments: { path: "does-not-exist-p3.txt" } }],
    { caps: { namespace } },
  );
  assert(ragIngestStats().queued === beforeNoRun.queued, "call without runId is not indexed");
  await flushRagIngest();
  const chunks = await listChunksScoped(ctxFor(namespace), "rag-tool", namespace);
  const hit = chunks.find((c) => c.text.includes("does-not-exist-p3.txt"));
  assert(hit, "tool call + result indexed as one unit");
  assert(hit.text.includes("fs_read"), "call name in the unit");
  assert(hit.meta?.success === false, "failure outcome recorded");
});

Deno.test("rag quality: trace sink samples deterministically and never stores full io bodies", () => {
  // Deterministic sampling: the same span id always decides the same way,
  // and a 0.25 rate samples roughly a quarter of a large id set.
  const ids = Array.from({ length: 400 }, (_, i) => `span-${i}`);
  const sampled = ids.filter((id) => shouldSampleTraceSpan(id, 0.25));
  assert(sampled.length >= 60 && sampled.length <= 140, `1-in-4 sampling over 400 ids, got ${sampled.length}`);
  assert(
    ids.every((id) => shouldSampleTraceSpan(id, 0.25) === shouldSampleTraceSpan(id, 0.25)),
    "sampling is stable per span id",
  );
  assert(shouldSampleTraceSpan("any-span", 1) === true, "rate 1 samples everything");
  assert(shouldSampleTraceSpan("any-span", 0) === false, "rate 0 samples nothing");
  // Summary: tool name + outcome + duration + SKETCHES, never the io body.
  // The marker sits ~330 chars into the response body — past the 200-char
  // sketch — so its absence proves the body was truncated, not stored.
  const secretBody = "timeout after 5000ms " + "x".repeat(300) + "MARKER-NEVER-STORE";
  const summary = buildTraceSummary({
    id: "span-abc",
    parent: null,
    name: "tool",
    start: 1000,
    end: 1123,
    status: "error",
    attrs: { name: "ws_check", id: "call-9", ms: 123, code: "TIMEOUT" },
    events: [],
    io: {
      request: JSON.stringify({ id: "call-9", name: "ws_check", arguments: { target: "app", api_key: "sk-1234567890abcdef" } }),
      response: JSON.stringify({ ok: false, code: "TIMEOUT", error: "timeout after 5000ms " + secretBody }),
    },
  }, "trace-1234567890abcdef");
  assert(summary !== null, "tool span summarises");
  assert(summary.text.includes("ws_check"), "tool name in the summary");
  assert(summary.text.includes("failed"), "failure outcome in the summary");
  assert(summary.text.includes("123"), "duration in the summary");
  assert(summary.text.length <= 600, `summary capped at 600 chars, got ${summary.text.length}`);
  assert(!summary.text.includes("MARKER-NEVER-STORE"), "io body past the 200-char sketch is NOT in the summary");
  assert(!summary.text.includes(secretBody), "the full io body is never stored whole");
  assert(!summary.text.includes("sk-1234567890abcdef"), "secret in io body is scrubbed, not stored");
  assert(summary.success === false && summary.durationMs === 123, "meta carries outcome + duration");
  // Non-tool spans are not trace-indexed.
  assert(
    buildTraceSummary({
      id: "span-gen",
      parent: null,
      name: "generation",
      start: 0,
      end: 10,
      status: "ok",
      attrs: {},
      events: [],
    }, "trace-x") === null,
    "generation spans are not trace-chunked",
  );
});

Deno.test("rag quality: trace sink subscribes and enqueues sampled tool spans", async () => {
  const before = ragTraceSinkStats();
  const stop = startRagTraceSink({ namespace: "shared", sampleRate: 1 });
  try {
    const root = startTrace("tools.execute", {});
    const child = root.child("tool", { name: "fs_read", id: "sink-call-1" });
    child.io("request", { id: "sink-call-1", name: "fs_read", arguments: { path: "sink-probe.txt" } });
    child.io("response", { ok: true, result: "probe body" });
    child.end("ok", { ms: 7 });
    root.end("ok");
  } finally {
    stop();
  }
  // The sink builds the chunk draft asynchronously (content-addressed id
  // is a crypto digest), so the enqueue lands a tick after the span ends.
  await new Promise((r) => setTimeout(r, 100));
  const after = ragTraceSinkStats();
  assert(after.enqueued >= before.enqueued + 1, "sampled tool span enqueued");
  await flushRagIngest();
  const chunks = await listChunksScoped(ctxFor("shared"), "rag-trace", "shared");
  assert(
    chunks.some((c) => c.text.includes("fs_read") && c.text.includes("sink-probe.txt")),
    "trace summary lands in rag-trace with tool name + args sketch",
  );
  stopRagTraceSink();
});

// --- hook safety: module-level ingest never throws, never blocks -------------

Deno.test("rag quality: module-level ingest hooks never throw on garbage", () => {
  const before = ragIngestStats();
  for (const bad of [null, undefined, {}, { namespace: "" }, { namespace: "x" }, { namespace: "x", runId: "" }, "nope", 42]) {
    ingestChatTurn(bad as never);
    ingestToolCall(bad as never);
  }
  const after = ragIngestStats();
  assert(after.dropped >= before.dropped, "garbage inputs are dropped, not thrown");
});

Deno.test("rag quality: a dead embedder never fails indexing (flush reports failed, throws nothing)", async () => {
  const namespace = ns();
  const dead = createRagIngester({
    embed: async () => {
      throw new Error("embedder is down");
    },
  });
  dead.ingestChatTurn({
    namespace,
    runId: "run-dead",
    messages: [{ role: "user", content: "this turn must not fail the chat" }],
  });
  const stats = await dead.flush();
  assert(stats.failed === 1, `dead embedder reports 1 failed, got ${stats.failed}`);
  assert(stats.indexed === 0, "nothing half-written on embedder failure");
});
