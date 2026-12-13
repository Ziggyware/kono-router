// Acceptance tests for hybrid fusion retrieval (Packet 2).
// Written BEFORE the implementation: these must FAIL until
// toolbox/rag-fusion.ts (and toolbox/rag-retrieval.ts) exist.
//
// Contract (RAG_CHANGE_MAP D4): BM25 + dense cosine fused by reciprocal
// rank fusion (k=60), re-ranked by score + recency + usage, with a REAL
// relevance threshold calibrated PER EMBEDDER. Below the threshold nothing
// is returned — this replaces the no-gate best-effort behavior that
// tests/rag_api_test.ts used to assert.
import {
  dedupScored,
  denseFloorFor,
  fuseAndRank,
  fusedScores,
  passesGate,
  rerankScore,
} from "../toolbox/rag-fusion.ts";
import { embed, quantize, dequantize, cosineI8 } from "../toolbox/vec.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
const approx = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) <= eps;

// --- per-embedder threshold calibration -------------------------------------

Deno.test("rag fusion: dense floor is calibrated per embedder, never one-size-fits-all", () => {
  // hash-384 cosines are near-zero by nature (measured: unrelated queries
  // peak at ~0.03, real paraphrases at 0.35+), so its floor sits at 0.10 —
  // above noise, far below signal.
  assert(denseFloorFor("hash-384") === 0.10, `hash floor ${denseFloorFor("hash-384")}`);
  // MiniLM / remote neural embedders separate unrelated (~0.0-0.2) from
  // paraphrase (~0.3+) higher up.
  assert(denseFloorFor("Xenova/all-MiniLM-L6-v2") === 0.20, "minilm floor");
  assert(denseFloorFor("text-embedding-3-small") === 0.20, "remote floor");
  assert(denseFloorFor("some-future-neural-model") === 0.20, "unknown model defaults to the neural floor, never the hash-loose one");
  assert(
    denseFloorFor("hash-384") < denseFloorFor("Xenova/all-MiniLM-L6-v2"),
    "a gate tuned on MiniLM scores must not be applied to hash-384",
  );
});

Deno.test("rag fusion: gate passes on lexical evidence or a dense cosine above the per-model floor", () => {
  // Lexical overlap is real evidence even when dense mismatches (-1).
  assert(passesGate({ lexical: 1.7, dense: -1 }, "hash-384") === true, "lexical passes despite dim mismatch");
  assert(passesGate({ lexical: 0.01, dense: -1 }, "hash-384") === true, "any BM25 > 0 passes");
  // Dense-only evidence is judged against the model's own floor.
  assert(passesGate({ lexical: 0, dense: 0.41 }, "hash-384") === true, "0.41 clears the hash floor (the 4d92d47 paraphrase case)");
  assert(passesGate({ lexical: 0, dense: 0.11 }, "hash-384") === true, "just above the hash floor passes");
  assert(passesGate({ lexical: 0, dense: 0.02 }, "hash-384") === false, "0.02 is hash noise, gated out");
  assert(passesGate({ lexical: 0, dense: 0 }, "hash-384") === false, "zero dense is gated out");
  assert(passesGate({ lexical: 0, dense: -1 }, "hash-384") === false, "dim mismatch with no lexical evidence is gated out, not silently zeroed");
  // Same cosine, different model: 0.15 is signal for hash, noise for MiniLM.
  assert(passesGate({ lexical: 0, dense: 0.15 }, "hash-384") === true, "0.15 clears hash floor");
  assert(passesGate({ lexical: 0, dense: 0.15 }, "Xenova/all-MiniLM-L6-v2") === false, "0.15 does not clear the MiniLM floor");
  assert(passesGate({ lexical: 0, dense: 0.25 }, "Xenova/all-MiniLM-L6-v2") === true, "0.25 clears the MiniLM floor");
  // Explicit override wins over calibration.
  assert(passesGate({ lexical: 0, dense: 0.05 }, "hash-384", 0.01) === true, "floor override lowers the gate");
  assert(passesGate({ lexical: 0, dense: 0.5 }, "hash-384", 0.9) === false, "floor override raises the gate");
});

