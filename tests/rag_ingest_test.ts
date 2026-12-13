// Acceptance tests for chat/tool ingestion (Packet 1).
// Written BEFORE the implementation: these must FAIL until
// toolbox/rag-ingest.ts (and the rag.ts schema helpers) exist.
import {
  buildChatChunks,
  buildToolChunk,
  createRagIngester,
  ingestChatTurn,
  ingestToolCall,
  ragIngestStats,
  scrubSecrets,
  type RagIngester,
} from "../toolbox/rag-ingest.ts";
import { listChunksScoped } from "../toolbox/rag.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const ns = () => `rag-ing-${crypto.randomUUID()}`;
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
  model: "test-embed-384",
});

Deno.test("rag ingest: chat chunker keeps messages, neighbors, run and owner", async () => {
  const namespace = ns();
  const chunks = await buildChatChunks({
    namespace,
    runId: "run-1",
    ownerHash: "deadbeef",
    conversationId: "conv-1",
    messages: [
      { role: "user", content: "How do I calibrate the flux capacitor?" },
      { role: "assistant", content: "Turn the dial to eleven." },
      { role: "user", content: "And the photonics?" },
    ],
  });
  assert(chunks.length === 3, `three messages -> three chunks, got ${chunks.length}`);
  const [first, middle, last] = chunks;
  assert(first.links.prevMessageId === undefined, "first message has no prev neighbor");
  assert(first.links.nextMessageId === middle.links.messageId, "first links forward to middle");
  assert(middle.links.prevMessageId === first.links.messageId, "middle links back to first");
  assert(middle.links.nextMessageId === last.links.messageId, "middle links forward to last");
  assert(last.links.nextMessageId === undefined, "last message has no next neighbor");
  for (const c of chunks) {
    assert(c.scope.namespace === namespace, "namespace recorded on every chunk");
    assert(c.scope.ownerHash === "deadbeef", "ownerHash recorded for audit");
    assert(c.links.runId === "run-1" && c.links.conversationId === "conv-1", "run + conversation linked");
    assert(c.kind === "chat" && c.coll === "rag-chat", "chat kind collection");
    assert(c.text.length > 0, "chunk is self-contained text");
  }
  assert(first.text.includes("flux capacitor"), "message content is the chunk text");
  assert(middle.text.includes("assistant") || middle.text.includes("Turn the dial"), "role or content present");
});

Deno.test("rag ingest: chat chunker skips empty messages and RAG output (loop guard)", async () => {
  const chunks = await buildChatChunks({
    namespace: ns(),
    runId: "run-2",
    messages: [
      { role: "user", content: "   " },
      { role: "user", content: "" },
      { role: "assistant", content: null },
      { role: "user", content: "[Local RAG context — workspace abc · 1 files indexed · query=\"x\"]\nretrieved passage" },
      { role: "user", content: "A real question about widgets." },
      { role: "assistant", content: "A real answer.", origin: "rag" },
    ],
  });
  assert(chunks.length === 1, `only the real question survives, got ${chunks.length}`);
  assert(chunks[0].text.includes("real question"), "survivor is the real message");
});

Deno.test("rag ingest: tool chunker keeps call AND result in one unit", async () => {
  const chunk = await buildToolChunk({
    namespace: ns(),
    runId: "run-3",
    call: { id: "call-1", name: "fs_read", arguments: { path: "notes.txt" }, round: 2 },
    result: { ok: true, text: "hello from the file", ms: 12 },
  });
  assert(chunk !== null, "tool chunk built");
  assert(chunk.kind === "tool" && chunk.coll === "rag-tool", "tool kind collection");
  assert(chunk.links.toolCallId === "call-1" && chunk.links.runId === "run-3", "call linked");
  assert(chunk.text.includes("fs_read"), "call name in the unit");
  assert(chunk.text.includes("notes.txt"), "call arguments in the unit");
  assert(chunk.text.includes("hello from the file"), "result in the SAME unit");
  assert(chunk.meta?.success === true && chunk.meta?.durationMs === 12, "outcome recorded");
  assert(chunk.text.includes("round 2") || chunk.text.includes("round: 2"), "round recorded");
});

Deno.test("rag ingest: tool chunker records failures with an error kind", async () => {
  const chunk = await buildToolChunk({
    namespace: ns(),
    runId: "run-4",
    call: { name: "ws_check", arguments: { target: "app" } },
    result: { ok: false, text: "Error: timeout after 5000ms", ms: 5000, code: "TIMEOUT" },
  });
  assert(chunk !== null && chunk.meta?.success === false, "failure recorded");
  assert(chunk.meta?.errorKind === "TIMEOUT", `error kind recorded, got ${chunk.meta?.errorKind}`);
  assert(chunk.meta?.durationMs === 5000, "duration recorded");
  assert(chunk.text.includes("timeout"), "failure text kept in the unit");
});

