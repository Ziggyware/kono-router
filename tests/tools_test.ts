// deno-lint-ignore-file no-explicit-any
/**
 * Toolbox tests — kernel + capabilities, no network.
 *
 *   1. registry, schema validation, the argument repair ladder;
 *   2. every capability: web (stubbed fetch), files, memory, RAG, embeddings,
 *      clipboard, tasks, compute/data/text/time/crypto;
 *   3. the learning machinery that makes tool knowledge compound.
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
// 1. Registry & name resolution
// ---------------------------------------------------------------------------

Deno.test("registry: a coherent, wire-safe, agent-grade tool set", () => {
  const tools = listTools();
  assert(tools.length >= 20, `expected a broad toolbox, got ${tools.length}`);
  for (const t of tools) {
    assert(
      /^[a-z0-9_]{1,64}$/.test(t.name),
      `tool name "${t.name}" is not wire-safe`,
    );
    assert(
      t.description.length > 60,
      `${t.name} needs a description a model can act on`,
    );
    assert(
      (t.parameters as any).type === "object",
      `${t.name} parameters must be an object schema`,
    );
    assert(
      new Set(t.aliases ?? []).size === (t.aliases ?? []).length,
      `${t.name} has duplicate aliases`,
    );
  }
  for (const name of DEFAULT_AUTO_TOOLS) {
    assert(getTool(name), `DEFAULT_AUTO_TOOLS advertises missing tool ${name}`);
  }
  for (const name of ["ws_checkpoint", "ws_checkpoint_list", "ws_restore"]) {
    assert(
      autoToolsForClass("chat", DEFAULT_AUTO_TOOLS).includes(name),
      `${name} must survive class-focused tool exposure`,
    );
  }

  // The old toy set is gone; the new one is real I/O plus real computation.
  const names = new Set(tools.map((t) => t.name));
  for (
    const retired of [
      "math_evaluate",
      "math_statistics",
      "json_query",
      "json_validate",
      "json_transform",
      "text_extract",
      "text_similarity",
      "time_convert",
      "crypto_digest",
      "crypto_id",
      "encode_transform",
      "encode_jwt",
      "random_sample",
    ]
  ) {
    assert(!names.has(retired), `retired tool ${retired} is still registered`);
  }
  for (
    const needed of [
      "web_search",
      "web_fetch",
      "http_request",
      "fs_read",
      "fs_read_symbol",
      "fs_outline",
      "fs_find_refs",
      "fs_write",
      "fs_patch",
      "fs_patch_symbol",
      "fs_grep",
      "clipboard",
      "memory_write",
      "memory_recall",
      "rag_index",
      "rag_search",
      "embed",
      "task",
      "ws_checkpoint",
      "ws_restore",
      "calculate",
      "data",
      "text",
      "time",
      "crypto",
    ]
  ) {
    assert(names.has(needed), `missing capability ${needed}`);
  }
  const kinds = new Set(tools.map((t) => t.kind));
  for (
    const kind of [
      "web",
      "files",
      "memory",
      "rag",
      "vector",
      "clipboard",
      "task",
      "compute",
      "data",
      "text",
      "time",
      "crypto",
    ]
  ) {
    assert(kinds.has(kind as any), `kind ${kind} unused`);
  }

  // Every spelling a model might emit resolves to one canonical name.
  assert(
    resolveTool("math.evaluate").tool?.name === "calculate",
    "dotted alias",
  );
  assert(
    resolveTool("math-evaluate").tool?.name === "calculate",
    "kebab spelling",
  );
  assert(
    resolveTool("MathEvaluate").tool?.name === "calculate",
    "camel spelling",
  );
  assert(
    resolveTool("calculator").tool?.name === "calculate",
    "declared alias",
  );
  assert(resolveTool("read_file").tool?.name === "fs_read", "fs alias");
  assert(
    resolveTool("mem_recall").tool?.name === "memory_recall",
    "near miss resolves",
  );
  assert(
    normalizeToolName("  Router.Health!! ") === "router_health",
    "normaliser strips punctuation/case",
  );
  const unknown = resolveTool("weather_lookup");
  assert(
    unknown.tool === undefined && Array.isArray(unknown.suggestions),
    "unknown names still return suggestions",
  );
});

Deno.test("schema: validates, reports paths, and coerces only losslessly", () => {
  const schema = {
    type: "object",
    properties: {
      count: { type: "integer", minimum: 1, maximum: 10 },
      ratio: { type: "number", exclusiveMinimum: 0 },
      mode: { type: "string", enum: ["fast", "smart"], default: "fast" },
      tags: { type: "array", items: { type: "string" }, maxItems: 3 },
      nested: {
        type: "object",
        properties: { deep: { type: "boolean" } },
        required: ["deep"],
        additionalProperties: false,
      },
    },
    required: ["count"],
    additionalProperties: false,
  };
  const strict = validateJson({
    count: "5",
    ratio: 0,
    mode: "FAST",
    tags: "a,b,c,d",
    nested: { deep: "yes", extra: 1 },
  }, schema);
  assert(!strict.ok, "uncoerced payload must fail");
  assert(
    strict.issues.some((i) => i.path === "/count" && i.keyword === "type"),
    "count type issue at /count",
  );
  assert(
    strict.issues.some((i) =>
      i.path === "/ratio" && i.keyword === "exclusiveMinimum"
    ),
    "exclusiveMinimum reported",
  );
  assert(
    strict.issues.some((i) => i.path === "/tags" && i.keyword === "type"),
    "comma string is not an array without coercion",
  );

  const fixed = validateJson(
    {
      count: "5",
      ratio: "0.25",
      mode: "FAST",
      tags: "a,b,c,d",
      nested: { deep: "yes", extra: 1 },
    },
    schema,
    { coerce: true },
  );
  assert(
    fixed.ok,
    `coerced payload must validate: ${JSON.stringify(fixed.issues)}`,
  );
  assert(fixed.repairs > 0, "repairs must be recorded");
  const value: any = fixed.value;
  assert(value.count === 5, `"5" -> 5, got ${value.count}`);
  near(value.ratio, 0.25);
  assert(value.mode === "fast", "enum casing repaired");
  assert(
    Array.isArray(value.tags) && value.tags.length === 3,
    `maxItems clamp: ${JSON.stringify(value.tags)}`,
  );
  assert(value.nested.deep === true, "boolean coerced");
  assert(!("extra" in value.nested), "undeclared key dropped");

  const stringAsArray = validateJson({ tags: '["one", "two"]' }, {
    type: "object",
    properties: { tags: { type: "array", items: { type: "string" } } },
  }, { coerce: true });
  assert(
    stringAsArray.ok &&
      JSON.stringify((stringAsArray.value as any).tags) === '["one","two"]',
    `JSON array string should parse losslessly: ${
      JSON.stringify(stringAsArray)
    }`,
  );
  const singletonAsString = validateJson({ name: ["Ada"] }, {
    type: "object",
    properties: { name: { type: "string" } },
  }, { coerce: true });
  assert(
    singletonAsString.ok && (singletonAsString.value as any).name === "Ada",
    `single item array should unwrap: ${JSON.stringify(singletonAsString)}`,
  );
  const ambiguousAsString = validateJson({ name: ["Ada", "Grace"] }, {
    type: "object",
    properties: { name: { type: "string" } },
  }, { coerce: true });
  assert(
    !ambiguousAsString.ok,
    "multi-item arrays must not be silently joined into a string",
  );
});

Deno.test("repair ladder: fences, prose, single quotes, bare keys, Python literals, truncation", () => {
  const schema = {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "integer", minimum: 1 },
    },
    required: ["query"],
    additionalProperties: false,
  };
  const cases: Array<[string, string]> = [
    ["markdown fence", '```json\n{"query": "hello", "limit": 5}\n```'],
    [
      "prose wrapper",
      'Sure! Here you go: {"query": "hello", "limit": 5} — hope that helps.',
    ],
    ["single quotes", "{'query': 'hello', 'limit': 5}"],
    ["bare keys", '{query: "hello", limit: 5}'],
    ["python literals", '{"query": "hello", "limit": 5, "flag": None}'],
    ["trailing commas", '{"query": "hello", "limit": 5,}'],
    ["comments", '{\n// the query\n"query": "hello",\n"limit": 5\n}'],
  ];
  for (const [label, raw] of cases) {
    const parsed = parseToolArguments(raw, schema);
    assert(parsed.repaired, `${label}: expected a repair`);
    assert(
      parsed.ok,
      `${label}: ladder must satisfy the schema (${parsed.error ?? ""})`,
    );
    assert((parsed.value as any).query === "hello", `${label}: query lost`);
  }
  const double = parseToolArguments(
    '"{\\"query\\": \\"hello\\", \\"limit\\": 5}"',
    schema,
  );
  assert(
    double.strategy === "double-decode" && double.ok,
    `double-decode: ${double.strategy}`,
  );

  const truncated = parseToolArguments('{"query": "hello", "lim', schema);
  assert(truncated.ok, `truncated args must survive (${truncated.error})`);
  assert(
    truncated.repairs.includes("truncated"),
    `repairs should mention truncation: ${truncated.repairs}`,
  );
  assert(
    (truncated.value as any).query === "hello" &&
      (truncated.value as any).lim === undefined,
    "half-written key dropped",
  );

  const salvage = parseToolArguments(
    'query = "hello"; limit: 5   <<<not json>>>',
    schema,
  );
  assert(
    salvage.strategy === "salvage" && (salvage.value as any).query === "hello",
    `salvage: ${salvage.strategy}`,
  );
  assert(
    parseToolArguments('{"query":"hi"}', schema).strategy === "strict",
    "valid JSON is never rewritten",
  );
  assert(
    parseToolArguments({ query: "hi" }, schema).strategy === "native",
    "objects skip parsing",
  );
  assert(
    parseToolArguments("", schema).strategy === "empty",
    "empty arguments are distinct",
  );
  assert(
    !parseToolArguments('{"limit": 5}', schema).ok,
    "missing required key still fails",
  );
  assert(
    extractJsonCandidate('```json\n{"a":1}\n```') === '{"a":1}',
    "fence extraction",
  );
  assert(
    repairJsonText("{a: 'b',}").text === '{"a": "b"}',
    `repairJsonText: ${repairJsonText("{a: 'b',}").text}`,
  );
});

// ---------------------------------------------------------------------------
// 3. The virtual workspace
// ---------------------------------------------------------------------------

Deno.test("fs_patch: safely normalizes JSON-stringified edit arrays and objects", async () => {
  const namespace = `fs-patch-string-edits-${crypto.randomUUID()}`;
  await run("fs_write", {
    path: "src/app.js",
    content: "const value = 'before';\n",
  }, { namespace });
  const result = await run("fs_patch", {
    path: "src/app.js",
    edits: ['{"old":"before","new":"after"}'],
  }, { namespace });
  assert(
    result.changed === true,
    `stringified edit should apply: ${JSON.stringify(result)}`,
  );

  // Some provider adapters stringify the `edits` property itself; others put
  // the object strings inside the array. Both normalize to the same schema.
  const serialized = JSON.stringify([{ old: "after", new: "serialized" }]);
  const parsed = await run("fs_patch", {
    path: "src/app.js",
    edits: serialized,
  }, { namespace });
  assert(
    parsed.changed === true,
    `stringified edits array should apply: ${JSON.stringify(parsed)}`,
  );
  const fencedArray = "```json\n" +
    JSON.stringify([{ old: "serialized", new: "fenced" }]) + "\n```";
  const fenced = await run("fs_patch", {
    path: "src/app.js",
    edits: fencedArray,
  }, { namespace });
  assert(
    fenced.changed === true,
    `fenced stringified edits should apply: ${JSON.stringify(fenced)}`,
  );
  const nested = await run("fs_patch", {
    path: "src/app.js",
    edits: ['```json\n{"old":"fenced","new":"done"}\n```'],
  }, { namespace });
  assert(
    nested.changed === true,
    `fenced edit objects inside arrays should apply: ${JSON.stringify(nested)}`,
  );
  const read = await run("fs_read", { path: "src/app.js" }, { namespace });
  assert(
    read.content.includes("'done'"),
    `edit object should be decoded: ${read.content}`,
  );

  const spec = getTool("fs_patch")!;
  const roundTrip = parseToolArguments(
    JSON.stringify({ path: "src/app.js", edits: serialized }),
    spec.parameters,
  );
  assert(
    roundTrip.ok && Array.isArray((roundTrip.value as any).edits) &&
      typeof (roundTrip.value as any).edits[0] === "object",
    `stringified nested args must be normalized before validation: ${
      JSON.stringify(roundTrip)
    }`,
  );
  const invalid = parseToolArguments({
    path: "src/app.js",
    edits: ["replace before with after"],
  }, spec.parameters);
  assert(
    !invalid.ok && invalid.issues.some((issue) => issue.path === "/edits/0"),
    `arbitrary text must not be guessed into an edit: ${
      JSON.stringify(invalid)
    }`,
  );

  const rejected = fail(
    await executeTool("fs_patch", {
      path: "src/app.js",
      edits: ["replace before with after", "also update the import"],
    }, { caps: { namespace } }),
  );
  assert(
    rejected.error.includes("edits entries must be objects") &&
      rejected.error.includes("patch argument") &&
      rejected.error.toLowerCase().includes("re-read the file"),
    `invalid edit strings should explain the accepted shape and recovery: ${rejected.error}`,
  );
  const unchanged = await run("fs_read", { path: "src/app.js" }, { namespace });
  assert(
    unchanged.content.includes("'done'") &&
      !unchanged.content.includes("also update"),
    `invalid edits must not change the workspace: ${unchanged.content}`,
  );
});

Deno.test("fs_patch: stale code and CSS anchors merge unique near-matches safely", async () => {
  const namespace = `fs-patch-fuzzy-${crypto.randomUUID()}`;
  const oldCode = [
    "export function query(question: string) {",
    "  const statement = `select ${question}`;",
    "  return statement;",
    "}",
  ].join("\n");
  const newCode = oldCode.replace(
    "return statement;",
    "return statement.trim();",
  );
  const currentCode = [
    "export function query(conversationId: string, question: string) {",
    "  const statement = `select ${conversationId}, ${question}`;",
    "  return statement;",
    "}",
  ].join("\n");
  await run("fs_write", { path: "src/query.ts", content: currentCode + "\n" }, {
    namespace,
  });
  const codePatch = await run("fs_patch", {
    path: "src/query.ts",
    edits: [{ old: oldCode, new: newCode }],
  }, { namespace });
  assert(
    codePatch.applied[0].match === "fuzzy" &&
      codePatch.applied[0].confidence >= 0.72,
    `near-match and its confidence should be reported: ${
      JSON.stringify(codePatch.applied)
    }`,
  );
  const codeRead = await run("fs_read", { path: "src/query.ts" }, {
    namespace,
  });
  assert(
    codeRead.content.includes(
      "query(conversationId: string, question: string)",
    ) && codeRead.content.includes("statement.trim()"),
    `stale edit must preserve the added parameter while applying the change: ${codeRead.content}`,
  );

  const oldCss = [
    ".quick-actions {",
    "  display: grid;",
    "  gap: 8px;",
    "}",
    ".quick-actions button {",
    "  min-height: 32px;",
    "}",
  ].join("\n");
  const newCss = oldCss.replace("  gap: 8px;", "  gap: 12px;");
  const currentCss = [
    ".quick-actions {",
    "  display: flex;",
    "  gap: 8px;",
    "}",
    ".quick-actions button {",
    "  min-height: 32px;",
    "  border-radius: 8px;",
    "}",
  ].join("\n");
  await run("fs_write", {
    path: "src/quick-actions.css",
    content: currentCss + "\n",
  }, { namespace });
  const cssPatch = await run("fs_patch", {
    path: "src/quick-actions.css",
    edits: [{ old: oldCss, new: newCss }],
  }, { namespace });
  assert(
    cssPatch.applied[0].match === "fuzzy",
    `changed CSS anchor should be reported: ${
      JSON.stringify(cssPatch.applied)
    }`,
  );
  const cssRead = await run("fs_read", { path: "src/quick-actions.css" }, {
    namespace,
  });
  assert(
    cssRead.content.includes("display: flex;") &&
      cssRead.content.includes("gap: 12px;") &&
      cssRead.content.includes("border-radius: 8px;"),
    `CSS patch should preserve intervening changes: ${cssRead.content}`,
  );

  const staleFunction = "function lookup(value) {\n  return value + 1;\n}";
  const wantedFunction = staleFunction.replace("value + 1", "value + 2");
  const duplicate = [
    "function lookup(session, value) {",
    "  return value + 1;",
    "}",
    "",
    "function lookup(context, value) {",
    "  return value + 1;",
    "}",
  ].join("\n");
  await run("fs_write", { path: "src/duplicate.ts", content: duplicate }, {
    namespace,
  });
  const ambiguous = await executeTool("fs_patch", {
    path: "src/duplicate.ts",
    edits: [{ old: staleFunction, new: wantedFunction }],
  }, { caps: { namespace } });
  assert(
    !ambiguous.ok,
    "a fuzzy anchor matching two functions must refuse to guess",
  );

  const conflicting = staleFunction.replace(
    "lookup(value)",
    "lookup(context, value)",
  ).replace("value + 1", "value + 3");
  await run("fs_write", { path: "src/conflict.ts", content: conflicting }, {
    namespace,
  });
  const overlap = await executeTool("fs_patch", {
    path: "src/conflict.ts",
    edits: [{ old: staleFunction, new: wantedFunction }],
  }, { caps: { namespace } });
  assert(
    !overlap.ok,
    "overlapping current and requested edits must be reported as a conflict",
  );
});

Deno.test("fs_patch: unified diff hunks re-anchor beyond their original line numbers", async () => {
  const namespace = `fs-patch-hunks-${crypto.randomUUID()}`;
  const sourceLines = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`);
  const shifted = [
    ...Array.from({ length: 28 }, (_, i) => `inserted ${i + 1}`),
    ...sourceLines,
  ].join("\n");
  await run("fs_write", { path: "src/shifted.txt", content: shifted + "\n" }, {
    namespace,
  });
  const patch = [
    "@@ -52,3 +52,3 @@",
    " line 52",
    "-line 53",
    "+changed 53",
    " line 54",
    "@@ -35,3 +35,3 @@",
    " line 35",
    "-line 36",
    "+changed 36",
    " line 37",
  ].join("\n");
  const result = await run("fs_patch", { path: "src/shifted.txt", patch }, {
    namespace,
  });
  assert(
    result.applied[0].match === "diff" && result.applied[0].hunks === 2,
    `both shifted hunks should land: ${JSON.stringify(result)}`,
  );
  assert(
    result.applied[0].hunk_matches?.map((h: any) => h.match).every((
      kind: string,
    ) => kind === "exact"),
    `each relocated hunk should report its anchor method: ${
      JSON.stringify(result.applied[0].hunk_matches)
    }`,
  );
  const read = await run("fs_read", { path: "src/shifted.txt" }, { namespace });
  assert(
    read.content.includes("changed 53") && read.content.includes("changed 36"),
    "hunks anchored at -52 and -35 should both update their exact content",
  );
});

Deno.test("AST file tools outline symbols, return exact bodies/references, and patch by id safely", async () => {
  const namespace = `ast-files-${crypto.randomUUID()}`;
  const source = [
    "// 🌟 UTF-8 prefix exercises byte offsets",
    "export class Box {",
    "  /** Maps an input to a fallback. */",
    "  map<T>(value: T, fallback: T = value): T {",
    "    return value;",
    "  }",
    "}",
    "export const twice = (n: number): number => n * 2;",
    "export function apply(): number { return twice(2); }",
    "",
  ].join("\n");
  const written = await run(
    "fs_write",
    { path: "src/box.ts", content: source },
    { namespace },
  );
  const outline = await run("fs_outline", { path: "src/box.ts", limit: 20 }, {
    namespace,
  });
  const method = outline.symbols.find((s: any) => s.name === "Box.map");
  const twice = outline.symbols.find((s: any) => s.name === "twice");
  assert(
    method && method.kind === "method" && method.exported,
    `class method missing: ${JSON.stringify(outline.symbols)}`,
  );
  assert(
    method.parameters.length === 2 && method.parameters[1].optional &&
      method.parameters[1].default === "value",
    `structured params: ${JSON.stringify(method.parameters)}`,
  );
  assert(
    method.start_byte ===
        new TextEncoder().encode(source.slice(0, source.indexOf("map<T>")))
          .length && method.body_span.end_byte > method.body_span.start_byte,
    "UTF-8 spans and body range should be exact",
  );
  assert(
    method.doc?.includes("Maps an input"),
    "JSDoc should be attached to the symbol",
  );
  assert(
    twice?.signature.includes("n: number") &&
      twice.parameters[0].type === "number" &&
      twice.modifiers.includes("export"),
    "arrow function signature, params, and export modifier should be indexed",
  );

  const exact = await run("fs_read_symbol", {
    path: "src/box.ts",
    symbol: method.id,
  }, { namespace });
  assert(
    exact.body.includes("return value") && exact.declaration.includes("map<T>"),
    "symbol read should return exact declaration and body",
  );
  const refs = await run(
    "fs_find_refs",
    { name: "twice", path: "src/box.ts" },
    { namespace },
  );
  assert(
    refs.matches.some((r: any) => r.kind === "declaration") &&
      refs.matches.some((r: any) => r.kind === "call"),
    `reference kinds: ${JSON.stringify(refs.matches)}`,
  );

  const dry = await run("fs_patch_symbol", {
    path: "src/box.ts",
    symbol: twice.id,
    operation: "replace_body",
    content: "n * 3",
    expect_sha256: written.sha256,
    dry_run: true,
  }, { namespace });
  assert(
    dry.dry_run && dry.diff.includes("n * 3"),
    "dry-run symbol edit should preview a diff",
  );
  const unchanged = await run("fs_read", { path: "src/box.ts" }, { namespace });
  assert(unchanged.content.includes("n * 2"), "dry-run must not write");
  const invalid = await executeTool("fs_patch_symbol", {
    path: "src/box.ts",
    symbol: twice.id,
    operation: "replace_body",
    content: "n *",
    expect_sha256: written.sha256,
  }, { caps: { namespace } });
  assert(
    !invalid.ok && /introduce syntax error/.test(invalid.error),
    `invalid syntax should be refused: ${
      invalid.ok ? "accepted" : invalid.error
    }`,
  );
  const afterInvalid = await run("fs_read", { path: "src/box.ts" }, {
    namespace,
  });
  assert(
    afterInvalid.content.includes("n * 2"),
    "invalid syntax rejection must not write",
  );
  const changed = await run("fs_patch_symbol", {
    path: "src/box.ts",
    symbol: twice.id,
    operation: "replace_body",
    content: "n * 3",
    expect_sha256: written.sha256,
  }, { namespace });
  assert(
    changed.changed &&
      (await run("fs_read", { path: "src/box.ts" }, { namespace })).content
        .includes("n * 3"),
    "symbol edit should update only the selected body",
  );
  const stale = await executeTool("fs_patch_symbol", {
    path: "src/box.ts",
    symbol: twice.id,
    operation: "replace_body",
    content: "n * 4",
    expect_sha256: written.sha256,
  }, { caps: { namespace } });
  assert(
    !stale.ok && /changed since you read it/.test(stale.error),
    "stale symbol writes must be refused",
  );
});