// --- fusion ordering ---------------------------------------------------------

Deno.test("rag fusion: hybrid RRF preserves monotonic dense ordering among passing hits", () => {
  // The old no-gate unit case, now gated: lexical is all-zero, dense is
  // [0.02, 0.41, -0.3] under hash-384 — only the 0.41 paraphrase survives.
  const gated = fuseAndRank({
    lexical: [0, 0, 0],
    dense: [0.02, 0.41, -0.3],
    at: [1000, 1000, 1000],
    model: "hash-384",
    mode: "hybrid",
  });
  assert(gated.length === 1, `only the above-floor hit survives, got ${gated.length}`);
  assert(gated[0].index === 1, `survivor is the densest doc, got ${gated[0].index}`);
  assert(gated[0].dense === 0.41 && gated[0].lexical === 0, "scores carried on the hit");

  // Monotonic dense ordering: three passing paraphrases rank densest-first.
  const ordered = fuseAndRank({
    lexical: [0, 0, 0],
    dense: [0.5, 0.3, 0.15],
    at: [1000, 1000, 1000],
    model: "hash-384",
    mode: "hybrid",
  });
  assert(
    ordered.map((h) => h.index).join(",") === "0,1,2",
    `dense order preserved: ${ordered.map((h) => h.index).join(",")}`,
  );
  assert(ordered[0].score > ordered[1].score && ordered[1].score > ordered[2].score, "scores strictly decrease with dense cosine");
});

Deno.test("rag fusion: all-zero / below-floor evidence returns nothing, not best-effort", () => {
  const empty = fuseAndRank({
    lexical: [0, 0],
    dense: [0, 0],
    at: [1000, 1000],
    model: "hash-384",
    mode: "hybrid",
  });
  assert(empty.length === 0, "all-zero relevance returns zero hits under the gate");

  const noise = fuseAndRank({
    lexical: [0, 0, 0],
    dense: [0.02, 0.05, -0.3],
    at: [1000, 1000, 1000],
    model: "hash-384",
    mode: "hybrid",
  });
  assert(noise.length === 0, "sub-floor dense noise returns zero hits");

  // Same weak dense profile under a MiniLM floor is also gated.
  const neural = fuseAndRank({
    lexical: [0, 0],
    dense: [0.12, 0.18],
    at: [1000, 1000],
    model: "Xenova/all-MiniLM-L6-v2",
    mode: "hybrid",
  });
  assert(neural.length === 0, "0.12/0.18 do not clear the 0.20 MiniLM floor");
});

Deno.test("rag fusion: mode selection — bm25 ignores dense, vector ignores lexical", () => {
  const lexical = [0, 2.5, 0];
  const dense = [0.5, 0, 0];
  const bm25Only = fuseAndRank({ lexical, dense, at: [1000, 1000, 1000], model: "hash-384", mode: "bm25" });
  assert(bm25Only.map((h) => h.index).join(",") === "1", `bm25 returns only the lexical hit, got ${bm25Only.map((h) => h.index)}`);
  const vectorOnly = fuseAndRank({ lexical, dense, at: [1000, 1000, 1000], model: "hash-384", mode: "vector" });
  assert(vectorOnly.map((h) => h.index).join(",") === "0", `vector returns only the dense hit, got ${vectorOnly.map((h) => h.index)}`);
  const hybrid = fuseAndRank({ lexical, dense, at: [1000, 1000, 1000], model: "hash-384", mode: "hybrid" });
  assert(hybrid.length === 2, "hybrid returns both evidence kinds");
});

