// deno-lint-ignore-file no-explicit-any
/**
 * Toolbox tests — 4. Memory and retrieval: consolidation, hybrid recall,
 * graph and forgetting, RAG, and vector embeddings. No network.
 *
 * Split from tests/tools_test.ts (Packet 3, cleanup-round-1).
 *
 * Run: deno test --unstable-kv -A tests/
 */
import {
  autoToolsForClass,
  DEFAULT_AUTO_TOOLS,
  emptyToolSkill,
  executeTool,
  executeToolCalls,
  extractJsonCandidate,
  getTool,
  listTools,
  mergeToolDeclarations,
  normalizeToolCalls,
  normalizeToolName,
  observeToolSkill,
  observeTupleToolStats,
  parseTextToolCalls,
  parseToolArguments,
  partitionToolCalls,
  registerTool,
  repairJsonText,
  resolveAutoToolNames,
  resolveTool,
  skillSummary,
  type ToolExecution,
  type ToolExecutionErr,
  type ToolExecutionOk,
  toolPreamble,
  toolRoutingBonus,
  type ToolSkillRecord,
  toStrictSchema,
  toToolSpecs,
  tupleToolCompetence,
  unregisterTool,
  validateJson,
} from "../tools.ts";
import { bytesToBase64, utf8 } from "../toolbox/util.ts";
import {
  bm25,
  chunkText,
  cosineI8,
  dequantize,
  embed,
  quantize,
  rankOf,
  rrf,
} from "../toolbox/vec.ts";
import { isPrivateProbe } from "../toolbox/web.ts";
import { stubFetch } from "./web_stub.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function fail(exec: ToolExecution): ToolExecutionErr {
  assert(
    !exec.ok,
    `expected a failure, got ${JSON.stringify(exec).slice(0, 300)}`,
  );
  return exec as ToolExecutionErr;
}
const near = (a: number, b: number, tol = 1e-6, msg = "") =>
  assert(Math.abs(a - b) <= tol, `${msg} expected ~${b}, got ${a}`);

async function run(
  name: string,
  args: unknown,
  opts: { namespace?: string; fetch?: typeof fetch } = {},
): Promise<any> {
  const exec = await executeTool(
    name,
    args,
    opts.namespace || opts.fetch
      ? { caps: { namespace: opts.namespace, fetch: opts.fetch } }
      : {},
  );
  if (!exec.ok) {
    throw new Error(
      `${name} failed: ${exec.code} ${exec.error} ${
        JSON.stringify(exec.issues ?? []).slice(0, 300)
      }`,
    );
  }
  return (exec as ToolExecutionOk).result;
}

// ---------------------------------------------------------------------------
// 4. Memory and retrieval
// ---------------------------------------------------------------------------