Deno.test("files: write/read/list/grep/patch/delete inside a sandboxed namespace", async () => {
  const ns = "fs-test";
  const w = await run("fs_write", {
    path: "notes/a.md",
    content: "alpha\nbeta\ngamma\n",
  }, { namespace: ns });
  assert(
    w.created === true && w.bytes === 17 && w.lines === 4,
    `write ${JSON.stringify(w)}`,
  );
  const appended = await run("fs_write", {
    path: "notes/a.md",
    content: "delta\n",
    mode: "append",
  }, { namespace: ns });
  assert(appended.bytes === 23 && appended.created === false, "append");

  const read = await run(
    "fs_read",
    { path: "notes/a.md", offset: 2, limit: 2 },
    { namespace: ns },
  );
  assert(
    read.content === "beta\ngamma" && read.lines === 5 &&
      read.truncated === true,
    `read ${JSON.stringify(read)}`,
  );

  const list = await run("fs_list", { glob: "**/*.md" }, { namespace: ns });
  assert(list.count === 1 && list.dirs.includes("notes"), "list + glob");

  const grep = await run("fs_grep", { pattern: "a$", context: 1 }, {
    namespace: ns,
  });
  assert(
    grep.count >= 2 && grep.matches[0].path === "notes/a.md" &&
      Array.isArray(grep.matches[0].after),
    `grep ${JSON.stringify(grep).slice(0, 200)}`,
  );

  // Exact replacement.
  const patched = await run("fs_patch", {
    path: "notes/a.md",
    edits: [{ old: "beta", new: "BETA" }],
  }, { namespace: ns });
  assert(patched.changed === true && patched.sha256, "edit applied");
  // Dry run never writes.
  const dry = await run("fs_patch", {
    path: "notes/a.md",
    edits: [{ old: "gamma", new: "GAMMA" }],
    dry_run: true,
  }, { namespace: ns });
  assert(dry.dry_run === true, "dry run");
  // Unified diff with a shifted hunk: content anchoring still lands it.
  const unified = await run("fs_patch", {
    path: "notes/a.md",
    patch: "@@ -2,2 +2,2 @@\n-BETA\n+beta\n gamma\n",
  }, { namespace: ns });
  assert(
    unified.applied[0].match === "diff" && unified.applied[0].hunks === 1,
    `unified ${JSON.stringify(unified)}`,
  );
  assert(
    (await run("fs_read", { path: "notes/a.md" }, { namespace: ns })).content
      .includes("beta"),
    "patch content",
  );

  const ambiguous = await run("fs_patch", {
    path: "notes/a.md",
    edits: [{ old: "a", new: "z", replace_all: true }],
  }, { namespace: ns });
  assert(ambiguous.changed, "replace_all allowed");

  // Path traversal is refused before any storage access.
  const escape = await executeTool("fs_read", { path: "../../etc/passwd" }, {
    caps: { namespace: ns },
  });
  assert(
    !escape.ok && /escapes the workspace/.test(escape.error),
    `traversal ${escape.ok ? "allowed" : escape.error}`,
  );

  // Binary round-trip.
  const bytes = new Uint8Array([0, 255, 10, 128]);
  const b64 = btoa(String.fromCharCode(...bytes));
  await run(
    "fs_write",
    { path: "bin/x.dat", content: b64, encoding: "base64" },
    { namespace: ns },
  );
  const bin = await run("fs_read", { path: "bin/x.dat" }, { namespace: ns });
  assert(
    bin.binary === true && bin.encoding === "base64",
    `binary ${JSON.stringify(bin)}`,
  );

  const del = await run("fs_delete", { path: "notes", recursive: true }, {
    namespace: ns,
  });
  assert(del.deleted === 1, `delete ${JSON.stringify(del)}`);
  const missing = await executeTool("fs_read", { path: "notes/a.md" }, {
    caps: { namespace: ns },
  });
  assert(
    !missing.ok && /no such file/.test(missing.error),
    "deleted file is gone",
  );
});