Deno.test("rag fusion: RRF puts a doc ranked by BOTH signals ahead of single-signal docs", () => {
  // Doc 0: lexical rank 1 + dense rank 1. Doc 1: lexical rank 0 only.
  // Doc 2: dense rank 0 only. RRF must rank the dual-evidence doc first.
  const fused = fusedScores([1.0, 5.0, 0], [0.4, 0, 0.5], "hybrid");
  assert(fused[0] > fused[1] && fused[0] > fused[2], `dual-evidence doc leads RRF: ${fused.map((s) => s.toFixed(3))}`);
});

// --- live hash-384 calibration ----------------------------------------------

Deno.test("rag fusion: live hash-384 calibration — noise stays below the floor, paraphrase clears it", () => {
  const notes = [
    "Notes on the famous iron landmark beside the Seine in the French capital, visited in spring with Marta.",
    "Quantum widget calibration procedures and flux capacitor maintenance logs.",
    "Sourdough starter care: feed daily with flour and water at room temperature.",
  ];
  const vecs = notes.map((n) => dequantize(quantize(embed(n))));
  const cosFor = (query: string) => {
    const q = dequantize(quantize(embed(query)));
    return vecs.map((v) => cosineI8(q, v));
  };
  const at = [1000, 1000, 1000];
  // Unrelated queries: max cosine measured ~0.03 — gated to zero hits.
  for (const q of ["Eiffel Tower Paris", "banana rocket surgery"]) {
    const dense = cosFor(q);
    assert(Math.max(...dense) < 0.10, `"${q}" max cosine ${Math.max(...dense).toFixed(4)} stays below the 0.10 hash floor`);
    const ranked = fuseAndRank({ lexical: [0, 0, 0], dense, at, model: "hash-384", mode: "hybrid" });
    assert(ranked.length === 0, `"${q}" returns zero hits under the gate`);
  }
  // Real paraphrase: "iron landmark Seine" shares meaning, cosine ~0.35.
  const para = cosFor("iron landmark Seine");
  assert(para[0] > 0.10, `paraphrase cosine ${para[0].toFixed(4)} clears the floor`);
  const ranked = fuseAndRank({ lexical: [0, 0, 0], dense: para, at, model: "hash-384", mode: "hybrid" });
  assert(ranked.length >= 1 && ranked[0].index === 0, "paraphrase query returns the Eiffel note first");
});

// --- re-rank: recency + usage -----------------------------------------------

Deno.test("rag fusion: re-rank rewards recency and usage without overturning relevance", () => {
  const now = 1_000_000_000;
  const fresh = rerankScore(0.9, now - 1000, now);
  const stale = rerankScore(0.9, now - 30 * 24 * 3600 * 1000, now);
  assert(fresh > stale, `fresh outranks stale at equal relevance (${fresh.toFixed(4)} > ${stale.toFixed(4)})`);
  const used = rerankScore(0.9, now - 1000, now, 10);
  const unused = rerankScore(0.9, now - 1000, now, 0);
  assert(used > unused, "usage nudges the score up");
  // Relevance still dominates: a much stronger stale hit beats a weak fresh one.
  assert(
    rerankScore(1.0, now - 30 * 24 * 3600 * 1000, now) > rerankScore(0.5, now, now),
    "relevance dominates recency",
  );
  // Near-tie: recency breaks it.
  const tie = fuseAndRank({
    lexical: [0, 0],
    dense: [0.5, 0.5],
    at: [now - 30 * 24 * 3600 * 1000, now],
    model: "hash-384",
    mode: "hybrid",
    now,
  });
  assert(tie.length === 2 && tie[0].index === 1, `recency breaks the dense tie toward the fresh doc, got ${tie.map((h) => h.index)}`);
});

// --- dedup -------------------------------------------------------------------

