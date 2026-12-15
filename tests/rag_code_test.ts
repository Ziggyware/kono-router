// Acceptance tests for code + docs ingestion (Packet 2).
// Written BEFORE the implementation: these must FAIL until
// toolbox/rag-code.ts exists.
//
// Contract (RAG_CHANGE_MAP D2/D3): code chunks carry signature + docstring
// + file path + line range + symbol links (callers/callees where known);
// doc chunks carry source path + section. Code comes from the CODE_INDEX
// data (code-index/types.ts CodeIndexData, 512-dim, NEVER mixed into the
// 384-dim RAG collections — code is re-embedded at the RAG chain's dims)
// plus live workspace-VFS reads, re-indexed incrementally by workspaceSig
// (only changed files are re-embedded). Ingestion reuses the Packet 1
// queue/batcher (createRagIngester); it does not build a second path.
import {
  buildCodeChunk,
  buildCodeChunksFromIndex,
  buildDocChunks,
  extractSymbolsFromSource,
  indexRepoCodeFromIndex,
  indexWorkspaceCode,
  indexWorkspaceDocs,
  splitDocSections,
} from "../toolbox/rag-code.ts";
import { isCompleteCodeChunk } from "../toolbox/rag-schema.ts";
import { listChunksScoped } from "../toolbox/rag.ts";
import { store } from "../toolbox/store.ts";
import { putFile } from "../toolbox/files/store.ts";
import type { CodeIndexData } from "../code-index/types.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const ns = () => `rag-code-${crypto.randomUUID()}`;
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

// --- code chunk builder ------------------------------------------------------

Deno.test("rag code: a code chunk is complete only with signature + docstring + file + line range + symbol links", async () => {
  const namespace = ns();
  const chunk = await buildCodeChunk({
    namespace,
    filePath: "toolbox/rag-fusion.ts",
    symbol: "fuseAndRank",
    symbolKind: "function",
    signature: "export function fuseAndRank(input: FuseInput): FusedHit[]",
    docstring: "Fuse BM25 + dense scores by RRF, gate, and re-rank.",
    body: "export function fuseAndRank(input: FuseInput): FusedHit[] {\n  return [];\n}",
    lineStart: 42,
    lineEnd: 44,
    callers: ["searchRagKinds"],
    callees: ["rrf", "hybridRelevance"],
    exported: true,
    fileSha: "abc123",
  });
  assert(chunk.kind === "code" && chunk.coll === "rag-code", "code kind collection");
  assert(chunk.scope.namespace === namespace, "namespace recorded");
  assert(isCompleteCodeChunk({ ...chunk, embed_model: "test-embed-384", dims: 384 }), "complete once embedded");
  assert(chunk.links.filePath === "toolbox/rag-fusion.ts", "file linked");
  assert(chunk.links.symbol === "fuseAndRank", "symbol linked");
  assert(chunk.links.lineStart === 42 && chunk.links.lineEnd === 44, "line range linked");
  assert(chunk.meta?.signature === "export function fuseAndRank(input: FuseInput): FusedHit[]", "signature in meta");
  assert(typeof chunk.meta?.docstring === "string" && chunk.meta.docstring.includes("RRF"), "docstring in meta");
  assert(Array.isArray(chunk.meta?.callers) && (chunk.meta.callers as string[]).includes("searchRagKinds"), "callers in meta");
  assert(Array.isArray(chunk.meta?.callees) && (chunk.meta.callees as string[]).includes("rrf"), "callees in meta");
  assert(chunk.meta?.fileSha === "abc123", "file sha recorded for incremental re-indexing");
  assert(chunk.text.includes("fuseAndRank") && chunk.text.includes("toolbox/rag-fusion.ts"), "chunk text is self-contained");
  assert(chunk.text.includes("42"), "line range in the text");
});