Deno.test("fs_read: large binary content reports when its base64 payload is capped", async () => {
  const ns = `fs-binary-${crypto.randomUUID()}`;
  const piece = new Uint8Array(65_000).fill(255);
  for (let i = 0; i < 5; i++) {
    await run("fs_write", {
      path: "large.bin",
      content: bytesToBase64(piece),
      encoding: "base64",
      ...(i > 0 ? { mode: "append" } : {}),
    }, { namespace: ns });
  }
  const execution = await executeTool("fs_read", {
    path: "large.bin",
    encoding: "base64",
  }, {
    caps: { namespace: ns },
    maxResultBytes: 600_000,
  });
  assert(
    execution.ok,
    `binary read succeeds: ${JSON.stringify(execution).slice(0, 200)}`,
  );
  const result = (execution as ToolExecutionOk).result as any;
  assert(
    result.bytes === 325_000 && result.content.length === 400_000,
    "binary payload obeys the encoded-character cap",
  );
  assert(result.truncated === true, "the binary payload cap is explicit");
});

Deno.test("fs_read: high-offset ranges avoid loading the rest of a chunked file", async () => {
  const path = "rag-engine/ui/styles/main.css";
  const namespace = `fs-range-${crypto.randomUUID()}`;
  const lines = Array.from(
    { length: 4000 },
    (_, i) => `/* line-${i + 1}-${"x".repeat(90)} */`,
  );
  const content = lines.join("\n");
  const bytes = utf8(content);
  const chunkSize = 32 * 1024;
  const chunks = Math.max(1, Math.ceil(bytes.length / chunkSize));
  const prefix = [`t:${namespace}`, "fs", "b", path];
  const values = new Map<string, unknown>();
  const key = (parts: string[]) => JSON.stringify(parts);
  values.set(key([`t:${namespace}`, "fs", "m", path]), {
    path,
    bytes: bytes.length,
    chunks,
    sha: "range-test-sha",
    mtime: Date.now(),
    mime: "text/css",
    lines: lines.length,
    binary: false,
  });
  for (let i = 0; i < chunks; i++) {
    values.set(
      key([...prefix, "c", String(i)]),
      bytesToBase64(bytes.subarray(i * chunkSize, (i + 1) * chunkSize)),
    );
  }
  const readChunks: number[] = [];
  const kv = {
    get: async (parts: string[]) => {
      if (parts.at(-2) === "c") readChunks.push(Number(parts.at(-1)));
      return { value: values.get(key(parts)) ?? null };
    },
  } as unknown as Deno.Kv;

  const execution = await executeTool("fs_read", {
    path,
    offset: 890,
    limit: 10,
  }, { caps: { kv, namespace } });
  assert(execution.ok, `range read succeeds: ${JSON.stringify(execution)}`);
  const result = (execution as ToolExecutionOk).result as any;
  assert(
    result.content === lines.slice(889, 899).join("\n"),
    "range content matches lines 890–899",
  );
  assert(
    result.lines === 4000 && result.start_line === 890 &&
      result.end_line === 899 && result.truncated,
    `range metadata stays file-wide and accurate: ${
      JSON.stringify(result).slice(0, 200)
    }`,
  );
  assert(
    readChunks.length < chunks,
    `range should not fetch every chunk (${readChunks.length}/${chunks})`,
  );
  assert(
    getTool("fs_read")?.timeoutMs === 20_000,
    "fs_read has a longer deadline for remote/chunked storage",
  );
});

