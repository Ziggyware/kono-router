// Canonical tool-call parser (tool-plane/call-parser.ts): one output type
// for all five dialects — native structured, hermes-json, function-xml,
// attributed-xml, bar-token — plus the per-site policy pins that keep every
// migrated call site byte-identical to its historical reading.
// Run: deno test --unstable-kv -A tests/call_parser_test.ts
import {
  canonicalArgumentsText,
  mergeToolCalls,
  parseStructuredToolCall,
  parseStructuredToolCalls,
  parseToolCalls,
  synthesizeCallId,
  toolCallView,
  toOpenAiToolCall,
  wireToolCall,
} from "../tool-plane/call-parser.ts";
import { parseTextToolCalls } from "../tools-text.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, `${message}: ${a} !== ${e}`);
}

Deno.test("canonical parser: native dialect (nested, flat, parameters fallback)", () => {
  const nested = parseToolCalls([
    { index: 3, id: "c1", type: "function", function: { name: "calculate", arguments: '{"expression":"1+1"}' } },
    { function: { name: "time", arguments: { op: "now" } } },
  ], { toolRound: 2 });
  assert(nested && nested.rest === "", "structured batch parses");
  eq(nested.calls[0], {
    id: "c1", index: 3, position: 0, name: "calculate",
    arguments: '{"expression":"1+1"}', dialect: "native", round: 2,
  }, "nested call keeps id/index/round, arguments stay raw text");
  assert(nested.calls[1].id === undefined && nested.calls[1].index === 1, "missing id stays absent for caller synthesis");
  eq(nested.calls[1].arguments, { op: "now" }, "object arguments stay objects (no repair/stringify)");

  // Flat spelling + parameters fallback (tool-plane historical semantics).
  const flat = parseStructuredToolCalls([
    { name: "fs_read", parameters: { path: "a.md" } },
    { name: "fs_read", arguments: null, parameters: { path: "b.md" } },
    { name: "fs_read", parameters: "not-an-object" },
    { name: "fs_read" },
  ]);
  eq(flat.map((c) => c.arguments), [{ path: "a.md" }, { path: "b.md" }, {}, {}], "parameters fallback only as plain object");
  eq(flat.map((c) => c.position), [0, 1, 2, 3], "positions track the batch");

  // Message object carrying tool_calls, and a single bare call.
  eq(parseToolCalls({ role: "assistant", tool_calls: [{ function: { name: "time", arguments: "{}" } }] })?.calls[0].name,
    "time", "message envelope");
  eq(parseToolCalls({ name: "time", arguments: "{}" })?.calls.length, 1, "single call object");
});

Deno.test("canonical parser: native malformed, empty, duplicate", () => {
  eq(parseToolCalls([]), null, "empty batch is no calls");
  eq(parseToolCalls("plain prose, no calls"), null, "prose is no calls");
  eq(parseToolCalls(null), null, "null is no calls");
  eq(parseToolCalls(42), null, "scalar is no calls");
  const mixed = parseStructuredToolCalls([
    null, "calculate", [], { function: { arguments: "{}" } }, { name: "" },
    { function: { name: "calculate", arguments: "{}" } },
    { function: { name: "calculate", arguments: "{}" } },
    { id: "", function: { name: "time", arguments: "{}" } },
  ]);
  eq(mixed.map((c) => [c.name, c.position]), [["calculate", 5], ["calculate", 6], ["time", 7]],
    "non-calls and nameless dropped, duplicates kept, positions unrenumbered");
  assert(mixed[2].id === "", "empty-string id is kept (caller synthesis keys on ??, not truthiness)");
  // A nested-but-nameless function object does not fall back to the flat name
  // under the default policy — the historical partition reading.
  eq(parseStructuredToolCall({ name: "flat", function: { arguments: "{}" } }), null, "nested nameless wins over flat name");
});