Deno.test("rag code: buildCodeChunk refuses a chunk without signature, file, or line range", async () => {
  const namespace = ns();
  let threw = 0;
  try {
    await buildCodeChunk({ namespace, filePath: "a.ts", symbol: "x", signature: "   ", lineStart: 1, lineEnd: 2 });
  } catch { threw++; }
  try {
    await buildCodeChunk({ namespace, filePath: "", symbol: "x", signature: "f()", lineStart: 1, lineEnd: 2 });
  } catch { threw++; }
  try {
    await buildCodeChunk({ namespace, filePath: "a.ts", symbol: "x", signature: "f()", lineStart: 5, lineEnd: 2 });
  } catch { threw++; }
  assert(threw === 3, `all three incomplete inputs refused, got ${threw}`);
});

// --- CODE_INDEX data ---------------------------------------------------------

function fakeIndexData(): CodeIndexData {
  return {
    version: 1,
    commit: "test",
    builtAt: new Date().toISOString(),
    fingerprint: "fp-test",
    root: "/repo",
    stats: { files: 1, sourceFiles: 1, bytes: 100, lines: 10, symbols: 2, callables: 2, features: 0, routes: 0, tests: 0, over4096: 0, over16384: 0, over80000: 0 },
    files: {
      "toolbox/vec.ts": {
        path: "toolbox/vec.ts", bytes: 100, lines: 10, hash: "sha-vec", role: "toolbox",
        scope: "esm", loadOrder: null, summary: "BM25, RRF and MMR.", sections: [],
        imports: [], unusedImports: [], exports: ["rrf"], reExports: [], importedBy: [],
        providesGlobals: [], consumesGlobals: [], evalOrderDeps: [], evalOrderHazards: [],
        symbols: ["toolbox/vec.ts#rrf", "toolbox/vec.ts#bm25"], functions: ["toolbox/vec.ts#rrf"], features: [], generated: false,
      },
    },
    symbols: {
      "toolbox/vec.ts#rrf": {
        id: "toolbox/vec.ts#rrf", name: "rrf", kind: "function", file: "toolbox/vec.ts",
        scope: "module", exported: true, async: false, generator: false, bytes: 40,
        startLine: 3, endLine: 5, startByte: 0, endByte: 40,
        signature: "export function rrf(rankings: number[][], k = 60): number[]",
        doc: "Reciprocal rank fusion over several rankings.",
        section: "", nestedFunctions: 0, callees: [], calls: [],
        callers: ["toolbox/rag.ts#hybridRelevance"], captures: [], captureRefs: [],
        routes: [], tools: [], tests: [], features: [],
      },
      "toolbox/vec.ts#bm25": {
        id: "toolbox/vec.ts#bm25", name: "bm25", kind: "function", file: "toolbox/vec.ts",
        scope: "module", exported: true, async: false, generator: false, bytes: 40,
        startLine: 7, endLine: 9, startByte: 0, endByte: 40,
        signature: "export function bm25(query: string, docs: Array<{ text: string }>): number[]",
        doc: "Okapi BM25 over an in-memory document set.",
        section: "", nestedFunctions: 0, callees: [], calls: [],
        callers: [], captures: [], captureRefs: [],
        routes: [], tools: [], tests: [], features: [],
      },
    },
    features: {},
    routes: [],
    testCases: [],
    uiLoadOrder: [],
    cycles: [],
    splitHistory: [],
  };
}