Deno.test("rag fusion: dedup across modes keeps the better score per content id", () => {
  const kept = dedupScored([
    { id: "a", score: 0.4 },
    { id: "b", score: 0.9 },
    { id: "a", score: 0.7 },
    { id: "c", score: 0.1 },
  ]);
  assert(kept.length === 3, `one duplicate removed, got ${kept.length}`);
  const a = kept.find((h) => h.id === "a");
  assert(a?.score === 0.7, "kept the better score for the duplicated id");
  assert(kept[0].id === "b", "best score still first");
});

// --- retrieval orchestrator --------------------------------------------------

import {
  matchesFilters,
  searchRagKinds,
  type RagSearchFilters,
} from "../toolbox/rag-retrieval.ts";
import { buildChunkDraft, type RagChunk } from "../toolbox/rag-schema.ts";
import { putRagChunk } from "../toolbox/rag.ts";
import type { ToolContext } from "../toolbox/types.ts";

const ns = () => `rag-fus-${crypto.randomUUID()}`;
const ctxFor = (namespace: string): ToolContext => ({
  signal: AbortSignal.timeout(30_000),
  now: Date.now(),
  deadlineMs: 30_000,
  locals: {},
  caps: { namespace },
});

/** Seed one fully-embedded chunk with real hash-384 vectors. */
async function seed(
  namespace: string,
  opts: {
    kind: RagChunk["kind"];
    text: string;
    links?: RagChunk["links"];
    meta?: RagChunk["meta"];
    at?: number;
    dims?: number;
    model?: string;
  },
): Promise<RagChunk> {
  const draft = await buildChunkDraft({
    kind: opts.kind,
    namespace,
    text: opts.text,
    doc: opts.links?.runId ?? opts.links?.filePath ?? "seed",
    source: `${opts.kind}:${opts.links?.filePath ?? opts.links?.toolCallId ?? "seed"}`,
    links: opts.links,
    meta: opts.meta,
    at: opts.at,
  });
  const dims = opts.dims ?? 384;
  const vec = dims === 384
    ? quantize(embed(opts.text))
    : quantize(new Float32Array(dims).fill(0.1));
  const chunk: RagChunk = {
    ...draft,
    vec,
    embed_model: opts.model ?? "hash-384",
    dims,
  };
  await putRagChunk(ctxFor(namespace), chunk);
  return chunk;
}

const hashEmbed = async (texts: string[]) => ({
  vectors: texts.map((t) => embed(t)),
  model: "hash-384",
});

Deno.test("rag retrieval: metadata filters answer 'fs_write failures last week' by metadata, not luck", async () => {
  const namespace = ns();
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 3600 * 1000;
  await seed(namespace, {
    kind: "tool",
    text: "tool fs_write\nargs: {\"path\": \"notes.txt\"}\nresult (failed, 12ms, TIMEOUT):\nError: timeout writing notes.txt",
    links: { runId: "run-a", toolCallId: "call-fail" },
    meta: { tool: "fs_write", success: false, durationMs: 12, errorKind: "TIMEOUT" },
    at: now - 1000,
  });
  await seed(namespace, {
    kind: "tool",
    text: "tool fs_write\nargs: {\"path\": \"notes.txt\"}\nresult (ok, 4ms):\nWrote notes.txt",
    links: { runId: "run-a", toolCallId: "call-ok" },
    meta: { tool: "fs_write", success: true, durationMs: 4 },
    at: now - 2000,
  });
  await seed(namespace, {
    kind: "tool",
    text: "tool fs_read\nargs: {\"path\": \"notes.txt\"}\nresult (failed, 9ms, NOT_FOUND):\nError: not found",
    links: { runId: "run-a", toolCallId: "call-read" },
    meta: { tool: "fs_read", success: false, durationMs: 9, errorKind: "NOT_FOUND" },
    at: now - 3000,
  });
  await seed(namespace, {
    kind: "tool",
    text: "tool fs_write\nargs: {\"path\": \"old.txt\"}\nresult (failed, 12ms, TIMEOUT):\nError: timeout writing old.txt",
    links: { runId: "run-old", toolCallId: "call-old" },
    meta: { tool: "fs_write", success: false, durationMs: 12, errorKind: "TIMEOUT" },
    at: now - 30 * 24 * 3600 * 1000,
  });

  const ctx = ctxFor(namespace);
  const base = { query: "fs_write failures", namespace, embed: hashEmbed };
  const failures = await searchRagKinds(ctx, {
    ...base,
    filters: { toolName: "fs_write", success: false } satisfies RagSearchFilters,
  });
  assert(failures.hits.length === 2, `both fs_write failures, got ${failures.hits.length}`);
  assert(failures.hits.every((h) => h.meta?.success === false), "every hit is a failure");

  const lastWeek = await searchRagKinds(ctx, {
    ...base,
    filters: { toolName: "fs_write", success: false, from: weekAgo } satisfies RagSearchFilters,
  });
  assert(lastWeek.hits.length === 1, `last-week filter drops the 30-day-old failure, got ${lastWeek.hits.length}`);
  assert(lastWeek.hits[0].links?.toolCallId === "call-fail", "the recent failure survives");

  const timeouts = await searchRagKinds(ctx, {
    ...base,
    filters: { errorKind: "TIMEOUT" } satisfies RagSearchFilters,
  });
  assert(timeouts.hits.length === 2, `errorKind filter, got ${timeouts.hits.length}`);

  const byKind = await searchRagKinds(ctx, { ...base, kinds: ["chat"] });
  assert(byKind.hits.length === 0, "kind filter excludes tool chunks");
});

