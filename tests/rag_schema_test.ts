// Acceptance tests for the multi-signal RAG index schema (Packet 1).
// Written BEFORE the implementation: these must FAIL until
// toolbox/rag-schema.ts exists and satisfies them.
import {
  assertRagChunk,
  buildChunkDraft,
  chunkIdFor,
  collectionForKind,
  isCompleteCodeChunk,
  isCompleteToolChunk,
  isRagSourced,
  isValidRagChunk,
  RAG_KIND_COLLECTIONS,
  scopeKey,
  validateScope,
  type RagChunk,
} from "../toolbox/rag-schema.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
function assertThrows(fn: () => unknown, msg = "expected throw"): void {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  assert(threw, msg);
}

const baseChunk = (): RagChunk => ({
  id: "c1",
  coll: "rag-chat",
  doc: "run-1",
  source: "chat:run-1",
  ord: 0,
  text: "user: hello world",
  vec: "",
  hash: "c1",
  at: 1_700_000_000_000,
  kind: "chat",
  scope: { namespace: "ns-1", ownerHash: "deadbeef" },
  links: { runId: "run-1", messageId: "run-1:m0" },
  embed_model: "hash-384",
  dims: 384,
});

Deno.test("rag schema: one collection per kind under the namespace; default untouched", () => {
  assert(collectionForKind("chat") === "rag-chat", "chat");
  assert(collectionForKind("tool") === "rag-tool", "tool");
  assert(collectionForKind("code") === "rag-code", "code");
  assert(collectionForKind("doc") === "rag-docs", "doc");
  assert(collectionForKind("trace") === "rag-trace", "trace");
  assert(collectionForKind("eval") === "rag-eval", "eval");
  const names = Object.values(RAG_KIND_COLLECTIONS);
  assert(names.length === 6, `six kind collections, got ${names.length}`);
  assert(!names.includes("default"), "default collection is not a kind collection");
  assert(new Set(names).size === 6, "kind collections are distinct");
});

Deno.test("rag schema: scope requires a namespace; ownerHash is audit-only", () => {
  assertThrows(() => validateScope(undefined), "undefined scope refused");
  assertThrows(() => validateScope({} as never), "empty scope refused");
  assertThrows(() => validateScope({ namespace: "" }), "empty namespace refused");
  assertThrows(() => validateScope({ namespace: "   " }), "blank namespace refused");
  assertThrows(() => validateScope({ namespace: 42 } as never), "non-string namespace refused");
  validateScope({ namespace: "ns-1" });
  validateScope({ namespace: "ns-1", ownerHash: "deadbeef" });
  // ownerHash is recorded for audit, never a key: two scopes with the same
  // namespace but different ownerHash are the same scope.
  assert(scopeKey({ namespace: "ns-1" }) === scopeKey({ namespace: "ns-1", ownerHash: "other" }), "ownerHash does not change scope identity");
  assert(scopeKey({ namespace: "ns-1" }) !== scopeKey({ namespace: "ns-2" }), "different namespace, different scope");
});

Deno.test("rag schema: a stored chunk is invalid without kind, scope, embed info, or text", () => {
  assert(isValidRagChunk(baseChunk()), "complete chunk is valid");
  assert(!isValidRagChunk({ ...baseChunk(), kind: undefined } as never), "kind required");
  assert(!isValidRagChunk({ ...baseChunk(), scope: undefined } as never), "scope required");
  assert(
    !isValidRagChunk({ ...baseChunk(), scope: { namespace: "" } }),
    "scope namespace required",
  );
  assert(!isValidRagChunk({ ...baseChunk(), embed_model: "" }), "embed_model required");
  assert(!isValidRagChunk({ ...baseChunk(), dims: 0 }), "dims required");
  assert(!isValidRagChunk({ ...baseChunk(), dims: -1 }), "dims must be positive");
  assert(!isValidRagChunk({ ...baseChunk(), text: "   " }), "non-empty text required");
  assert(!isValidRagChunk({ ...baseChunk(), coll: "" }), "collection required");
  assertThrows(() => assertRagChunk({ ...baseChunk(), text: "" }), "assert throws on bad chunk");
});