Deno.test("workspace checkpoints restore bytes only after explicit current-signature confirmation", async () => {
  const ns = `checkpoint-${crypto.randomUUID()}`;
  await run("fs_write", { path: "src/a.txt", content: "before\n" }, {
    namespace: ns,
  });
  await run("fs_write", {
    path: "assets/blob.bin",
    content: btoa(String.fromCharCode(0, 255)),
    encoding: "base64",
  }, { namespace: ns });
  const checkpoint = await run("ws_checkpoint", { label: "before refactor" }, {
    namespace: ns,
  });
  assert(
    checkpoint.files === 2 && checkpoint.id &&
      checkpoint.expires_in_seconds > 0,
    JSON.stringify(checkpoint),
  );
  await run("fs_write", { path: "src/a.txt", content: "after\n" }, {
    namespace: ns,
  });
  await run("fs_write", { path: "new.txt", content: "new" }, { namespace: ns });
  const changed = await run("fs_list", {}, { namespace: ns });
  const stale = await executeTool("ws_restore", {
    id: checkpoint.id,
    expect_sig: checkpoint.sig,
  }, { caps: { namespace: ns } });
  assert(
    !stale.ok && /workspace changed since confirmation/.test(stale.error),
    "stale confirmation must refuse restore",
  );
  const restored = await run("ws_restore", {
    id: checkpoint.id,
    expect_sig: changed.sig,
  }, { namespace: ns });
  assert(
    restored.restored_files === 2 && restored.sig === checkpoint.sig,
    JSON.stringify(restored),
  );
  const listed = await run("ws_checkpoint_list", {}, { namespace: ns });
  assert(listed.checkpoints.some((c: any) => c.id === restored.safety_checkpoint && c.sig === changed.sig), "automatic safety checkpoint is listed");
  const isolated = await run("ws_checkpoint_list", {}, { namespace: `${ns}-other` });
  assert(isolated.checkpoints.length === 0, "checkpoint list remains tenant-scoped");
  assert(
    (await run("fs_read", { path: "src/a.txt" }, { namespace: ns })).content ===
      "before\n",
    "text bytes restored",
  );
  assert(
    (await run("fs_read", { path: "assets/blob.bin" }, { namespace: ns }))
      .content === btoa(String.fromCharCode(0, 255)),
    "binary bytes restored",
  );
  const missing = await executeTool("fs_read", { path: "new.txt" }, {
    caps: { namespace: ns },
  });
  assert(!missing.ok, "files added after snapshot are removed");
});

Deno.test("batches keep stateful calls in order and parallelise pure ones", async () => {
  const opts = { caps: { namespace: "batch-order-test" } };
  const out = await executeToolCalls([
    {
      id: "1",
      name: "fs_write",
      arguments: { path: "order.txt", content: "first\n" },
    },
    { id: "2", name: "calculate", arguments: { expression: "6*7" } },
    { id: "3", name: "fs_read", arguments: { path: "order.txt" } },
    {
      id: "4",
      name: "memory_write",
      arguments: { text: "batched memory", importance: 0.5 },
    },
    { id: "5", name: "memory_recall", arguments: { query: "batched memory" } },
  ], opts);
  assert(
    out.every((r) => r.execution.ok),
    `all ok: ${JSON.stringify(out.map((r) => r.execution.ok))}`,
  );
  assert(
    ((out[2].execution as any).result?.content ?? "").startsWith("first"),
    "read sees the earlier write",
  );
  assert(
    (out[1].execution as any).result?.value === 42,
    "pure call still computes",
  );
  assert(
    (out[4].execution as any).result?.returned === 1,
    `recall sees the earlier write: ${JSON.stringify(out[4].execution)}`,
  );
});

Deno.test("clipboard: named slots, revisions and undo", async () => {
  const ns = "clip-test";
  await run("clipboard", { op: "set", slot: "draft", text: "one" }, {
    namespace: ns,
  });
  const appended = await run("clipboard", {
    op: "append",
    slot: "draft",
    text: " two",
  }, { namespace: ns });
  assert(appended.rev === 2, "revision increments");
  assert(
    (await run("clipboard", { op: "get", slot: "draft" }, { namespace: ns }))
      .text === "one two",
    "append",
  );
  const undone = await run("clipboard", { op: "undo", slot: "draft" }, {
    namespace: ns,
  });
  assert(undone.text === "one", `undo ${JSON.stringify(undone)}`);
  await run("clipboard", { op: "set", slot: "payload", text: "x" }, {
    namespace: ns,
  });
  const list = await run("clipboard", { op: "list" }, { namespace: ns });
  assert(list.count === 2, `list ${JSON.stringify(list)}`);
  assert(
    (await run("clipboard", { op: "clear", slot: "draft" }, { namespace: ns }))
      .cleared === true,
    "clear",
  );
});