Deno.test("rag retrieval: metadata filters match on conversation, file, symbol and time range (pure)", async () => {
  const chunk = await buildChunkDraft({
    kind: "code",
    namespace: ns(),
    text: "symbol fuseAndRank toolbox/rag-fusion.ts",
    links: { filePath: "toolbox/rag-fusion.ts", symbol: "fuseAndRank", lineStart: 10, lineEnd: 40, conversationId: "conv-9" },
    meta: { signature: "fuseAndRank()" },
    at: 5000,
  });
  const f = (filters: RagSearchFilters) => matchesFilters(chunk, filters);
  assert(f({ conversationId: "conv-9" }) === true, "conversation matches");
  assert(f({ conversationId: "conv-8" }) === false, "other conversation excluded");
  assert(f({ filePath: "toolbox/rag-fusion.ts" }) === true, "file matches");
  assert(f({ filePath: "toolbox/" }) === true, "directory prefix matches");
  assert(f({ filePath: "toolbox/rag.ts" }) === false, "other file excluded");
  assert(f({ symbol: "fuseAndRank" }) === true, "symbol matches");
  assert(f({ symbol: "rrf" }) === false, "other symbol excluded");
  assert(f({ from: 4000, to: 6000 }) === true, "time range contains the chunk");
  assert(f({ from: 6000 }) === false, "chunk predates from");
  assert(f({ to: 4000 }) === false, "chunk postdates to");
  assert(f({}) === true, "empty filters match everything");
  const bak = await buildChunkDraft({
    kind: "code",
    namespace: ns(),
    text: "symbol fuseAndRank toolbox/rag.ts.bak",
    links: { filePath: "toolbox/rag.ts.bak", symbol: "fuseAndRank", lineStart: 1, lineEnd: 2 },
    at: 5000,
  });
  assert(matchesFilters(bak, { filePath: "toolbox/rag.ts" }) === false, "file filter must not match a .bak sibling");
});