Deno.test("rag code: chunks built from CODE_INDEX data carry signature, docstring, file, lines, and callers", async () => {
  const namespace = ns();
  const chunks = await buildCodeChunksFromIndex(fakeIndexData(), namespace);
  assert(chunks.length === 2, `one chunk per symbol, got ${chunks.length}`);
  const rrf = chunks.find((c) => c.links.symbol === "rrf");
  assert(rrf !== undefined, "rrf chunk present");
  assert(isCompleteCodeChunk({ ...rrf, embed_model: "test-embed-384", dims: 384 }), "index-derived chunk is complete");
  assert(rrf.meta?.signature === "export function rrf(rankings: number[][], k = 60): number[]", "signature from the index");
  assert(typeof rrf.meta?.docstring === "string" && rrf.meta.docstring.includes("Reciprocal rank fusion"), "docstring from the index");
  assert(rrf.links.filePath === "toolbox/vec.ts" && rrf.links.lineStart === 3 && rrf.links.lineEnd === 5, "file + lines from the index");
  assert(Array.isArray(rrf.meta?.callers) && (rrf.meta.callers as string[]).includes("toolbox/rag.ts#hybridRelevance"), "callers from the index graph");
  assert(rrf.meta?.fileSha === "sha-vec", "file hash from the index for incremental checks");
  assert(rrf.meta?.indexFingerprint === "fp-test", "index fingerprint recorded");
  const bm25 = chunks.find((c) => c.links.symbol === "bm25");
  assert(bm25 !== undefined && Array.isArray(bm25.meta?.callers) && (bm25.meta.callers as string[]).length === 0, "symbol with no callers records an empty list, not a missing field");
});

Deno.test("rag code: index chunks are re-embedded at RAG dims, never stored at the code-index 512 dims", async () => {
  const namespace = ns();
  const chunks = await buildCodeChunksFromIndex(fakeIndexData(), namespace);
  for (const c of chunks) {
    assert(c.embed_model === "pending" && c.dims === 0, "draft carries no vector yet — the RAG chain embeds it at 384 dims on write");
    assert(c.meta?.indexDims !== 512, "no 512-dim code-index vector is smuggled into the RAG collection");
  }
});

// --- symbol extraction from live source --------------------------------------

const SAMPLE_TS = `// A tiny module for the extractor.
/** Adds two numbers together. */
export function add(a: number, b: number): number {
  return a + b;
}

// Subtracts b from a.
export const sub = (a: number, b: number): number => {
  return a - b;
};

export class Calculator {
  total = 0;
}

interface Shape {
  area(): number;
}
`;

Deno.test("rag code: symbol extractor finds top-level declarations with signatures, docstrings, and line ranges", () => {
  const symbols = extractSymbolsFromSource("calc.ts", SAMPLE_TS);
  const names = symbols.map((s) => s.name);
  assert(names.includes("add"), `add found: ${names.join(",")}`);
  assert(names.includes("sub"), `sub found: ${names.join(",")}`);
  assert(names.includes("Calculator"), `Calculator found: ${names.join(",")}`);
  assert(names.includes("Shape"), `Shape found: ${names.join(",")}`);
  const add = symbols.find((s) => s.name === "add")!;
  assert(add.signature.includes("export function add"), `signature is the declaration line: ${add.signature}`);
  assert(add.docstring.includes("Adds two numbers"), `JSDoc docstring captured: ${add.docstring}`);
  assert(add.lineStart === 3 && add.lineEnd === 5, `add spans lines 3-5, got ${add.lineStart}-${add.lineEnd}`);
  const sub = symbols.find((s) => s.name === "sub")!;
  assert(sub.docstring.includes("Subtracts b from a"), "line-comment docstring captured");
  assert(sub.lineEnd > sub.lineStart, "arrow body spans multiple lines");
  for (const s of symbols) {
    assert(s.lineEnd >= s.lineStart && s.lineStart >= 1, "sane line range");
    assert(s.signature.length > 0 && s.signature.length <= 180, "signature bounded");
  }
});

// --- doc chunking ------------------------------------------------------------

Deno.test("rag code: doc chunks carry source path + section, split long sections", async () => {
  const namespace = ns();
  const text = "# Guide\n\nIntro paragraph.\n\n## Install\n\nRun the installer.\n\n## Usage\n\n" + "Use it daily. ".repeat(200);
  const sections = splitDocSections(text);
  assert(sections.map((s) => s.section).join("|") === "Guide|Install|Usage", `sections: ${sections.map((s) => s.section).join("|")}`);
  const chunks = await buildDocChunks({ namespace, path: "docs/guide.md", text });
  assert(chunks.length >= 3, `at least one chunk per section, got ${chunks.length}`);
  assert(chunks.every((c) => c.kind === "doc" && c.coll === "rag-docs"), "doc kind collection");
  assert(chunks.every((c) => c.links.filePath === "docs/guide.md"), "source path linked on every chunk");
  assert(chunks.every((c) => typeof c.meta?.section === "string" && (c.meta.section as string).length > 0), "section recorded on every chunk");
  assert(chunks.some((c) => c.meta?.section === "Usage" && c.text.includes("Use it daily")), "long Usage section chunked but kept");
  const install = chunks.find((c) => c.meta?.section === "Install");
  assert(install !== undefined && install.text.includes("Run the installer"), "Install chunk text is self-contained");
});