Deno.test("clipboard: undo preserves the remaining slot TTL", async () => {
  const ns = `clip-ttl-${crypto.randomUUID()}`;
  await run("clipboard", {
    op: "set",
    slot: "timed",
    text: "first",
    ttl_seconds: 1,
  }, { namespace: ns });
  await run("clipboard", {
    op: "append",
    slot: "timed",
    text: " second",
    ttl_seconds: 1,
  }, { namespace: ns });
  const undone = await run("clipboard", { op: "undo", slot: "timed" }, {
    namespace: ns,
  });
  assert(undone.text === "first", "undo restores the prior revision");
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const expired = await run("clipboard", { op: "get", slot: "timed" }, {
    namespace: ns,
  });
  assert(
    expired.found === false,
    `undo must not renew the absolute expiry: ${JSON.stringify(expired)}`,
  );
});

Deno.test("task: a durable, deterministic plan board", async () => {
  const ns = "task-test";
  const a = await run("task", {
    op: "add",
    title: "read the repo",
    priority: 1,
  }, { namespace: ns });
  await run("task", { op: "add", title: "ship the toolbox" }, {
    namespace: ns,
  });
  await run("task", { op: "update", id: a.added.id, status: "active" }, {
    namespace: ns,
  });
  const board = await run("task", { op: "list" }, { namespace: ns });
  assert(
    board.total === 2 && board.counts.active === 1,
    `board ${JSON.stringify(board)}`,
  );
  assert(
    board.next.title === "read the repo",
    "next action is the active task",
  );
  await run("task", { op: "update", id: a.added.id, status: "done" }, {
    namespace: ns,
  });
  assert(
    (await run("task", { op: "list" }, { namespace: ns })).next.title ===
      "ship the toolbox",
    "done tasks sink",
  );
  const cleared = await run("task", { op: "clear" }, { namespace: ns });
  assert(
    cleared.cleared === 1 && cleared.remaining === 1,
    "clear removes finished tasks",
  );
});

Deno.test("task board: dependencies schedule work and acceptance evidence gates completion", async () => {
  const ns = `task-gates-${crypto.randomUUID()}`;
  const invalidDue = await executeTool("task", {
    op: "add",
    title: "bad date",
    due: "not-a-date",
  }, { caps: { namespace: ns } });
  assert(
    !invalidDue.ok && /valid ISO-8601/.test(invalidDue.error),
    "invalid due dates are rejected instead of silently dropped",
  );
  const prep = await run("task", { op: "add", title: "prepare API" }, {
    namespace: ns,
  });
  const build = await run("task", {
    op: "add",
    title: "build client",
    depends_on: [prep.added.id],
    acceptance: ["tests pass", "docs updated"],
  }, { namespace: ns });
  let board = await run("task", { op: "list" }, { namespace: ns });
  assert(
    board.next.title === "prepare API" &&
      board.tasks.find((t: any) => t.id === build.added.id).blocked_by[0] ===
        prep.added.id,
    "dependent task is not actionable",
  );
  const blocked = await executeTool("task", {
    op: "update",
    id: build.added.id,
    status: "done",
  }, { caps: { namespace: ns } });
  assert(
    !blocked.ok && /cannot mark task done/.test(blocked.error),
    "dependency blocks completion",
  );
  await run("task", { op: "update", id: prep.added.id, status: "done" }, {
    namespace: ns,
  });
  board = await run("task", { op: "list" }, { namespace: ns });
  assert(
    board.next.title === "build client",
    "dependent becomes next when prerequisite completes",
  );
  const completedPrereq = await run("task", {
    op: "add",
    title: "already complete",
    status: "done",
  }, { namespace: ns });
  const readyTask = await run("task", {
    op: "add",
    title: "new work",
    depends_on: [completedPrereq.added.id],
  }, { namespace: ns });
  assert(
    readyTask.ready === true,
    "a task depending on completed work is immediately ready",
  );
  const blankTitle = await executeTool("task", {
    op: "update",
    id: prep.added.id,
    title: "   ",
  }, { caps: { namespace: ns } });
  assert(
    !blankTitle.ok && /title is required/.test(blankTitle.error),
    "updates cannot erase task titles",
  );
  const missingEvidence = await executeTool("task", {
    op: "update",
    id: build.added.id,
    status: "done",
  }, { caps: { namespace: ns } });
  assert(
    !missingEvidence.ok &&
      /acceptance evidence missing/.test(missingEvidence.error),
    "acceptance criteria require evidence",
  );
  const done = await run("task", {
    op: "update",
    id: build.added.id,
    status: "done",
    verification: [
      {
        criterion: "tests pass",
        evidence: "deno test tests/client_test.ts passed",
      },
      { criterion: "docs updated", evidence: "docs/client.md" },
    ],
  }, { namespace: ns });
  assert(
    done.completion_evidence_recorded === 2,
    "evidence is recorded with completion",
  );

  const left = await run("task", { op: "add", title: "left" }, {
    namespace: ns,
  });
  const right = await run("task", { op: "add", title: "right" }, {
    namespace: ns,
  });
  await run("task", {
    op: "update",
    id: left.added.id,
    depends_on: [right.added.id],
  }, { namespace: ns });
  const cycle = await executeTool("task", {
    op: "update",
    id: right.added.id,
    depends_on: [left.added.id],
  }, { caps: { namespace: ns } });
  assert(
    !cycle.ok && /cycle/.test(cycle.error),
    "dependency cycles are refused",
  );
});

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

// ---------------------------------------------------------------------------
// 5. Web (stubbed transport — never the real network)
// ---------------------------------------------------------------------------

const PAGE = `<!doctype html><html><head><title>Router Docs</title>
<meta name="description" content="How the router works">
<meta property="og:url" content="https://example.test/page">
</head><body>
<nav><a href="/home">Home</a></nav>
<article><h1>Toolbox</h1>
<p>Hello <strong>world</strong>. This page explains the <em>tool plane</em>.</p>
<pre><code>const x = 1;</code></pre>
<ul><li>one</li><li>two</li></ul>
<p><a href="/next">Next page</a></p>
</article>
<script>alert("do not ship me")</script>
</body></html>`;