Deno.test("rag retrieval: one ranked list across kinds, with score on every hit", async () => {
  const namespace = ns();
  await seed(namespace, {
    kind: "chat",
    text: "user: how does reciprocal rank fusion combine bm25 and dense retrieval",
    links: { runId: "run-1", conversationId: "conv-1", messageId: "run-1:m0" },
    at: Date.now(),
  });
  await seed(namespace, {
    kind: "tool",
    text: "tool rag_search\nargs: {\"query\": \"reciprocal rank fusion\"}\nresult (ok, 3ms):\nfound fusion hits",
    links: { runId: "run-1", toolCallId: "call-1" },
    meta: { tool: "rag_search", success: true, durationMs: 3 },
    at: Date.now(),
  });
  const res = await searchRagKinds(ctxFor(namespace), {
    query: "reciprocal rank fusion",
    namespace,
    embed: hashEmbed,
  });
  assert(res.hits.length >= 2, `both kinds in one list, got ${res.hits.length}`);
  assert(res.hits.every((h) => typeof h.score === "number" && h.score > 0), "every hit carries a score");
  assert(res.hits[0].score >= res.hits[res.hits.length - 1].score, "list is ranked best-first");
  assert(typeof res.embed_model === "string" && res.embed_model.length > 0, "embed model reported");
  assert(typeof res.took_ms === "number", "took_ms reported");
  assert(Array.isArray(res.citations) && res.citations.length === res.hits.length, "one citation per hit");
  assert(res.hits.every((h) => typeof h.source === "string" && typeof h.text === "string" && h.text.length > 0), "dashboard shape: source + text on every hit");
  assert(res.gated === true, "result is marked gated");
});

Deno.test("rag retrieval: linked expansion carries call+result context, code context, and chat neighbors", async () => {
  const namespace = ns();
  await seed(namespace, {
    kind: "tool",
    text: "tool fs_write\nargs: {\"path\": \"a.txt\"}\nresult (failed, 7ms):\nboom",
    links: { runId: "run-2", toolCallId: "call-9", conversationId: "conv-2" },
    meta: { tool: "fs_write", success: false, durationMs: 7 },
    at: Date.now(),
  });
  await seed(namespace, {
    kind: "code",
    text: "symbol fuseAndRank (function) — toolbox/rag-fusion.ts:10-40\nexport function fuseAndRank() {}\ncallers: searchRagKinds",
    links: { filePath: "toolbox/rag-fusion.ts", symbol: "fuseAndRank", lineStart: 10, lineEnd: 40 },
    meta: { signature: "export function fuseAndRank()", callers: ["searchRagKinds"], callees: ["rrf"] },
    at: Date.now(),
  });
  await seed(namespace, {
    kind: "chat",
    text: "user: what does fuseAndRank do",
    links: { runId: "run-2", conversationId: "conv-2", messageId: "run-2:m1", prevMessageId: "run-2:m0", nextMessageId: "run-2:m2" },
    at: Date.now(),
  });
  const res = await searchRagKinds(ctxFor(namespace), {
    query: "fuseAndRank fs_write",
    namespace,
    embed: hashEmbed,
  });
  const tool = res.hits.find((h) => h.kind === "tool");
  assert(tool !== undefined, "tool hit present");
  assert(tool.expanded?.tool === "fs_write", "tool expansion names the tool");
  assert(tool.expanded?.success === false && tool.expanded?.durationMs === 7, "tool expansion carries the outcome");
  assert(tool.expanded?.toolCallId === "call-9", "tool expansion carries the call id");
  assert(tool.text.includes("boom"), "tool hit text still carries the result (D3)");
  const code = res.hits.find((h) => h.kind === "code");
  assert(code !== undefined, "code hit present");
  assert(code.expanded?.filePath === "toolbox/rag-fusion.ts", "code expansion carries the file");
  assert(Array.isArray(code.expanded?.callers) && code.expanded?.callers.includes("searchRagKinds"), "code expansion carries callers where known");
  const chat = res.hits.find((h) => h.kind === "chat");
  assert(chat !== undefined, "chat hit present");
  assert(chat.expanded?.prevMessageId === "run-2:m0" && chat.expanded?.nextMessageId === "run-2:m2", "chat expansion carries neighbor links");
});