Deno.test("rag ingest: secrets are scrubbed at index time, never stored raw", () => {
  const scrubbed = scrubSecrets(
    `api_key="sk-live-abcdef123456" and password: hunter2 and token=ghp_0123456789abcdef and Authorization: Bearer abc.def.ghi`,
  );
  assert(!scrubbed.includes("sk-live-abcdef123456"), "api key value gone");
  assert(!scrubbed.includes("hunter2"), "password value gone");
  assert(!scrubbed.includes("ghp_0123456789abcdef"), "token value gone");
  assert(!scrubbed.includes("abc.def.ghi"), "bearer value gone");
  assert(scrubbed.includes("[REDACTED]"), "redaction marker present");
  assert(scrubbed.includes("api_key"), "key NAME kept so the chunk stays readable");
});

Deno.test("rag ingest: sensitive-tool arguments are never indexed verbatim", async () => {
  const chunk = await buildToolChunk({
    namespace: ns(),
    runId: "run-5",
    call: {
      name: "set_api_key",
      arguments: { service: "openai", api_key: "sk-live-abcdef123456" },
    },
    result: { ok: true, text: "stored", ms: 3 },
  });
  assert(chunk !== null, "chunk built");
  assert(!chunk.text.includes("sk-live-abcdef123456"), "raw secret never in the chunk");
  assert(chunk.text.includes("set_api_key"), "tool name still present");
});

Deno.test("rag ingest: loop guard skips RAG tools entirely", async () => {
  const chunk = await buildToolChunk({
    namespace: ns(),
    runId: "run-6",
    call: { name: "rag_search", arguments: { query: "widgets" } },
    result: { ok: true, text: "Quantum widgets use entangled photonics.", ms: 40 },
  });
  assert(chunk === null, "rag_search results are RAG output and are never indexed");
  const indexed = await buildToolChunk({
    namespace: ns(),
    runId: "run-6",
    call: { name: "rag_index", arguments: { collection: "x" } },
    result: { ok: true, text: "indexed 3 chunks", ms: 40 },
  });
  assert(indexed === null, "rag_index results are never indexed either");
});

Deno.test("rag ingest: enqueue is synchronous, non-throwing, and never blocks", () => {
  const ingester = createRagIngester({ embed: stubEmbed });
  const before = ingester.stats().queued;
  // Deliberately malformed inputs: missing namespace, null messages, bad types.
  const r1 = ingester.ingestChatTurn({ namespace: "", runId: "x", messages: [] } as never);
  const r2 = ingester.ingestChatTurn(null as never);
  const r3 = ingester.ingestToolCall({ namespace: ns(), runId: "x" } as never);
  const r4 = ingester.ingestToolCall(undefined as never);
  assert(r1 === undefined && r2 === undefined && r3 === undefined && r4 === undefined, "enqueue returns void, not a promise");
  assert(ingester.stats().queued === before, "malformed input is dropped, never queued");
  assert(ingester.stats().dropped >= 4, "drops are counted");
  const started = performance.now();
  ingester.ingestChatTurn({
    namespace: ns(),
    runId: "run-7",
    messages: [{ role: "user", content: "hello" }],
  });
  assert(performance.now() - started < 100, "enqueue returns immediately");
  assert(ingester.stats().queued === before + 1, "well-formed input is queued synchronously");
  ingester.stop();
});

Deno.test("rag ingest: batcher embeds via the chain and writes per-kind collections", async () => {
  const namespace = ns();
  const ingester = createRagIngester({ embed: stubEmbed });
  ingester.ingestChatTurn({
    namespace,
    runId: "run-8",
    ownerHash: "beef",
    messages: [{ role: "user", content: "Unique chat sentence about zanzibar widgets." }],
  });
  ingester.ingestToolCall({
    namespace,
    runId: "run-8",
    call: { id: "c1", name: "fs_read", arguments: { path: "a.txt" } },
    result: { ok: true, text: "file contents here", ms: 5 },
  });
  const stats = await ingester.flush();
  assert(stats.indexed === 2, `two chunks indexed, got ${JSON.stringify(stats)}`);
  const chat = await listChunksScoped(ctxFor(namespace), "rag-chat", namespace);
  const tools = await listChunksScoped(ctxFor(namespace), "rag-tool", namespace);
  assert(chat.length === 1, "chat chunk in rag-chat");
  assert(tools.length === 1, "tool chunk in rag-tool");
  assert(chat[0].embed_model === "test-embed-384" && chat[0].dims === 384, "per-chunk embed model + dims recorded");
  assert(chat[0].scope?.namespace === namespace, "scope persisted with the chunk");
  assert(chat[0].links?.runId === "run-8", "links persisted");
  ingester.stop();
});