// --- workspace VFS drivers ---------------------------------------------------

const ALPHA_TS = `/** Greets a name. */
export function greet(name: string): string {
  return \`hello \${name}\`;
}
`;
const BETA_TS = `/** Doubles a number. */
export function double(n: number): number {
  return n * 2;
}
`;

Deno.test("rag code: workspace indexing writes code chunks, then skips unchanged files on re-index", async () => {
  const namespace = ns();
  const s = store({ namespace });
  const enc = new TextEncoder();
  await putFile(s, "toolbox/alpha.ts", enc.encode(ALPHA_TS));
  await putFile(s, "toolbox/beta.ts", enc.encode(BETA_TS));
  const ctx = ctxFor(namespace);

  const first = await indexWorkspaceCode(ctx, { namespace, embed: stubEmbed });
  assert(first.filesIndexed === 2, `both files indexed first pass, got ${first.filesIndexed}`);
  assert(first.chunksIndexed >= 2, `at least one chunk per symbol, got ${first.chunksIndexed}`);
  assert(first.workspaceSig.length > 0, "workspace sig reported");
  const stored = await listChunksScoped(ctx, "rag-code", namespace);
  assert(stored.length === first.chunksIndexed, "stored chunks match the reported count");
  assert(stored.every((c) => c.embed_model === "test-embed-384" && c.dims === 384), "code re-embedded at RAG dims");
  assert(stored.every((c) => isCompleteCodeChunk(c)), "every stored code chunk is complete");

  const second = await indexWorkspaceCode(ctx, { namespace, embed: stubEmbed });
  assert(second.filesSkipped === 2, `unchanged files skipped, got ${second.filesSkipped}`);
  assert(second.chunksIndexed === 0, "no re-embedding on an unchanged workspace");
  assert(second.workspaceSig === first.workspaceSig, "identical workspace sig on re-index");
  const still = await listChunksScoped(ctx, "rag-code", namespace);
  assert(still.length === stored.length, "chunk count unchanged after the no-op re-index");
});

Deno.test("rag code: workspace re-index re-embeds ONLY the changed file and removes its stale chunks", async () => {
  const namespace = ns();
  const s = store({ namespace });
  const enc = new TextEncoder();
  await putFile(s, "toolbox/alpha.ts", enc.encode(ALPHA_TS));
  await putFile(s, "toolbox/beta.ts", enc.encode(BETA_TS));
  const ctx = ctxFor(namespace);
  await indexWorkspaceCode(ctx, { namespace, embed: stubEmbed });
  const before = await listChunksScoped(ctx, "rag-code", namespace);
  const betaBefore = before.filter((c) => c.links?.filePath === "toolbox/beta.ts");
  assert(betaBefore.length >= 1, "beta chunks exist before the edit");

  const edited = BETA_TS.replace("return n * 2;", "return n * 3; // tripled");
  await putFile(s, "toolbox/beta.ts", enc.encode(edited));
  const res = await indexWorkspaceCode(ctx, { namespace, embed: stubEmbed });
  assert(res.filesIndexed === 1, `only the edited file re-indexed, got ${res.filesIndexed}`);
  assert(res.filesSkipped === 1, "the untouched file skipped");
  assert(res.chunksRemoved === betaBefore.length, `stale beta chunks removed, got ${res.chunksRemoved}`);
  const after = await listChunksScoped(ctx, "rag-code", namespace);
  const betaAfter = after.filter((c) => c.links?.filePath === "toolbox/beta.ts");
  assert(betaAfter.length >= 1, "fresh beta chunks present");
  assert(betaAfter.some((c) => c.text.includes("tripled") || c.text.includes("n * 3")), "fresh beta implementation facet carries the edit");
  assert(!after.some((c) => c.links?.filePath === "toolbox/beta.ts" && c.text.includes("n * 2;")), "no stale beta chunk survives");
  const alphaAfter = after.filter((c) => c.links?.filePath === "toolbox/alpha.ts");
  assert(alphaAfter.length === before.filter((c) => c.links?.filePath === "toolbox/alpha.ts").length, "alpha chunks untouched");
});