Deno.test("rag retrieval: dimension mismatch is handled explicitly — lexical still works, dense-only is gated", async () => {
  const namespace = ns();
  // A 512-dim code-index-style chunk: same words, wrong dims for a 384 query.
  await seed(namespace, {
    kind: "code",
    text: "symbol plasmaConduit toolbox/warp.ts\nexport function plasmaConduit() { return 'warp coil'; }",
    links: { filePath: "toolbox/warp.ts", symbol: "plasmaConduit", lineStart: 1, lineEnd: 3 },
    meta: { signature: "export function plasmaConduit()" },
    dims: 512,
    model: "code-index-512",
    at: Date.now(),
  });
  const lexical = await searchRagKinds(ctxFor(namespace), {
    query: "plasmaConduit warp coil",
    namespace,
    embed: hashEmbed,
  });
  assert(lexical.hits.length === 1, `lexical overlap rescues the mismatched-dim chunk, got ${lexical.hits.length}`);
  assert(lexical.hits[0].similarity === -1, "mismatch is reported as similarity -1, not a bogus cosine");
  // Dense-only paraphrase against the mismatched chunk: no lexical overlap,
  // no usable dense signal — gated to zero, not silently ranked.
  const denseOnly = await searchRagKinds(ctxFor(namespace), {
    query: "antimatter injector manifold",
    namespace,
    embed: hashEmbed,
  });
  assert(denseOnly.hits.length === 0, `dense-only query against a mismatched chunk returns nothing, got ${denseOnly.hits.length}`);
});

Deno.test("rag retrieval: hits pack into the character budget, best-first", async () => {
  const namespace = ns();
  for (let i = 0; i < 3; i++) {
    await seed(namespace, {
      kind: "chat",
      text: `user: budget packing test words number ${i} ` + "budget packing test words ".repeat(80),
      links: { runId: `run-b${i}`, conversationId: "conv-b", messageId: `run-b${i}:m0` },
      at: Date.now(),
    });
  }
  const tight = await searchRagKinds(ctxFor(namespace), {
    query: "budget packing test words",
    namespace,
    embed: hashEmbed,
    budgetChars: 1000,
  });
  assert(tight.hits.length === 1, `tight budget returns one packed hit, got ${tight.hits.length}`);
  assert(tight.used_chars <= 1000, `used chars within budget: ${tight.used_chars}`);
  assert(tight.hits[0].text.length <= 1000, "hit text truncated to the budget");
  assert(tight.budget_chars === 1000, "budget echoed");
  const roomy = await searchRagKinds(ctxFor(namespace), {
    query: "budget packing test words",
    namespace,
    embed: hashEmbed,
  });
  assert(roomy.hits.length === 3, `default budget returns all three hits, got ${roomy.hits.length}`);
  assert(roomy.used_chars <= 6000, `default budget respected: ${roomy.used_chars}`);
});

Deno.test("rag retrieval: below-threshold queries return zero hits; the gate is per embedder, not global", async () => {
  const namespace = ns();
  await seed(namespace, {
    kind: "chat",
    text: "user: Notes on the famous iron landmark beside the Seine in the French capital",
    links: { runId: "run-3", conversationId: "conv-3", messageId: "run-3:m0" },
    at: Date.now(),
  });
  const gated = await searchRagKinds(ctxFor(namespace), {
    query: "Eiffel Tower Paris",
    namespace,
    embed: hashEmbed,
  });
  assert(gated.hits.length === 0, `paraphrase with zero hash signal returns nothing, got ${gated.hits.length}`);
  assert(gated.returned === 0 && gated.scanned_chunks >= 1, "scan happened, gate removed everything");
  const found = await searchRagKinds(ctxFor(namespace), {
    query: "iron landmark Seine",
    namespace,
    embed: hashEmbed,
  });
  assert(found.hits.length >= 1, "the same note is found by a query with real signal");
});