Deno.test("rag schema: chunk ids are content-addressed and context-sensitive", async () => {
  const a = await chunkIdFor({ kind: "chat", text: "hello", links: { runId: "r1", messageId: "m0" } });
  const b = await chunkIdFor({ kind: "chat", text: "hello", links: { runId: "r1", messageId: "m0" } });
  assert(a === b, "identical chunk content has an identical id (re-index is free)");
  const otherRun = await chunkIdFor({ kind: "chat", text: "hello", links: { runId: "r2", messageId: "m0" } });
  assert(otherRun !== a, "same text in another run is a different chunk (links survive)");
  const otherText = await chunkIdFor({ kind: "chat", text: "goodbye", links: { runId: "r1", messageId: "m0" } });
  assert(otherText !== a, "different text is a different chunk");
  assert(a.length > 0 && !a.includes(" "), "id is a compact token");
});

Deno.test("rag schema: buildChunkDraft refuses a missing namespace before any work", async () => {
  let threw = false;
  try {
    await buildChunkDraft({ kind: "chat", namespace: "", text: "hello" });
  } catch {
    threw = true;
  }
  assert(threw, "draft without namespace is refused");
  const draft = await buildChunkDraft({
    kind: "chat",
    namespace: "ns-1",
    ownerHash: "deadbeef",
    text: "user: hello",
    doc: "run-1",
    source: "chat:run-1",
    links: { runId: "run-1", messageId: "run-1:m0" },
  });
  assert(draft.kind === "chat" && draft.coll === "rag-chat", "draft lands in its kind collection");
  assert(draft.scope.namespace === "ns-1" && draft.scope.ownerHash === "deadbeef", "scope recorded");
  assert(draft.embed_model === "pending" && draft.dims === 0, "embed info is pending until the batcher embeds");
  assert(draft.id.length > 0 && draft.text === "user: hello", "draft is content-addressed");
});

Deno.test("rag schema: a code chunk is complete only with signature + file + line range", () => {
  const code = {
    ...baseChunk(),
    kind: "code" as const,
    coll: "rag-code",
    text: "function add(a, b) { return a + b; }",
    links: { filePath: "src/math.ts", symbol: "add", lineStart: 10, lineEnd: 12 },
    meta: { signature: "function add(a: number, b: number): number", docstring: "Adds two numbers." },
  };
  assert(isCompleteCodeChunk(code), "full code chunk is complete");
  assert(!isCompleteCodeChunk({ ...code, meta: {} }), "signature required");
  assert(!isCompleteCodeChunk({ ...code, links: { filePath: "src/math.ts" } }), "line range required");
  assert(!isCompleteCodeChunk({ ...code, kind: "chat" }), "kind must be code");
});

Deno.test("rag schema: a tool chunk is complete only with call + result + outcome", () => {
  const tool = {
    ...baseChunk(),
    kind: "tool" as const,
    coll: "rag-tool",
    text: "tool fs_read (round 1)\nargs: {\"path\": \"a.txt\"}\nresult (ok, 12ms):\nhello",
    links: { runId: "run-1", toolCallId: "call-1" },
    meta: { success: true, durationMs: 12 },
  };
  assert(isCompleteToolChunk(tool), "full tool chunk is complete");
  assert(!isCompleteToolChunk({ ...tool, meta: {} }), "outcome (success) required");
  assert(!isCompleteToolChunk({ ...tool, meta: { success: true } }), "duration required");
  assert(!isCompleteToolChunk({ ...tool, kind: "chat" }), "kind must be tool");
});

Deno.test("rag schema: loop guard recognises RAG output by origin and by marker", () => {
  assert(isRagSourced({ origin: "rag" }), "origin rag is RAG output");
  assert(isRagSourced({ origin: "rag_search" }), "rag_search origin is RAG output");
  assert(
    isRagSourced({ text: "[Local RAG context — workspace abc123 · 4 files indexed · query=\"x\"]\nfoo" }),
    "injected RAG context block is RAG output",
  );
  assert(isRagSourced({ text: "plain user text about widgets" }) === false, "plain text is not RAG output");
  assert(isRagSourced({ origin: "chat", text: "hello" }) === false, "chat origin is not RAG output");
});