Deno.test("canonical parser: per-site policies preserve historical readings", () => {
  // Host intake: trimmed names, function.arguments only.
  const intake = parseStructuredToolCalls([
    { function: { name: "  calculate  ", arguments: "{}", parameters: { x: 1 } } },
    { name: "   " },
    { name: "time", parameters: { op: "now" } },
  ], { trimName: true, argumentKeys: ["function.arguments"] });
  eq(intake.map((c) => [c.name, c.arguments]), [["calculate", "{}"], ["time", {}]],
    "intake trims, drops blank, ignores parameters");

  // Direct execute: nameless kept, non-string name stringified, args key.
  const direct = parseStructuredToolCall({ tool: 7, args: { a: 1 } }, {
    requirePlainObject: false, requireName: false, stringifyName: true,
    nameKeys: ["function.name", "name", "tool"],
    argumentKeys: ["function.arguments", "arguments", "args"],
  });
  eq([direct?.name, direct?.arguments], ["7", { a: 1 }], "direct-execute policy");
  eq(parseStructuredToolCall([], {
    requirePlainObject: false, requireName: false, stringifyName: true,
    nameKeys: ["function.name", "name", "tool"],
    argumentKeys: ["function.arguments", "arguments", "args"],
  })?.name, "", "array entry kept nameless for UNKNOWN_TOOL");

  // Compiler plan: tool outranks function.name; a non-string tool decides
  // (name "") instead of falling through; parameters of any type count.
  const plan = parseStructuredToolCall(
    { tool: 5, function: { name: "calculate" }, parameters: "raw" },
    {
      requireName: false, nameKeys: ["tool", "function.name"],
      argumentKeys: ["args", "arguments", "function.arguments", "parameters"],
      parametersObjectOnly: false,
    },
  );
  eq([plan?.name, plan?.arguments], ["", "raw"], "plan-grammar policy");

  // Dangling scan: stringified id/name, "tool" fallback only when absent.
  const danglingOpts = {
    requirePlainObject: false, requireName: false, stringifyId: true, stringifyName: true,
    nameKeys: ["nested-function.name", "name"] as const, nameFallback: "tool",
    argumentKeys: ["nested-function.arguments"] as const, defaultArguments: "",
  };
  eq(parseStructuredToolCall({ id: 0, function: { name: "" }, name: "flat" }, danglingOpts)?.name, "",
    "explicit empty nested name does not fall back");
  eq(parseStructuredToolCall({ id: "x" }, danglingOpts)?.name, "tool", "absent name falls back");
  eq(parseStructuredToolCall({ id: 0, name: "flat" }, danglingOpts)?.id, "0", "numeric id stringified");

  // Checkpoint render: first string name, "unknown" fallback.
  const renderOpts = {
    requirePlainObject: false, requireName: false,
    nameKeys: ["nested-function.name", "name"] as const,
    nameSelection: "first-string" as const, nameFallback: "unknown",
    argumentKeys: ["nested-function.arguments"] as const, defaultArguments: "",
  };
  eq(parseStructuredToolCall({ function: { name: 5 }, name: "flat" }, renderOpts)?.name, "flat",
    "non-string nested name skipped for flat string");
  eq(parseStructuredToolCall([], renderOpts)?.name, "unknown", "array entry renders unknown");

  // RAG reconstruction: nested only — a flat name is not a call.
  eq(parseStructuredToolCall({ id: "x", name: "flat", arguments: "{}" }, {
    requirePlainObject: false, nameKeys: ["nested-function.name"],
    argumentKeys: ["nested-function.arguments"], defaultArguments: undefined,
  }), null, "flat call not reconstructed");
});

Deno.test("canonical parser: hermes-json dialect", () => {
  const parsed = parseToolCalls(
    'Working.\n<tool_call>{"name": "calculate", "arguments": {"expression": "1+1"}}</tool_call>\n' +
    '<tool_call>{"name":"time","arguments":"{\\"op\\":\\"now\\"}"}</tool_call> done',
  );
  assert(parsed, "hermes calls parse");
  eq(parsed.calls.map((c) => [c.name, c.dialect, c.index]),
    [["calculate", "hermes-json", 0], ["time", "hermes-json", 1]], "dialect + order tagged");
  eq(parsed.calls[1].arguments, { op: "now" }, "string arguments decoded by the adapter");
  eq(parsed.rest, "Working.\n\n done", "prose outside calls kept (historical rest joining)");
  // Array body and function-nested JSON body are the same envelope.
  eq(parseToolCalls('<tool_call>[{"name":"a","arguments":{}},{"function":{"name":"b","arguments":{}}}]</tool_call>')
    ?.calls.map((c) => c.name), ["a", "b"], "array + nested-function JSON bodies");
  // Malformed JSON body is not a call; the text stays prose.
  eq(parseToolCalls("<tool_call>{not json}</tool_call>"), null, "malformed hermes body is prose");
  eq(parseToolCalls('<tool_call>{"arguments":{}}</tool_call>'), null, "nameless hermes body is prose");
});