Deno.test("web_fetch: readable markdown, no chrome, cached and SSRF-guarded", async () => {
  let calls = 0;
  const fetchStub = stubFetch((url) => {
    calls++;
    assert(
      url.startsWith("https://example.test/page"),
      `unexpected fetch ${url}`,
    );
    return new Response(PAGE, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  });
  const page = await run("web_fetch", { url: "https://example.test/page" }, {
    fetch: fetchStub,
  });
  assert(
    page.title === "Router Docs" && page.description === "How the router works",
    `meta ${JSON.stringify(page).slice(0, 300)}`,
  );
  assert(page.content.includes("# Toolbox"), "headings survive");
  assert(
    page.content.includes("**world**") && page.content.includes("_tool plane_"),
    "inline formatting",
  );
  assert(
    page.content.includes("```\nconst x = 1;\n```"),
    "code block preserved",
  );
  assert(
    page.content.includes("- one") && page.content.includes("- two"),
    "lists preserved",
  );
  assert(
    page.content.includes("[Next page](https://example.test/next)"),
    "links absolutised",
  );
  assert(!page.content.includes("do not ship me"), "scripts stripped");
  assert(!page.content.includes("Home"), "navigation stripped");

  const cached = await run("web_fetch", { url: "https://example.test/page" }, {
    fetch: fetchStub,
  });
  assert(cached.cached === true && calls === 1, `cache miss ${calls}`);

  const guarded = await executeTool("web_fetch", {
    url: "http://127.0.0.1:8080/secret",
  }, { caps: { fetch: fetchStub } });
  assert(
    !guarded.ok && /refusing private/.test(guarded.error),
    "private address refused",
  );
  const metadata = await executeTool("web_fetch", {
    url: "http://169.254.169.254/latest/meta-data/",
  }, { caps: { fetch: fetchStub } });
  assert(
    !metadata.ok && /refusing private/.test(metadata.error),
    "metadata service refused",
  );
  const scheme = await executeTool("web_fetch", { url: "file:///etc/passwd" }, {
    caps: { fetch: fetchStub },
  });
  assert(!scheme.ok && /non-HTTP/.test(scheme.error), "non-http refused");
});

Deno.test("http_request: methods, JSON bodies, binary output and response limits", async () => {
  const seen: Array<{ method: string; body: string }> = [];
  const fetchStub = stubFetch((_url, init) => {
    seen.push({ method: String(init?.method), body: String(init?.body ?? "") });
    return new Response(
      JSON.stringify({
        ok: true,
        echoed: JSON.parse(String(init?.body ?? "{}")),
      }),
      { headers: { "content-type": "application/json" } },
    );
  });
  const res = await run("http_request", {
    url: "https://api.example.test/v1/things",
    method: "POST",
    json: { a: 1 },
    headers: { "x-token": "t" },
  }, { fetch: fetchStub });
  assert(
    res.ok === true && res.body.echoed.a === 1,
    `json body ${JSON.stringify(res).slice(0, 300)}`,
  );
  assert(
    seen[0].method === "POST" && seen[0].body === '{"a":1}',
    "request shape",
  );
  assert(res.status === 200 && res.body.ok === true, "response parsed");

  const getBody = await executeTool("http_request", {
    url: "https://api.example.test/v1/things",
    method: "GET",
    body: "not supported",
  }, { caps: { fetch: fetchStub } });
  assert(
    !getBody.ok && /GET requests cannot include a body/.test(getBody.error),
    "GET bodies fail clearly before fetch",
  );

  const binary = Uint8Array.from({ length: 120_000 }, (_, i) => i % 251);
  const binaryExec = await executeTool("http_request", {
    url: "https://api.example.test/v1/blob",
    response: "base64",
    max_bytes: 200_000,
  }, {
    caps: {
      fetch: stubFetch(() =>
        new Response(binary.slice().buffer, {
          headers: { "content-type": "application/octet-stream" },
        })
      ),
    },
    maxResultBytes: 200_000,
  });
  assert(
    binaryExec.ok,
    `base64 response succeeds: ${JSON.stringify(binaryExec).slice(0, 200)}`,
  );
  const binaryResult = (binaryExec as ToolExecutionOk).result as any;
  const decoded = Uint8Array.from(
    atob(binaryResult.body),
    (char) => char.charCodeAt(0),
  );
  assert(
    decoded.length === binary.length && decoded[119_999] === binary[119_999],
    "base64 preserves the complete response, not a truncated prefix",
  );
  assert(
    binaryResult.truncated === false,
    "a complete binary response is not marked truncated",
  );

  const longText = "x".repeat(50_000);
  const textExec = await executeTool("http_request", {
    url: "https://api.example.test/v1/text",
    response: "text",
  }, {
    caps: {
      fetch: stubFetch(() =>
        new Response(longText, { headers: { "content-type": "text/plain" } })
      ),
    },
    maxResultBytes: 60_000,
  });
  assert(
    textExec.ok && (textExec.result as any).body.length <= 40_000 &&
      (textExec.result as any).truncated,
    "text output limits are reported to the caller",
  );
});

Deno.test("web_search: parallel engines, RRF fusion and de-duplication", async () => {
  const DDG =
    `<div class="result"><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fa&amp;rut=x">Alpha result</a></h2>
  <a class="result__snippet" href="#">Alpha snippet</a></div>
  <div class="result"><h2><a rel="nofollow" class="result__a" href="https://example.test/b">Beta result</a></h2>
  <a class="result__snippet" href="#">Beta snippet</a></div>`;
  const fetchStub = stubFetch((url) => {
    if (url.includes("duckduckgo.com/html")) {
      return new Response(DDG, { headers: { "content-type": "text/html" } });
    }
    if (url.includes("wikipedia.org")) {
      return new Response(
        JSON.stringify({
          query: {
            search: [{
              title: "Alpha",
              snippet: "<span>alpha</span> from wikipedia",
            }],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return new Response("nope", { status: 500 });
  });
  const found = await run("web_search", { query: "alpha thing", limit: 5 }, {
    fetch: fetchStub,
  });
  assert(
    found.engines_answered.includes("duckduckgo") &&
      found.engines_answered.includes("wikipedia"),
    `engines ${JSON.stringify(found.engines_answered)}`,
  );
  assert(
    !found.engines_answered.includes("mojeek"),
    "a failing engine is omitted, not fatal",
  );
  assert(found.results.length === 3, `fusion ${JSON.stringify(found.results)}`);
  assert(
    found.results.some((r: any) => r.url === "https://example.test/a"),
    `decoded url: ${JSON.stringify(found.results.map((r: any) => r.url))}`,
  );
  assert(
    found.results[0].score >= found.results[1].score,
    "ranked by fused score",
  );
});

// ---------------------------------------------------------------------------
// 6. Projections, partitioning and compounding
// ---------------------------------------------------------------------------

Deno.test("vendor projections: one registry, four wire formats", () => {
  const openai = toToolSpecs({ names: ["calculate"] }) as any[];
  assert(
    openai.length === 1 && openai[0].function.name === "calculate",
    "openai envelope",
  );
  assert(
    openai[0].function.parameters.properties.expression,
    "openai parameters",
  );

  const strict = toToolSpecs({
    flavor: "openai-strict",
    names: ["data"],
  }) as any[];
  const params = strict[0].function.parameters;
  assert(
    strict[0].function.strict === true && params.additionalProperties === false,
    "strict closes the object",
  );
  assert(params.required.includes("op"), "declared keys required");
  assert(
    !("maxItems" in (params.properties.expressions ?? {})),
    "strict drops unsupported keywords",
  );
  const unionStrict = toStrictSchema({
    type: "object",
    properties: {
      input: {
        type: ["string", "array"],
        items: { type: "string" },
        description: "one or many",
      },
    },
  }) as any;
  const inputBranches = unionStrict.properties.input.anyOf;
  assert(
    inputBranches?.some((b: any) => b.type === "string") &&
      inputBranches?.some((b: any) =>
        b.type === "array" && b.items.type === "string"
      ),
    `strict union must retain string and array alternatives: ${
      JSON.stringify(unionStrict)
    }`,
  );
  const vectorGemini = toToolSpecs({
    flavor: "gemini",
    names: ["embed"],
  }) as any[];
  const vectorProps =
    vectorGemini[0].functionDeclarations[0].parameters.properties;
  assert(
    vectorProps.text.type === "ARRAY" &&
      vectorProps.compare_to.type === "ARRAY",
    `Gemini union should advertise list shape: ${JSON.stringify(vectorProps)}`,
  );

  const anthropic = toToolSpecs({
    flavor: "anthropic",
    names: ["web_fetch"],
  }) as any[];
  assert(
    anthropic[0].input_schema.properties.url &&
      anthropic[0].name === "web_fetch",
    "anthropic shape",
  );

  const gemini = toToolSpecs({ flavor: "gemini", names: ["fs_read"] }) as any[];
  const decl = gemini[0].functionDeclarations[0];
  assert(
    decl.parameters.type === "OBJECT" &&
      decl.parameters.properties.path.type === "STRING",
    `gemini ${JSON.stringify(decl).slice(0, 200)}`,
  );

  const strictRef = toStrictSchema({
    $defs: { a: { type: "string" } },
    type: "object",
    properties: { x: { $ref: "#/$defs/a" } },
  }) as any;
  assert(
    strictRef.$defs.a.type === "string" &&
      strictRef.properties.x.$ref === "#/$defs/a",
    "$ref/$defs preserved",
  );

  const merged = mergeToolDeclarations(
    [{
      type: "function",
      function: {
        name: "calculate",
        description: "mine",
        parameters: { type: "object" },
      },
    }],
    { names: ["calculate", "data"] },
  ) as any[];
  assert(
    merged.length === 2 && merged[0].function.description === "mine" &&
      merged[1].function.name === "data",
    "client declaration wins",
  );
  assert(
    toolPreamble(["web_search"]).includes("web_search"),
    "preamble lists tools",
  );
});

Deno.test("partitioning and auto-resolution", () => {
  const normalized = normalizeToolCalls([
    {
      index: 0,
      id: "c1",
      function: { name: "math.evaluate", arguments: { expression: "1+1" } },
    },
    {
      index: 1,
      function: { name: "get_weather", arguments: '{"city":"Baton Rouge"}' },
    },
  ]);
  assert(
    normalized[0].builtin && normalized[0].resolved === "calculate",
    "alias resolves",
  );
  assert(
    normalized[0].arguments === '{"expression":"1+1"}',
    "object arguments stringified",
  );
  assert(
    !normalized[1].builtin && normalized[1].id.length > 0,
    "client tool + synthesised id",
  );

  const batch = [
    { function: { name: "calculate", arguments: "{}" } },
    { function: { name: "get_weather", arguments: "{}" } },
  ];
  const mixed = partitionToolCalls(batch, { clientNames: ["get_weather"] });
  assert(
    mixed.mine.length === 0 && mixed.theirs.length === 2,
    "mixed batch goes back whole",
  );
  const hallucinated = partitionToolCalls(batch);
  assert(
    hallucinated.mine.length === 2 && hallucinated.theirs.length === 0,
    "undeclared names execute, never reach the user",
  );
  assert(
    partitionToolCalls([{ function: { name: "data", arguments: "{}" } }]).mine
      .length === 1,
    "our batch executes",
  );
  const shadowed = partitionToolCalls([{
    function: { name: "Calculate", arguments: "{}" },
  }], { clientNames: ["calculate"] });
  assert(
    shadowed.mine.length === 0,
    "shadowing matched through the normaliser",
  );

  assert(
    resolveAutoToolNames("auto")?.length === DEFAULT_AUTO_TOOLS.length,
    "auto expands",
  );
  assert(
    resolveAutoToolNames(true)?.length === DEFAULT_AUTO_TOOLS.length,
    "boolean expands",
  );
  assert(
    resolveAutoToolNames("all")!.includes("rag_collections"),
    "all includes the long tail",
  );
  assert(
    resolveAutoToolNames("calculate, read_file")?.length === 2,
    "explicit list resolved",
  );
  assert(resolveAutoToolNames(["calculate"])?.length === 1, "array form");
  assert(
    resolveAutoToolNames("router_trace") === null,
    "admin tools cannot be auto-attached",
  );
  assert(resolveAutoToolNames(undefined) === null, "no request, no tools");
  assert(
    resolveAutoToolNames("nope_nope_nope") === null,
    "unresolvable names yield nothing",
  );
});

Deno.test({
  name: "skill memory compounds: Kalman latency + discounted Beta reliability",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const now = Date.now();
    let skill: ToolSkillRecord = emptyToolSkill("calculate", now);
    assert(
      skill.calls === 0 && skill.alpha === 1 && skill.beta === 1,
      "fresh record is the uniform prior",
    );
    for (let i = 0; i < 40; i++) {
      skill = observeToolSkill(skill, { ok: true, ms: 20 }, now + i);
    }
    const healthy = skillSummary(skill, now + 40);
    assert(
      healthy.calls === 40 && healthy.errors === 0 &&
        healthy.success_rate === 1,
      "counters",
    );
    assert(healthy.competence > 0.85, `Wilson floor: ${healthy.competence}`);
    assert(
      healthy.p50_ms > 10 && healthy.p50_ms < 40,
      `Kalman converged: ${healthy.p50_ms}`,
    );
    assert(healthy.p95_ms > healthy.p50_ms, "tail above median");

    for (let i = 0; i < 20; i++) {
      skill = observeToolSkill(skill, {
        ok: false,
        ms: 900,
        code: "TOOL_ERROR",
        error: "upstream 500",
      }, now + 100 + i);
    }
    const broken = skillSummary(skill, now + 200);
    assert(
      broken.errors === 20 && broken.competence < healthy.competence,
      "failures pull it down",
    );
    assert(broken.top_errors[0].code === "TOOL_ERROR", "error codes learned");
    assert(
      observeToolSkill(skill, { ok: true, ms: 25 }, now + 201).last_error ===
        null,
      "success clears last error",
    );

    let repaired = emptyToolSkill("data", now);
    for (let i = 0; i < 10; i++) {
      repaired = observeToolSkill(
        repaired,
        { ok: true, ms: 5, repaired: true },
        now + i,
      );
    }
    assert(
      skillSummary(repaired, now + 10).repair_rate === 1,
      "repair rate tracked separately",
    );

    const stale = skillSummary(skill, now + 48 * 3_600_000);
    assert(
      stale.stale_hours >= 47 && stale.p95_ms > broken.p95_ms,
      "idle tools regain uncertainty",
    );

    const d1 = skillSummary(skill, now, true).competence_draw;
    const d2 = skillSummary(skill, now, true).competence_draw;
    assert(d1 === d2, "deterministic mode does not sample");
    const draws = new Set<number>();
    for (let i = 0; i < 25; i++) {
      draws.add(skillSummary(skill, now).competence_draw);
    }
    assert(draws.size > 1, "sampling mode explores");

    let tuple = observeTupleToolStats({}, { valid: true }, now);
    for (let i = 0; i < 30; i++) {
      tuple = observeTupleToolStats(tuple, { valid: true }, now + i);
    }
    const good = tupleToolCompetence(tuple, now + 30);
    assert(
      good > 0.8 && toolRoutingBonus(tuple, { now: now + 30 }) > 0,
      "valid calls rank high",
    );
    let bad = observeTupleToolStats({}, { valid: false, repaired: true }, now);
    for (let i = 0; i < 30; i++) {
      bad = observeTupleToolStats(bad, { valid: false }, now + i);
    }
    assert(
      tupleToolCompetence(bad, now + 30) < good &&
        toolRoutingBonus(bad, { now: now + 30 }) < 0,
      "mangled calls rank low",
    );
    assert(
      toolRoutingBonus({}, { now }) === 0 && tupleToolCompetence({}, now) === 0,
      "no evidence, no opinion",
    );
  },
});

Deno.test("damage accounting: defaults are not repairs, hints reach the model, caps are reported", async () => {
  const clean =
    (await executeTool("calculate", { expression: "1+1" })) as ToolExecutionOk;
  assert(
    clean.ok && clean.repaired === false &&
      clean.repairs.some((r) => r.endsWith(":default")),
    "defaults are transparent, not damage",
  );
  assert((clean.result as any).value === 2, "the call ran");

  const damaged = (await executeTool(
    "calculate",
    "```json\n{'expression': '6*7'}\n```",
  )) as ToolExecutionOk;
  assert(
    damaged.ok && damaged.repaired && (damaged.result as any).value === 42,
    "fenced payload recovered",
  );

  const clampedExec = (await executeTool("calculate", {
    expressions: new Array(200).fill("1"),
  })) as ToolExecutionOk;
  assert(clampedExec.ok && clampedExec.repaired, "clamping is a repair");
  assert(
    (clampedExec.result as any).count === 64,
    `batch clamped: ${(clampedExec.result as any).count}`,
  );

  const hint = fail(await executeTool("json_querry", {}));
  assert(
    hint.code === "UNKNOWN_TOOL" && hint.suggestions?.[0]?.name === "data",
    `suggestions ${JSON.stringify(hint.suggestions)}`,
  );
  assert(/data/.test(hint.error), `hint in prose: ${hint.error}`);

  const huge = await executeTool(
    "web_fetch",
    { url: "https://example.test/" },
    {
      caps: {
        fetch: stubFetch(() =>
          new Response("x".repeat(3_000_000), {
            headers: { "content-type": "text/plain" },
          })
        ),
      },
      maxResultBytes: 2048,
    },
  );
  assert(huge.ok && huge.truncated, "results are capped, not failed");
});

Deno.test("execution sandbox: deadlines, admin tier and argument caps", async () => {
  registerTool({
    name: "plane_test_slow",
    kind: "compute",
    description:
      "test-only tool that resolves long after its deadline has passed",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    run: (_args, ctx) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ late: true }), 3_000);
        ctx.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve({ aborted: true });
        });
      }),
  });
  try {
    const slow = await executeTool("plane_test_slow", {}, { timeoutMs: 60 });
    assert(
      !slow.ok && slow.code === "TIMEOUT" && slow.ms >= 50,
      `deadline ${JSON.stringify(slow)}`,
    );
    registerTool({
      name: "plane_test_admin",
      kind: "mesh",
      admin: true,
      description: "test-only admin tool",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      run: () => ({ secret: true }),
    });
    const denied = await executeTool("plane_test_admin", {});
    assert(
      !denied.ok && denied.code === "ADMIN_REQUIRED",
      `admin tier ${JSON.stringify(denied)}`,
    );
    const allowed = await executeTool("plane_test_admin", {}, { admin: true });
    assert(allowed.ok, "admin tier admits the secret");
    unregisterTool("plane_test_admin");
  } finally {
    unregisterTool("plane_test_slow");
  }
});