Deno.test("memory: consolidation, hybrid recall, graph and forgetting", async () => {
  const ns = "mem-test";
  const first = await run("memory_write", {
    text: "The user prefers TypeScript and brutalist minimalism.",
    tags: ["user"],
    importance: 0.8,
  }, { namespace: ns });
  const merged = await run("memory_write", {
    text: "The user prefers TypeScript and brutalist minimal design.",
    tags: ["preference"],
  }, { namespace: ns });
  assert(
    merged.consolidated === true && merged.id === first.id,
    `near-duplicate must consolidate: ${JSON.stringify(merged)}`,
  );
  const other = await run("memory_write", {
    text: "Deploys happen on Fridays at 16:00 UTC.",
    tags: ["ops"],
    importance: 0.6,
  }, { namespace: ns });
  assert(other.consolidated === false, "a different fact is not merged");

  const recalled = await run("memory_recall", {
    query: "when do we deploy?",
    k: 5,
  }, { namespace: ns });
  assert(
    recalled.returned >= 1 &&
      recalled.memories.some((m: any) => m.text.includes("Fridays")),
    `recall ${JSON.stringify(recalled).slice(0, 300)}`,
  );
  const reinforced = recalled.memories.find((m: any) =>
    m.text.includes("Fridays")
  );
  assert(reinforced.uses >= 1, "recall reinforces usage");

  const linked = await run("memory_graph", {
    op: "link",
    from: first.id,
    to: other.id,
    rel: "context",
  }, { namespace: ns });
  assert(linked.links === 1, "link");
  const expanded = await run("memory_recall", {
    query: "TypeScript",
    k: 1,
    expand: true,
  }, { namespace: ns });
  assert(
    expanded.memories.some((m: any) => m.id === other.id && m.linked === true),
    "expand follows linked memories without breaking reinforcement",
  );
  const neighbors = await run("memory_graph", {
    op: "neighbors",
    from: first.id,
  }, { namespace: ns });
  assert(
    neighbors.nodes.length === 2 && neighbors.edges.length === 1,
    `neighbors ${JSON.stringify(neighbors)}`,
  );
  assert(
    (await run("memory_graph", { op: "path", from: first.id, to: other.id }, {
      namespace: ns,
    })).found === true,
    "path",
  );

  const stats = await run("memory_graph", { op: "stats" }, { namespace: ns });
  assert(
    stats.memories === 2 && stats.edges === 1,
    `stats ${JSON.stringify(stats)}`,
  );
  assert(
    (await run("memory_forget", { tag: "ops" }, { namespace: ns })).deleted ===
      1,
    "forget by tag",
  );
  assert(
    (await run("memory_recall", { query: "deploy" }, { namespace: ns }))
      .total === 1,
    "forgotten memory is gone",
  );

  const isolated = await run("memory_recall", { query: "TypeScript" }, {
    namespace: "mem-other",
  });
  assert(isolated.total === 0, "tenants cannot see each other's memory");
});

Deno.test("rag: default collection, content-addressed indexing, retrieval and safe replacement", async () => {
  const ns = `rag-test-${crypto.randomUUID()}`;
  const handbook =
    "The router caches embeddings by content hash. Retrieval fuses BM25 and dense vectors with reciprocal rank fusion. "
      .repeat(6);
  const notes =
    "Clipboard slots are versioned and support undo. Tasks are a small state machine with priorities. "
      .repeat(6);
  const indexing = await run("rag_index", {
    docs: [{ id: "h", source: "handbook", text: handbook }, {
      id: "n",
      source: "notes",
      text: notes,
    }],
  }, { namespace: ns });
  assert(
    indexing.collection === "default" && indexing.chunks_added >= 2 &&
      indexing.documents.length === 2,
    `implicit default index ${JSON.stringify(indexing)}`,
  );

  // Identical text is free the second time.
  const again = await run("rag_index", {
    docs: [{ id: "h", source: "handbook", text: handbook }],
  }, { namespace: ns });
  assert(
    again.chunks_added === 0 && again.duplicates_skipped >= 1,
    `dedupe ${JSON.stringify(again)}`,
  );

  const hits = await run("rag_search", {
    query: "rank fusion of vectors",
    k: 4,
  }, { namespace: ns });
  assert(
    hits.collection === "default" && hits.returned >= 1 &&
      hits.hits[0].source === "handbook",
    `implicit default search ${JSON.stringify(hits).slice(0, 400)}`,
  );
  assert(hits.citations[0].startsWith("handbook#"), "citation shape");
  assert(
    typeof hits.hits[0].text === "string" && hits.hits[0].text.length > 0,
    "passages are returned",
  );

  const bm25Only = await run("rag_search", {
    collection: "default",
    query: "clipboard",
    mode: "bm25",
  }, { namespace: ns });
  assert(
    bm25Only.hits[0].source === "notes",
    `bm25 ${JSON.stringify(bm25Only.hits[0])}`,
  );

  const collections = await run("rag_collections", {}, { namespace: ns });
  assert(
    collections.count === 1 && collections.collections[0].name === "default",
    "default collection is listed",
  );
  const detail = await run("rag_collections", { collection: "default" }, {
    namespace: ns,
  });
  assert(
    detail.documents.length === 2,
    `detail ${JSON.stringify(detail.documents)}`,
  );

  const replacementText = "only this document exists now. ".repeat(10);
  const replaced = await run("rag_index", {
    replace: true,
    docs: [{ id: "one", source: "solo", text: replacementText }],
  }, { namespace: ns });
  assert(
    replaced.collection === "default" && replaced.collection_chunks === 1,
    `replace ${JSON.stringify(replaced)}`,
  );
  assert(
    replaced.collection_chars === replacementText.trim().length,
    `replacement stats reset: ${JSON.stringify(replaced)}`,
  );

  const failedReplace = await executeTool("rag_index", {
    replace: true,
    urls: ["https://example.test/missing"],
  }, {
    caps: {
      namespace: ns,
      fetch: stubFetch(() =>
        new Response("not found", {
          status: 404,
          headers: { "content-type": "text/plain" },
        })
      ),
    },
  });
  assert(
    !failedReplace.ok && /HTTP 404/.test(failedReplace.error),
    "an HTTP error page is not ingested",
  );
  const survivesFailure = await run("rag_search", {
    query: "only this document exists now",
  }, { namespace: ns });
  assert(
    survivesFailure.returned === 1 && survivesFailure.hits[0].source === "solo",
    "failed replace preserves the old index",
  );

  const paragraphs = chunkText("para one\n\npara two\n\npara three", 20, 5);
  assert(
    paragraphs.length >= 2 && paragraphs.every((c) => c.length <= 20),
    `chunk size bound ${JSON.stringify(paragraphs)}`,
  );
  const long = "0123456789".repeat(10);
  const overlapped = chunkText(long, 40, 10);
  assert(
    overlapped.length === 3 && overlapped.every((c) => c.length <= 40),
    `long chunking ${JSON.stringify(overlapped)}`,
  );
  for (let i = 1; i < overlapped.length; i++) {
    assert(
      overlapped[i - 1].slice(-10) === overlapped[i].slice(0, 10),
      "long chunks retain the requested overlap",
    );
  }
  const clamped = chunkText(long, 40, 80);
  assert(
    clamped.every((c) => c.length <= 40) && clamped.length <= 5,
    "overlap cannot exceed half the chunk size",
  );
});

