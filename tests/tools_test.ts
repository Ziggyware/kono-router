// deno-lint-ignore-file no-explicit-any
/**
 * Toolbox tests — 6. Projections, partitioning and compounding: vendor wire
 * formats, call partitioning and auto-resolution, and the learning machinery
 * that makes tool knowledge compound. Kernel + capabilities, no network.
 *
 * Split from the former single-file tests/tools_test.ts (Packet 3,
 * cleanup-round-1); this file keeps the original name and holds section 6.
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
  // User 2026-12-21: the code_* navigation layer is retired from the
  // default toolset (duplicates of the fs_* intelligence family).
  for (
    const name of [
      "fs_outline",
      "fs_read_symbol",
      "fs_find_refs",
      "fs_semantic",
    ]
  ) {
    assert(
      chat.includes(name),
      `${name} must be available to chat-class models`,
    );
  }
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
      !chat.includes(name),
      `${name} is retired from auto exposure — navigation is the fs_* family`,
    );
  }
  const codePreamble = toolPreamble(chat);
  for (
    const guidance of [
      "fs_outline",
      "fs_read_symbol",
      "fs_find_refs",
      "fs_semantic",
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
    math.includes("calculate") && math.includes("fs_read"),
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