Deno.test("isPrivateProbe matches the guard's address classes", () => {
  for (
    const host of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.9",
      "192.168.1.1",
      "169.254.169.254",
      "localhost",
      "localhost.",
      "foo.internal",
      "[::1]",
      "::",
      "[::ffff:127.0.0.1]",
      "::ffff:7f00:1",
      "fe90::1",
      "febf::1",
      "fc00::1",
      "fd12::1",
      "fec0::1",
      "ff02::1",
    ]
  ) {
    assert(isPrivateProbe(host), `${host} should be private`);
  }
  for (
    const host of [
      "example.com",
      "8.8.8.8",
      "router.test",
      "2001:4860:4860::8888",
      "::ffff:8.8.8.8",
    ]
  ) {
    assert(!isPrivateProbe(host), `${host} should be public`);
  }
});

Deno.test("text-format tool calls: Qwen3-Coder XML, Hermes JSON, bare <function=>", () => {
  const q = parseTextToolCalls(
    "Renaming now.\n<tool_call> <function=fs_rename> <parameter=newpath> myapp/src/styles.module.css <parameter=oldpath> myapp/src/main.module.css </tool_call>",
  );
  assert(
    q?.calls.length === 1 && q.calls[0].name === "fs_rename",
    JSON.stringify(q),
  );
  assert(
    q.calls[0].arguments.newpath === "myapp/src/styles.module.css" &&
      q.calls[0].arguments.oldpath === "myapp/src/main.module.css",
    "params trimmed",
  );
  assert(q.rest === "Renaming now.", "prose kept");
  const typed = parseTextToolCalls(
    "<tool_call>\n<function=fs_read>\n<parameter=path>\na.md\n</parameter>\n<parameter=limit>\n20\n</parameter>\n</function>\n</tool_call>",
  );
  assert(
    typed?.calls[0].arguments.limit === 20 &&
      typed.calls[0].arguments.path === "a.md",
    "closed tags + number typing",
  );
  const h = parseTextToolCalls(
    '<tool_call>{"name": "calculate", "arguments": {"expression": "1+1"}}</tool_call>\n<tool_call>{"name":"time","arguments":"{\\"op\\":\\"now\\"}"}</tool_call>',
  );
  assert(
    h?.calls.length === 2 && h.calls[1].arguments.op === "now",
    "hermes, string arguments",
  );
  const bare = parseTextToolCalls(
    '<function=calculate>{"expression":"2*3"}</function>',
  );
  assert(bare?.calls[0].arguments.expression === "2*3", "bare function JSON");
  assert(
    parseTextToolCalls("no calls here <b>x</b>") === null,
    "plain text is not a call",
  );
});

