/**
 * Verifies the agentic code index + local embeddings engine AND enforces the
 * post-split architecture invariants (zero runtime import cycles, zero classic-script
 * load-order hazards, zero files over the 80 KB Val Town cap, byte-exact UTF-8 spans,
 * feature coverage, hybrid retrieval precision and ≤4 KB LLM response budgets).
 */
import { fileURLToPath } from "node:url";
import { hybridSearch, quantizeVectors, dequantizeVectors } from "../code-index/embeddings.ts";
import { renderFileCard, renderOverview, renderQueryHits, renderSymbolBrief } from "../code-index/render.ts";
import { callIndexTool } from "../code-index/mcp.ts";
import { loadEngine } from "../code-index/cache.ts";
import { codeIndexTools } from "../toolbox/code_index.ts";
import { byteLength, sliceUtf8 } from "../code-index/utf8.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
function assertEquals<T>(actual: T, expected: T, msg = "values differ"): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg}: expected ${e.slice(0, 500)}, got ${a.slice(0, 500)}`);
}

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
// Share the fingerprint-verified cached engine with the registered-tool
// tests below. A cold/stale cache still builds from source; a fresh cache
// avoids repeating AST extraction and embedding construction every suite.
const enginePromise = loadEngine(root);

Deno.test("code index cache is fingerprint-verified and rebuilds only after source changes", async () => {
  const root = await Deno.makeTempDir({ prefix: "kono-code-index-" });
  try {
    const source = `${root}/sample.ts`;
    await Deno.writeTextFile(source, 'export function sample(): number { return 1; } honoApp.get("/sample", () => "ok");');
    await Deno.writeTextFile(`${root}/openapi.json`, JSON.stringify({ paths: { "/sample": { get: {} } } }));
    const first = await loadEngine(root);
    assert(!first.fromCache, "missing cache must build from source");
    assert(first.data.routes.find((route) => route.key === "GET /sample")?.openapi, "initial OpenAPI route should be indexed");
    const fresh = await loadEngine(root);
    assert(fresh.fromCache, "matching fingerprint must reuse cache");
    const vectorPath = `${root}/.code-index/vectors.bin`;
    const vectors = await Deno.readFile(vectorPath);
    vectors[0] ^= 1;
    await Deno.writeFile(vectorPath, vectors);
    const repaired = await loadEngine(root);
    assert(!repaired.fromCache, "corrupt vector bytes must be rejected and rebuilt");
    await Deno.writeTextFile(`${root}/openapi.json`, JSON.stringify({ paths: {} }));
    const specChanged = await loadEngine(root);
    assert(!specChanged.fromCache, "changed OpenAPI input must trigger a live rebuild");
    assert(!specChanged.data.routes.find((route) => route.key === "GET /sample")?.openapi, "updated OpenAPI parity should be served");
    assert(specChanged.data.fingerprint !== fresh.data.fingerprint, "changed OpenAPI input must change the fingerprint");
    await Deno.writeTextFile(source, 'export function sample(): number { return 2; } honoApp.get("/sample", () => "ok");');
    const changed = await loadEngine(root);
    assert(!changed.fromCache, "changed source must trigger a live rebuild");
    assert(changed.data.fingerprint !== specChanged.data.fingerprint, "changed source must change the fingerprint");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("code index: covers every source file, callable, route and test case", async () => {
  const { data } = await enginePromise;
  assert(data.stats.sourceFiles >= 240, `expected >=240 source files, got ${data.stats.sourceFiles}`);
  assert(data.stats.callables >= 1400, `expected >=1400 callables, got ${data.stats.callables}`);
  assert(data.stats.routes >= 39, `expected >=39 HTTP routes, got ${data.stats.routes}`);
  assert(data.stats.tests >= 250, `expected >=250 test cases, got ${data.stats.tests}`);
  assertEquals(Object.keys(data.features).length, 22);

  // Every indexed symbol points back to an existing file, and every file's symbol list is valid.
  for (const [id, s] of Object.entries(data.symbols)) {
    assert(data.files[s.file], `${id} references missing file ${s.file}`);
    assert(s.endByte > s.startByte, `${id} has empty byte span`);
    assertEquals(s.endByte - s.startByte, s.bytes, `${id} byte length mismatch`);
  }
});

Deno.test("code index: UTF-8 byte spans are exact across emojis and non-ASCII source", async () => {
  const { data, sources } = await enginePromise;
  // Pick symbols in files containing 4-byte emojis or multi-byte punctuation.
  const nonAsciiFiles = Object.values(data.files).filter((f) => {
    const buf = sources.get(f.path);
    return buf && buf.some((b) => b >= 0xf0);
  });
  assert(nonAsciiFiles.length >= 5, "expected several files with 4-byte UTF-8 codepoints");
  let checked = 0;
  for (const f of nonAsciiFiles) {
    const text = new TextDecoder().decode(sources.get(f.path));
    for (const sid of f.symbols) {
      const s = data.symbols[sid];
      const sliced = sliceUtf8(sources.get(f.path), s.startByte, s.endByte);
      assert(!sliced.includes("\uFFFD"), `replacement char in ${sid}`);
      assertEquals(byteLength(sliced), s.bytes, `${sid} slice byte length`);
      assert(text.includes(sliced), `${sid} slice is not a verbatim substring of ${f.path}`);
      checked++;
    }
  }
  assert(checked >= 100, `expected >=100 non-ASCII-file symbols checked, got ${checked}`);
  // Clipping mid-codepoint never emits U+FFFD and never exceeds maxBytes.
  const sample = "const emoji = \"🚀🚀🚀\"; // — Δ · ✓\n".repeat(40);
  const buf = new TextEncoder().encode(sample);
  for (let n = 1; n < 40; n++) {
    const out = sliceUtf8(buf, 0, buf.length, n);
    assert(byteLength(out) <= n, `clip exceeded ${n} bytes`);
    assert(!out.includes("\uFFFD"), `clip at ${n} split a codepoint`);
  }
});

Deno.test("architecture: zero runtime import cycles, zero UI load-order hazards, zero >80 KB files", async () => {
  const { data } = await enginePromise;
  assertEquals(data.cycles, [], `runtime import cycles must stay broken: ${JSON.stringify(data.cycles)}`);
  assertEquals(data.stats.over80000, 0, "no source file may exceed the 80 KB Val Town cap");
  for (const required of ["ui/editor-project.js", "ui/editor-rules.js", "ui/editor-scan.js", "ui/editor-adorn.js", "ui/editor-actions.js", "ui/editor-completion.js"]) assert(data.uiLoadOrder.includes(required), `${required} must be loaded`);
  assert(data.uiLoadOrder.indexOf("ui/editor-project.js") < data.uiLoadOrder.indexOf("ui/editor-adorn.js"), "shared project helper precedes adornments");
  assertEquals(data.uiLoadOrder[0], "ui/config.js", "shared UI defaults must load before application scripts");
  assertEquals(data.uiLoadOrder[data.uiLoadOrder.length - 1], "ui/boot.js");
  const hazards = data.uiLoadOrder.flatMap((p) => (data.files[p]?.evalOrderHazards ?? []).map((h) => `${p}: ${h}`));
  assertEquals(hazards, [], `classic-script TDZ hazards: ${hazards.join("; ")}`);
  for (const f of Object.values(data.files)) {
    if (f.role !== "test" && f.role !== "index-tool" && !f.generated) {
      assert(f.bytes <= 24_000, `${f.path} grew to ${f.bytes} B (>24 KB cohesive ceiling)`);
    }
  }
});

Deno.test("code index tools resolve exact symbols/routes and stay within 4 KiB", async () => {
  const built = await enginePromise;
  const engine = { ...built, fromCache: true };
  const route = await callIndexTool(engine, "code_routes", { filter: "GET /v1/models", max_bytes: 4096 });
  assert(route.includes("GET /v1/models -> routes/models.ts:5"), `route mapping wrong: ${route}`);
  const byRegistration = await callIndexTool(engine, "code_routes", { filter: "routes/models.ts", max_bytes: 4096 });
  assert(byRegistration.includes("GET /v1/models"), `registration-file filter missed route: ${byRegistration}`);
  const symbol = await callIndexTool(engine, "code_symbol", { symbol: "buildModelList", source: false, max_bytes: 4096 });
  assert(symbol.includes("routes/models.ts:"), `symbol location missing: ${symbol}`);
  const query = await callIndexTool(engine, "code_query", { query: "model list endpoint", max_bytes: 4096 });
  const oneHit = await callIndexTool(engine, "code_query", { query: "model list endpoint", k: 1, max_bytes: 4096 });
  assert(oneHit.includes("(1 hits)"), `k=1 must cap semantic results: ${oneHit.slice(0, 200)}`);
  for (const [name, output] of [["route", route], ["symbol", symbol], ["query", query]]) {
    assert(byteLength(output) <= 4096, `${name} output exceeds 4 KiB`);
  }
  assert(engine.data.files["routes/models.ts"], "route registration source should be indexed");
});

Deno.test("registered code tools execute with freshness and byte-bounded results", async () => {
  const ctx = { signal: new AbortController().signal, now: Date.now(), deadlineMs: Date.now() + 60_000, locals: {} };
  const calls: Array<[string, Record<string, unknown>]> = [
    ["code_overview", {}],
    ["code_feature", { feature: "wire-hygiene" }],
    ["code_file", { path: "routes/models.ts" }],
    ["code_query", { query: "model list route", kinds: ["symbol"] }],
    ["code_symbol", { symbol: "buildModelList", source: false }],
    ["code_routes", { filter: "GET /v1/models" }],
    ["code_split_plan", { path: "routes/models.ts" }],
    ["code_dependencies", { path: "routes/models.ts", direction: "both", depth: 2 }],
    ["code_tests", { target: "wire-hygiene", kind: "feature" }],
    ["code_audit", { path: "routes/models.ts" }],
    ["code_cycles", {}],
  ];
  for (const [name, args] of calls) {
    const tool = codeIndexTools.find((candidate) => candidate.name === name);
    assert(tool, `${name} must be registered`);
    const result = await tool.run(args, ctx);
    assert(typeof result === "string", `${name} should return text`);
    assert(byteLength(result) <= 4096, `${name} output exceeds 4 KiB`);
    assert(/Index: stale=(?:true|false); fingerprint=[a-f0-9]{16}/.test(result), `${name} must disclose cache freshness and fingerprint`);
    if (name === "code_dependencies") assert(result.includes("routes/models.ts imports engine/"), `dependency graph missing local edges: ${result}`);
    // dispatch_test.ts no longer carries wire-hygiene-tagged cases; the
    // canonical linked file is wire_guard_test.ts.
    if (name === "code_tests") assert(result.includes("tests/wire_guard_test.ts:"), `feature test lookup missed linked tests: ${result}`);
    if (name === "code_audit") assert(result.includes("Files examined: 1; findings:"), `scoped audit ignored its path: ${result}`);
  }
});

Deno.test("code index: features map to their files, functions, routes and tests", async () => {
  const { data } = await enginePromise;
  for (const ft of Object.values(data.features)) {
    assert(ft.files.length >= 1, `${ft.id} has no files`);
    assert(ft.symbols.length >= 1, `${ft.id} has no symbols`);
  }
  const wire = data.features["wire-hygiene"];
  for (const id of [
    "engine/dispatch/wire.ts#detectWireBlob",
    "engine/dispatch/wire.ts#verifyCleanText",
    "engine/dispatch/wire.ts#sanitizeUpstreamError",
    "ui/core.js#hasRawHttpHeaders",
  ]) {
    assert(wire.symbols.includes(id), `wire-hygiene missing ${id}`);
  }
  assert(wire.tests.some((t) => t.startsWith("tests/wire_guard_test.ts")), "wire-hygiene links wire_guard_test.ts");

  const spec = data.features["speciation"];
  assert(spec.files.some((f) => f.path === "engine/speciation/gauntlet.ts"), "speciation maps gauntlet.ts");
  const shared = data.features["shared-contracts"];
  assert(shared.files.some((f) => f.path === "hydrate.ts") && shared.files.some((f) => f.path === "types.ts"));

  for (const r of data.routes) {
    assert(data.symbols[r.symbolId], `route ${r.key} missing handler symbol`);
    assert(data.features[r.feature], `route ${r.key} has unknown feature ${r.feature}`);
  }
  const chatRoute = data.routes.find((r) => r.key === "POST /v1/chat/completions");
  assert(chatRoute && chatRoute.file === "routes/chat.ts", "POST /v1/chat/completions registered in routes/chat.ts");
});

Deno.test("embeddings: hybrid retrieval ranks the implementing symbol/file in top 5", async () => {
  const { data, sources, emb } = await enginePromise;
  const cases: Array<{ q: string; expect: RegExp }> = [
    { q: "raw HTTP headers or HTML page leaking into chat", expect: /dispatch\/wire\.ts#detectWireBlob|ui\/core\.js#hasRawHttpHeaders/ },
    { q: "thompson sampling strategy arm selection", expect: /chooseThompson|learning\/thompson\.ts/ },
    { q: "SSRF guard checks every redirect hop before fetching", expect: /toolbox\/web\/ssrf\.ts/ },
    { q: "admit forged tool variant after probe gauntlet", expect: /runGauntlet|admitVariant|engine\/speciation\/gauntlet\.ts/ },
    { q: "build gate runs static checks runtime checks tests", expect: /buildGate|toolbox\/testing\/gate\.ts/ },
    { q: "MCP tools/call JSON-RPC handler", expect: /handleMcp|routes\/protocols\/mcp\.ts/ },
  ];
  for (const { q, expect } of cases) {
    const hits = hybridSearch(emb, q, { k: 5 });
    const ids = hits.map((h) => h.id).join("\n");
    assert(expect.test(ids), `query "${q}" top-5 missed ${expect}:\n${ids}`);
  }

  // Int8 quantize -> dequantize round-trip preserves unit norm and ranking direction.
  const deq = dequantizeVectors(quantizeVectors(emb.vectors));
  assertEquals(deq.length, emb.vectors.length);
  for (let d = 0; d < emb.meta.dim; d++) assert(Math.abs(deq[d] - emb.vectors[d]) < 0.008, "quantisation drift exceeds int8 step 1/127");
  const reranked = hybridSearch({ ...emb, vectors: deq }, cases[0].q, { k: 5 }).map((h) => h.id).join("\n");
  assert(cases[0].expect.test(reranked), "quantised cache retrieval must stay accurate");
  void data; void sources;
});

Deno.test("agent briefs: overview, file, symbol, query --source and MCP tools respect ≤4096 UTF-8 bytes", async () => {
  const { data, sources, emb } = await enginePromise;
  const engine = { data, sources, emb, fromCache: false };
  const sym = data.symbols["engine/dispatch/upstream.ts#openUpstream"];
  const symSrc = sliceUtf8(sources.get(sym.file), sym.startByte, sym.endByte, 4096);
  const hits = hybridSearch(emb, "upstream open stream html guard", { k: 6, source: true, maxBytes: 4096 });

  const briefs: Array<[string, string]> = [
    ["overview", renderOverview(data, 4096)],
    ["file card (large file)", renderFileCard(data, "routes/chat/setup.ts", 4096)],
    ["symbol brief (4.5 KB function)", renderSymbolBrief(data, sym.id, symSrc, 4096)],
    ["query --source", renderQueryHits(hits, "upstream open stream html guard", 4096)],
    ["mcp code_overview", await callIndexTool(engine, "code_overview", {})],
    ["mcp code_query source", await callIndexTool(engine, "code_query", { query: "wire poison guard", source: true })],
    ["mcp code_feature", await callIndexTool(engine, "code_feature", { feature: "wire-hygiene" })],
    ["mcp code_symbol", await callIndexTool(engine, "code_symbol", { symbol: "detectWireBlob" })],
    ["mcp code_file", await callIndexTool(engine, "code_file", { path: "ui/workspace-kit.js" })],
    ["mcp code_routes", await callIndexTool(engine, "code_routes", {})],
    ["mcp code_split_plan", await callIndexTool(engine, "code_split_plan", {})],
    ["mcp code_dependencies", await callIndexTool(engine, "code_dependencies", { path: "routes/models.ts", direction: "imports", depth: 2 })],
    ["mcp code_tests", await callIndexTool(engine, "code_tests", { target: "wire-hygiene", kind: "feature" })],
    ["mcp code_audit", await callIndexTool(engine, "code_audit", { path: "routes/models.ts" })],
    ["mcp code_cycles", await callIndexTool(engine, "code_cycles", {})],
  ];
  for (const [label, text] of briefs) {
    assert(byteLength(text) <= 4096, `${label} emitted ${byteLength(text)} B (>4096)`);
    assert(!text.includes("\uFFFD"), `${label} contains U+FFFD`);
    assert(text.length > 50, `${label} unexpectedly empty`);
  }
});

Deno.test("code index: unusedImports is empty across production modules and detects synthetic dead imports", async () => {
  const { data } = await enginePromise;
  const dirty = Object.values(data.files)
    .filter((f) => f.role !== "test" && !f.generated && f.unusedImports.length > 0)
    .map((f) => `${f.path}: ${f.unusedImports.join(", ")}`);
  assertEquals(dirty, [], "production files must not carry unused imports");

  const { extractAst } = await import("../code-index/ast.ts");
  const text = 'import defDep, { usedOne, deadOne as deadAlias, type DeadType, type LiveType } from "./dep.ts";\nexport const answer: LiveType = usedOne(defDep());\n';
  const buf = new TextEncoder().encode(text);
  const res = extractAst({
    path: "synthetic/sample.ts", text, bytes: buf.length, lines: 2, hash: "h",
    role: "util", scope: "esm", loadOrder: null, generated: false,
  });
  assertEquals(res.file.unusedImports, ["DeadType", "deadAlias"]);
});

Deno.test("cli: index:check exits 1 on stale CODE_INDEX.md and --json respects byte budget", async () => {
  const { runCli } = await import("../code-index/cli.ts");
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    // NOTE: no fresh-check against the real repo here — committed-index
    // freshness is the dedicated drift test below; duplicating it made
    // any source edit fail two tests. The temp fixture below covers the
    // CLI exit codes deterministically.
    lines.length = 0;
    await runCli(["routes", "--root", root, "--json", "--max-bytes", "2048"]);
    assertEquals(lines.length, 1);
    assert(byteLength(lines[0]) <= 2048, `--json routes exceeded budget: ${byteLength(lines[0])} B`);
    const parsed = JSON.parse(lines[0]);
    assert(parsed.clipped === true && parsed.items.length < parsed.total, "routes JSON should clip by byte budget");
  } finally {
    console.log = origLog;
  }

  // Staleness in an isolated temp copy of CODE_INDEX.md (uses real repo via minimal fixture dir).
  const tmp = await Deno.makeTempDir({ prefix: "kono-idx-check-" });
  try {
    await Deno.writeTextFile(`${tmp}/CODE_INDEX.md`, "stale");
    await Deno.writeTextFile(`${tmp}/index.html`, "<html></html>");
    console.log = () => {};
    try {
      assertEquals(await runCli(["check", "--root", tmp]), 1, "stale CODE_INDEX.md must exit 1");
      await runCli(["build", "--root", tmp]);
      assertEquals(await runCli(["check", "--root", tmp]), 0, "freshly built temp index must exit 0");
    } finally {
      console.log = origLog;
    }
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("code index: committed CODE_INDEX.md + shards are fresh for current sources", async () => {
  const { data } = await enginePromise;
  const { MAX_SHARD_BYTES, renderIndexShards } = await import("../code-index/shards.ts");
  const normalize = (s: string) => s.replace(/\*\*Commit:\*\* `[^`]+`/, "**Commit:** `<any>`");
  for (const shard of renderIndexShards(data)) {
    let onDisk = "";
    try {
      onDisk = await Deno.readTextFile(new URL("../" + shard.path, import.meta.url));
    } catch { /* missing shard */ }
    const expected = shard.path === "CODE_INDEX.md" ? normalize(shard.content) : shard.content;
    const actual = shard.path === "CODE_INDEX.md" ? normalize(onDisk) : onDisk;
    assertEquals(actual, expected, `${shard.path} is stale or missing — run \`deno task index\``);
    if (shard.path !== "CODE_INDEX.md") {
      assert(new TextEncoder().encode(shard.content).length <= MAX_SHARD_BYTES,
        `${shard.path} exceeds the ${MAX_SHARD_BYTES}-byte shard cap`);
    }
  }
});