Deno.test("canonical parser: function-xml dialect (Qwen nested + bare)", () => {
  const qwen = parseToolCalls(
    "Renaming now.\n<tool_call> <function=fs_rename> <parameter=newpath> myapp/src/styles.module.css <parameter=oldpath> myapp/src/main.module.css </tool_call>",
  );
  eq(qwen?.calls.map((c) => [c.name, c.dialect]), [["fs_rename", "function-xml"]], "qwen nested tagged");
  eq(qwen?.calls[0].arguments,
    { newpath: "myapp/src/styles.module.css", oldpath: "myapp/src/main.module.css" }, "parameter children typed/trimmed");
  eq(qwen?.rest, "Renaming now.", "prose kept");

  const bare = parseToolCalls('<function=calculate>{"expression":"2*3"}</function>');
  eq([bare?.calls[0].dialect, bare?.calls[0].arguments], ["function-xml", { expression: "2*3" }], "bare function JSON");
  const typed = parseToolCalls(
    "<tool_call>\n<function=fs_read>\n<parameter=path>\na.md\n</parameter>\n<parameter=limit>\n20\n</parameter>\n</function>\n</tool_call>",
  );
  eq(typed?.calls[0].arguments, { path: "a.md", limit: 20 }, "closed parameter tags + number typing");
  eq(parseToolCalls("<function=calculate>not json</function>"), null, "malformed bare body is prose");
  eq(parseToolCalls("the <function> element is prose"), null, "bare <function> prose is not a call");
});

Deno.test("canonical parser: attributed-xml dialect (element + invoke)", () => {
  const el = parseToolCalls('Working.\n<Function name="calculate">{"expression":"3*7"}</Function>');
  eq([el?.calls[0].name, el?.calls[0].dialect, el?.rest],
    ["calculate", "attributed-xml", "Working."], "element form");
  eq(parseToolCalls('<Function name="fs_read"><parameter name="path">a.md</parameter><parameter name="limit">20</parameter></Function>')
    ?.calls[0].arguments, { path: "a.md", limit: 20 }, "element named parameters");
  eq(parseToolCalls(`<Function name="time" arguments='{"op":"now"}'></Function>`)?.calls[0].arguments,
    { op: "now" }, "arguments attribute");
  const inv = parseToolCalls(
    '<function_calls><invoke name="calculate"><parameter name="expression">1+2</parameter></invoke>' +
    '<invoke name="time"><parameter name="op">now</parameter></invoke></function_calls>',
  );
  eq(inv?.calls.map((c) => [c.name, c.dialect]),
    [["calculate", "attributed-xml"], ["time", "attributed-xml"]], "invoke list, duplicates/order kept");
  eq(parseToolCalls('<invoke name="time"><parameter name="op">now</parameter></invoke>')?.calls[0].name,
    "time", "bare invoke");
  eq(parseToolCalls('<Function>{"expression":"1"}</Function>'), null, "nameless element is prose");
});

Deno.test("canonical parser: bar-token dialect", () => {
  const leaked =
    '<|tool_call>call:fs_patch{edits:[{new:<|"|>NEW BODY<|"|>,old:<|"|>OLD BODY<|"|>}],path:<|"|>index.html<|"|>}';
  const parsed = parseToolCalls(leaked);
  eq([parsed?.calls[0].name, parsed?.calls[0].dialect, parsed?.rest],
    ["fs_patch", "bar-token", ""], "bar dialect tagged, no prose left");
  eq((parsed?.calls[0].arguments as { path: string }).path, "index.html", "delimited strings lifted");
  const multi = parseToolCalls(
    'Patching now.\n<|tool_call>call:fs_patch{edits:[{new:<|"|>\nif (x) { y(); }\n<|"|>,old:<|"|>legacy<|"|>}],path:<|"|>index.html<|"|>}',
  );
  assert(multi?.rest === "Patching now.", "multiline bar call keeps prose");
  eq(parseToolCalls('<|tool_call>calculate{expression:<|"|>2*3<|"|>}')?.calls[0].arguments,
    { expression: "2*3" }, "no call: prefix");
  eq(parseToolCalls('<|tool_call>call:fs_patch{edits:[{new:<|"|>partial')?.calls[0].name,
    "fs_patch", "truncated blob still lifts");
  eq(parseToolCalls("the <|tool_call> token is prose"), null, "opener without call shape is prose");
});