Deno.test("rag code: workspace docs indexing writes sectioned doc chunks and skips unchanged docs", async () => {
  const namespace = ns();
  const s = store({ namespace });
  const enc = new TextEncoder();
  await putFile(s, "README.md", enc.encode("# Hello\n\nWelcome.\n\n## Start\n\nRun it.\n"));
  await putFile(s, "docs/notes.md", enc.encode("# Notes\n\nSome notes.\n"));
  const ctx = ctxFor(namespace);
  const first = await indexWorkspaceDocs(ctx, { namespace, embed: stubEmbed });
  assert(first.filesIndexed === 2, `both docs indexed, got ${first.filesIndexed}`);
  const stored = await listChunksScoped(ctx, "rag-docs", namespace);
  assert(stored.length >= 3, `sections chunked, got ${stored.length}`);
  assert(stored.every((c) => c.kind === "doc" && typeof c.meta?.section === "string"), "doc chunks carry sections");
  const second = await indexWorkspaceDocs(ctx, { namespace, embed: stubEmbed });
  assert(second.filesSkipped === 2 && second.chunksIndexed === 0, "unchanged docs skipped on re-index");
});

Deno.test("rag code: workspace indexing respects the 5000-chunk ceiling before embedding (overflow dropped)", async () => {
  const namespace = ns();
  const s = store({ namespace });
  const enc = new TextEncoder();
  // One file with many symbols pushes the collection toward the ceiling;
  // a tiny ceiling forces the drop path without indexing 5000 real chunks.
  const many = Array.from({ length: 10 }, (_, i) =>
    `/** Function ${i}. */\nexport function fn${i}(): number {\n  return ${i};\n}\n`).join("\n");
  await putFile(s, "many.ts", enc.encode(many));
  const ctx = ctxFor(namespace);
  const res = await indexWorkspaceCode(ctx, {
    namespace,
    embed: stubEmbed,
    maxChunksPerCollection: 3,
  });
  assert(res.chunksIndexed <= 3, `ceiling respected, got ${res.chunksIndexed}`);
  assert(res.dropped >= 7, `overflow dropped, never partially embedded, got dropped=${res.dropped}`);
  const stored = await listChunksScoped(ctx, "rag-code", namespace);
  assert(stored.length <= 3, `stored count respects the ceiling, got ${stored.length}`);
});

// --- repo index driver -------------------------------------------------------

Deno.test("rag code: repo index driver indexes CODE_INDEX data into rag-code and skips a matching fingerprint", async () => {
  const namespace = ns();
  const ctx = ctxFor(namespace);
  const first = await indexRepoCodeFromIndex(fakeIndexData(), ctx, { namespace, embed: stubEmbed });
  assert(first.chunksIndexed === 2, `two symbols indexed, got ${first.chunksIndexed}`);
  assert(first.fingerprint === "fp-test", "fingerprint reported");
  const stored = await listChunksScoped(ctx, "rag-code", namespace);
  assert(stored.length === 2, "two code chunks stored");
  const second = await indexRepoCodeFromIndex(fakeIndexData(), ctx, { namespace, embed: stubEmbed });
  assert(second.chunksIndexed === 0 && second.filesSkipped >= 1, "matching fingerprint skips re-indexing");
});