Deno.test("rag ingest: a search scoped to N never sees namespace M (scope enforcement)", async () => {
  const nsA = ns();
  const nsB = ns();
  const ingester = createRagIngester({ embed: stubEmbed });
  ingester.ingestChatTurn({
    namespace: nsA,
    runId: "run-9",
    messages: [{ role: "user", content: "Secret project alpha launch codeword." }],
  });
  await ingester.flush();
  const seenByA = await listChunksScoped(ctxFor(nsA), "rag-chat", nsA);
  const seenByB = await listChunksScoped(ctxFor(nsB), "rag-chat", nsB);
  assert(seenByA.length === 1, "owner namespace sees its chunk");
  assert(seenByB.length === 0, "another namespace sees nothing");
  // The scoped listing itself refuses a missing namespace.
  let threw = false;
  try {
    await listChunksScoped(ctxFor(nsA), "rag-chat", "");
  } catch {
    threw = true;
  }
  assert(threw, "scoped listing with no namespace is refused");
  // And a caller asking for A while holding B's context gets nothing, not A's data.
  const cross = await listChunksScoped(ctxFor(nsB), "rag-chat", nsA);
  assert(cross.length === 0, "context/namespace mismatch returns nothing");
  ingester.stop();
});

Deno.test("rag ingest: ceiling is checked before embedding; overflow is dropped, never partial", async () => {
  const namespace = ns();
  const ingester = createRagIngester({ embed: stubEmbed, maxChunksPerCollection: 3 });
  for (let i = 0; i < 5; i++) {
    ingester.ingestToolCall({
      namespace,
      runId: "run-10",
      call: { id: `t${i}`, name: "fs_read", arguments: { path: `file${i}.txt` } },
      result: { ok: true, text: `contents ${i}`, ms: 1 },
    });
  }
  const stats = await ingester.flush();
  assert(stats.indexed === 3, `only 3 fit the ceiling, got ${JSON.stringify(stats)}`);
  assert(stats.dropped >= 2, "overflow counted as dropped");
  const stored = await listChunksScoped(ctxFor(namespace), "rag-tool", namespace);
  assert(stored.length === 3, "collection holds exactly the ceiling");
  // A second flush of the same calls changes nothing: re-index is free.
  for (let i = 0; i < 5; i++) {
    ingester.ingestToolCall({
      namespace,
      runId: "run-10",
      call: { id: `t${i}`, name: "fs_read", arguments: { path: `file${i}.txt` } },
      result: { ok: true, text: `contents ${i}`, ms: 1 },
    });
  }
  const second = await ingester.flush();
  assert(second.indexed === 0, "no new chunks on re-index");
  assert(second.duplicatesSkipped >= 3, "re-index counted as duplicates skipped");
  const still = await listChunksScoped(ctxFor(namespace), "rag-tool", namespace);
  assert(still.length === 3, "collection unchanged by re-index");
  ingester.stop();
});

Deno.test("rag ingest: embedder failure never throws and never loses the queue contract", async () => {
  const namespace = ns();
  const failing: RagIngester = createRagIngester({
    embed: async () => {
      throw new Error("embedder down");
    },
  });
  failing.ingestChatTurn({
    namespace,
    runId: "run-11",
    messages: [{ role: "user", content: "Will this survive a dead embedder?" }],
  });
  const stats = await failing.flush();
  assert(stats.failed >= 1, `failure counted, got ${JSON.stringify(stats)}`);
  assert(stats.queued === 0, "failed batch leaves the queue drained, not stuck");
  const stored = await listChunksScoped(ctxFor(namespace), "rag-chat", namespace);
  assert(stored.length === 0, "nothing half-written on embedder failure");
  failing.stop();
});

Deno.test("rag ingest: module-level hooks are fire-and-forget for Packet 3", () => {
  // ingestChatTurn / ingestToolCall are the signatures Packet 3 wires into
  // checkpointTurn() and executeToolCalls(). They return void synchronously.
  const before = ragIngestStats().queued;
  const r1 = ingestChatTurn({
    namespace: ns(),
    runId: "run-12",
    messages: [{ role: "user", content: "hook check" }],
  });
  const r2 = ingestToolCall({
    namespace: ns(),
    runId: "run-12",
    call: { name: "fs_read", arguments: {} },
    result: { ok: true, text: "ok", ms: 1 },
  });
  assert(r1 === undefined && r2 === undefined, "hooks return void");
  assert(ragIngestStats().queued >= before, "hooks enqueue on the shared ingester");
});