Deno.test("canonical parser: mixed dialects in one prose block, order preserved", () => {
  const parsed = parseToolCalls(
    'Plan: <|tool_call>call:time{op:<|"|>now<|"|>} then ' +
    '<tool_call>{"name":"calculate","arguments":{"expression":"1+1"}}</tool_call> and ' +
    '<function=fs_read>{"path":"a.md"}</function> finally ' +
    '<invoke name="web_search"><parameter name="query">kono</parameter></invoke> end.',
  );
  eq(parsed?.calls.map((c) => [c.name, c.dialect, c.position]), [
    ["time", "bar-token", 0],
    ["calculate", "hermes-json", 1],
    ["fs_read", "function-xml", 2],
    ["web_search", "attributed-xml", 3],
  ], "every dialect lifted once, in appearance order");
  assert(parsed && parsed.rest.startsWith("Plan:") && parsed.rest.endsWith("end."), "surrounding prose kept");
  // Duplicate identical text calls are both kept (dedupe is the guard's job).
  eq(parseToolCalls('<function=time>{}</function><function=time>{}</function>')?.calls.length, 2,
    "duplicate text calls kept");
});

Deno.test("canonical parser: compat shape + views + streaming accumulation", () => {
  // parseTextToolCalls keeps its exact historical shape (no dialect key).
  const compat = parseTextToolCalls('<function=calculate>{"expression":"2*3"}</function>');
  eq(compat, { calls: [{ name: "calculate", arguments: { expression: "2*3" } }], rest: "" },
    "compat wrapper strips the dialect tag");

  const call = parseStructuredToolCall({ id: "c9", index: 4, function: { name: "calculate", arguments: { expression: "1" } } })!;
  eq(toOpenAiToolCall(call), {
    index: 4, id: "c9", type: "function",
    function: { name: "calculate", arguments: '{"expression":"1"}' },
  }, "openai wire view");
  eq(canonicalArgumentsText({ ...call, arguments: '{"a":1}' }), '{"a":1}', "string arguments pass through unrepaired");
  eq(synthesizeCallId(2, 3), "call_2_3", "deterministic id");
  eq(synthesizeCallId(-1, 1.9), "call_0_1", "id synthesis clamps/floors");

  eq(toolCallView({ id: "x", function: { name: "time", arguments: "{}" } }),
    { id: "x", name: "time", arguments: "{}" }, "flat view of a native call");
  eq(toolCallView({ function: {} }), { id: undefined, name: "tool", arguments: "" }, "view fallbacks");
  eq(toolCallView({ name: "flat", arguments: "{}" }, ""),
    { id: undefined, name: "", arguments: "" }, "view reads nested fields only");
  eq(toolCallView(undefined), { id: undefined, name: "tool", arguments: "" }, "view of nothing");

  // Message-history wire normalization keeps extras, defaults type/arguments.
  eq(wireToolCall({ id: "c1", extra: 1, function: { name: "time", arguments: { op: "now" } } }),
    { id: "c1", extra: 1, function: { name: "time", arguments: '{"op":"now"}' }, type: "function" },
    "wire normalization");
  eq(wireToolCall({ name: "flat", arguments: "{}" }),
    { name: "flat", arguments: "{}", type: "function", function: { arguments: "{}" } },
    "wire normalization does not invent a nested name");

  // Streaming deltas accumulate by index; fragments are not dropped.
  const acc = new Map();
  mergeToolCalls(acc, [{ index: 0, id: "c1", type: "function", function: { name: "calc", arguments: '{"expr' } }]);
  mergeToolCalls(acc, [{ index: 0, function: { arguments: 'ession":"1"}' } }, { index: 1, function: { name: "time" } }]);
  eq([...acc.values()], [
    { index: 0, id: "c1", type: "function", function: { name: "calc", arguments: '{"expression":"1"}' } },
    { index: 1, function: { name: "time", arguments: "" } },
  ], "delta fragments concatenate by index");
});
