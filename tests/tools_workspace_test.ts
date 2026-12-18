// deno-lint-ignore-file no-explicit-any
/**
 * Toolbox tests — 3. The virtual workspace: fs_patch, AST file tools, files,
 * fs_read, checkpoints, batches, clipboard, and the task board. No network.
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
  // Refusal, not silent-empty: naming another namespace's checkpoint is
  // denied with NAMESPACE_DENIED (the empty list above is a legitimate
  // own-namespace read — the other namespace simply has no checkpoints).
  const foreignRestore = await executeTool("ws_restore", { id: checkpoint.id, expect_sig: changed.sig }, { caps: { namespace: `${ns}-other` } });
  assert(!foreignRestore.ok && (foreignRestore as { code?: string }).code === "NAMESPACE_DENIED", `cross-namespace restore refused: ${JSON.stringify(foreignRestore)}`);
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
    ttl_seconds: 0.2,
  }, { namespace: ns });
  await run("clipboard", {
    op: "append",
    slot: "timed",
    text: " second",
    ttl_seconds: 0.2,
  }, { namespace: ns });
  const undone = await run("clipboard", { op: "undo", slot: "timed" }, {
    namespace: ns,
  });
  assert(undone.text === "first", "undo restores the prior revision");
  await new Promise((resolve) => setTimeout(resolve, 300));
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
    blankTitle.ok,
    "a blank title on update is ignored (keep the current title), not an error",
  );
  assert(
    (await run("task", { op: "list", include_done: true }, { namespace: ns }))
      .tasks.find((t: any) => t.id === prep.added.id)?.title === "prepare API",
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

Deno.test("fs_read: byte paging survives a rewrite via generation snapshots", async () => {
  const namespace = `fs-gen-${crypto.randomUUID()}`;
  const v1 = "a".repeat(40000);
  const v2 = "b".repeat(30000);
  await run("fs_write", { path: "big.txt", content: v1 }, { namespace });
  const page1 = await run("fs_read", {
    path: "big.txt", byte_offset: 0, byte_length: 16384, encoding: "base64",
  }, { namespace });
  // Rewrite mid-paging: the next page must still come from the v1
  // snapshot, not fail with "file changed during read".
  await run("fs_write", { path: "big.txt", content: v2 }, { namespace });
  const page2 = await run("fs_read", {
    path: "big.txt", byte_offset: 16384, byte_length: 16384,
    encoding: "base64", expect_sha256: page1.sha256,
  }, { namespace });
  assert(page2.sha256 === page1.sha256 && page2.bytes === 40000, "page 2 from v1 snapshot");
  assert(atob(page2.content) === "a".repeat(16384), "page 2 content is v1, not torn v2");
  const fresh = await run("fs_read", { path: "big.txt" }, { namespace });
  assert(fresh.content === v2, "fresh reads see v2");
});