Deno.test("vector: deterministic embeddings, int8 compression and hybrid primitives", async () => {
  const a = embed("The user prefers TypeScript.");
  const b = embed("The user prefers TypeScript.");
  const c = embed("Invoice 42 was paid.");
  assert(
    a.length === 384 && a.every((v, i) => v === b[i]),
    "deterministic, 384-d",
  );
  assert(
    cosineI8(dequantize(quantize(a)), dequantize(quantize(a))) > 0.999,
    "quantisation preserves self-similarity",
  );
  const approx = cosineI8(
    dequantize(quantize(a)),
    dequantize(quantize(embed("The user prefers TypeScript and tests."))),
  );
  assert(approx > 0.5 && approx < 1, `near-duplicate cosine ${approx}`);
  assert(
    cosineI8(dequantize(quantize(a)), dequantize(quantize(c))) < approx,
    "unrelated text scores lower",
  );

  // BM25 ranks the matching doc first and RRF fuses two rankings.
  const docs = [{ text: "alpha beta gamma" }, { text: "delta epsilon" }, {
    text: "alpha alpha",
  }];
  const scores = bm25("alpha", docs);
  assert(rankOf(scores)[0] === 2, `bm25 ${JSON.stringify(scores)}`);
  const fused = rrf([[0, 1], [1, 0]]);
  assert(fused[0] === fused[1], "symmetric fusion");

  const tool = await run("embed", {
    text: "retrieval augmented generation",
    compare_to: ["RAG retrieval augmented generation", "banana"],
  });
  assert(
    tool.dims === 384 && tool.similarities.length === 2,
    `embed tool ${JSON.stringify(tool).slice(0, 300)}`,
  );
  assert(
    tool.similarities[0].cosine > tool.similarities[1].cosine,
    "similarity ordering",
  );
  const int8 = await run("embed", { text: "abc", format: "int8" });
  assert(
    typeof int8.vectors[0] === "string" && int8.vectors[0].length > 100,
    "int8 output is compact",
  );
});