Deno.test("text-format tool calls: <Function> element + <function_calls>/<invoke> forms", () => {
  const el = parseTextToolCalls(
    'Working.\n<Function name="calculate">{"expression":"3*7"}</Function>',
  );
  assert(
    el?.calls.length === 1 && el.calls[0].name === "calculate" &&
      el.calls[0].arguments.expression === "3*7",
    "element form, JSON body: " + JSON.stringify(el),
  );
  assert(el.rest === "Working.", "prose kept around element form");
  const elp = parseTextToolCalls(
    '<Function name="fs_read"><parameter name="path">a.md</parameter><parameter name="limit">20</parameter></Function>',
  );
  assert(
    elp?.calls[0].arguments.path === "a.md" &&
      elp.calls[0].arguments.limit === 20,
    "element form, named parameters typed: " + JSON.stringify(elp),
  );
  const ela = parseTextToolCalls(
    `<Function name="time" arguments='{"op":"now"}'></Function>`,
  );
  assert(
    ela?.calls[0].arguments.op === "now",
    "element form, arguments attribute: " + JSON.stringify(ela),
  );
  const inv = parseTextToolCalls(
    '<function_calls><invoke name="calculate"><parameter name="expression">1+2</parameter></invoke><invoke name="time"><parameter name="op">now</parameter></invoke></function_calls>',
  );
  assert(
    inv?.calls.length === 2 && inv.calls[0].arguments.expression === "1+2" &&
      inv.calls[1].name === "time",
    "invoke list: " + JSON.stringify(inv),
  );
  const caps = parseTextToolCalls(
    '<TOOL_CALL><FUNCTION=calculate>{"expression":"5*5"}</FUNCTION></TOOL_CALL>',
  );
  assert(
    caps?.calls[0].arguments.expression === "5*5",
    "tags are case-insensitive: " + JSON.stringify(caps),
  );
  assert(
    parseTextToolCalls("the <function> element is prose") === null,
    "bare <function> prose is not a call",
  );
});

Deno.test('text-format tool calls: <|tool_call> dialect with <|"|> string delimiters', () => {
  // The exact shape that leaked into chat prose on 2026-11-12: an fs_patch
  // whose strings are delimited by <|"|> instead of quotes.
  const leaked =
    '<|tool_call>call:fs_patch{edits:[{new:<|"|>NEW BODY<|"|>,old:<|"|>OLD BODY<|"|>}],path:<|"|>index.html<|"|>}';
  const p = parseTextToolCalls(leaked);
  assert(
    p?.calls.length === 1 && p.calls[0].name === "fs_patch",
    "bar dialect lifts: " + JSON.stringify(p),
  );
  assert(p.calls[0].arguments.path === "index.html", "path lifted");
  const edits = p.calls[0].arguments.edits as Array<
    { new: string; old: string }
  >;
  assert(
    Array.isArray(edits) && edits[0].new === "NEW BODY" &&
      edits[0].old === "OLD BODY",
    "edits lifted",
  );
  assert(p.rest === "", "no prose left behind");

  // Multiline string content with braces inside it must not break the match.
  const multi =
    'Patching now.\n<|tool_call>call:fs_patch{edits:[{new:<|"|>\nStar Count: \n2000\nif (x) { y(); }\n<|"|>,old:<|"|>legacy<|"|>}],path:<|"|>index.html<|"|>}';
  const m = parseTextToolCalls(multi);
  assert(
    m?.calls.length === 1 && m.rest === "Patching now.",
    "multiline dialect lifts, prose kept: " + JSON.stringify(m?.rest),
  );
  const mEdits = m.calls[0].arguments.edits as Array<{ new: string }>;
  assert(
    mEdits[0].new.includes("if (x) { y(); }"),
    "braces inside string content survive",
  );

  // No call: prefix, a truncated blob (stream cut), and non-call prose.
  const bare = parseTextToolCalls(
    '<|tool_call>calculate{expression:<|"|>2*3<|"|>}',
  );
  assert(bare?.calls[0].arguments.expression === "2*3", "no-prefix form lifts");
  const cut = parseTextToolCalls(
    '<|tool_call>call:fs_patch{edits:[{new:<|"|>partial',
  );
  assert(
    cut?.calls.length === 1 && cut.calls[0].name === "fs_patch",
    "truncated blob still lifts",
  );
  assert(
    parseTextToolCalls("the <|tool_call> token is prose") === null,
    "opener without a call shape is prose",
  );
});

Deno.test("fs_move: renames files and directories, honours aliases and overwrite", async () => {
  const ns = "move-" + crypto.randomUUID();
  await run("fs_write", { path: "src/main.module.css", content: "a{}" }, {
    namespace: ns,
  });
  await run("fs_write", { path: "src/lib/x.ts", content: "export {}" }, {
    namespace: ns,
  });
  const r = await run("fs_rename", {
    oldpath: "src/main.module.css",
    newpath: "src/styles.module.css",
  }, { namespace: ns });
  assert(r.moved === 1, JSON.stringify(r));
  assert(
    (await run("fs_read", { path: "src/styles.module.css" }, { namespace: ns }))
      .content === "a{}",
    "content moved",
  );
  fail(
    await executeTool("fs_read", { path: "src/main.module.css" }, {
      caps: { namespace: ns },
    }),
  );
  const d = await run("fs_move", { from: "src/lib", to: "lib" }, {
    namespace: ns,
  });
  assert(
    d.moved === 1 &&
      (await run("fs_read", { path: "lib/x.ts" }, { namespace: ns }))
          .content === "export {}",
    "directory moved",
  );
  await run("fs_write", { path: "b.txt", content: "b" }, { namespace: ns });
  fail(
    await executeTool("fs_move", { from: "lib/x.ts", to: "b.txt" }, {
      caps: { namespace: ns },
    }),
  );
  assert(
    (await run("fs_move", { from: "lib/x.ts", to: "b.txt", overwrite: true }, {
      namespace: ns,
    })).moved === 1,
    "overwrite",
  );
});

Deno.test("autoToolsForClass: intent-shaped exposure keeps focus + forged tools", () => {
  const full = [...DEFAULT_AUTO_TOOLS];
  const chat = autoToolsForClass("chat", full);
  assert(
    chat.includes("calculate") && chat.includes("web_search"),
    `chat keeps its focus ${chat.join(",")}`,
  );
  assert(
    chat.includes("fs_patch") && chat.includes("agent_team") &&
      chat.includes("app_debug"),
    `the plane core always rides ${chat.join(",")}`,
  );
  for (
    const name of [
      "code_overview",
      "code_feature",
      "code_file",
      "code_query",
      "code_symbol",
      "code_routes",
      "code_split_plan",
      "code_dependencies",
      "code_tests",
      "code_audit",
      "code_cycles",
    ]
  ) {
    assert(
      chat.includes(name),
      `${name} must be available to chat-class models`,
    );
  }
  const codePreamble = toolPreamble(chat);
  for (
    const guidance of [
      "code_overview",
      "code_query",
      "code_feature",
      "code_file",
      "code_symbol",
      "code_routes",
      "code_split_plan",
      "code_dependencies",
      "code_tests",
      "code_audit",
      "code_cycles",
      "index freshness",
    ]
  ) {
    assert(
      codePreamble.includes(guidance),
      `chat tool preamble must explain ${guidance}`,
    );
  }
  assert(
    !chat.includes("embed") && !chat.includes("clipboard") &&
      !chat.includes("rag_index") && !chat.includes("crypto"),
    `chat sheds the long tail ${chat.join(",")}`,
  );
  assert(
    chat.length < full.length,
    `chat subset is smaller (${chat.length}/${full.length})`,
  );
  const math = autoToolsForClass("math", full);
  assert(
    math.includes("calculate") && math.includes("crypto") &&
      math.includes("fs_read"),
    `math focus ${math.join(",")}`,
  );
  assert(
    autoToolsForClass("code", full).length === full.length,
    "code keeps the full set",
  );
  assert(
    autoToolsForClass("nonsense-class", full).length === full.length,
    "unknown class keeps the full set",
  );
  // Forged (dynamic) tools ride along in every subset.
  registerTool({
    name: "shape_probe_dynamic",
    kind: "compute",
    dynamic: true,
    deterministic: true,
    description: "test-only dynamic tool",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    run: () => ({ ok: true }),
  });
  try {
    const withDyn = autoToolsForClass("chat", [...full, "shape_probe_dynamic"]);
    assert(
      withDyn.includes("shape_probe_dynamic"),
      "dynamic tools ride along in subsets",
    );
  } finally {
    unregisterTool("shape_probe_dynamic");
  }
});
