// Chat-settings revamp acceptance tests (Packet B — tests FIRST).
// Covers: execution-level declared-set enforcement (TOOL_NOT_DECLARED),
// server mode logging (trace attrs + turn log line), kono_preamble toggle
// (server directions), kono_tests acceptance checks (hasVerifier wire +
// prompt injection), and the decideCompute gate that blocks a best-of-n knob.
//
// Run: deno test --unstable-kv -A tests/chat_settings_packet_b_test.ts
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { app } from "../main.ts";
import { getTrace, startTrace } from "../trace.ts";
import { decideCompute } from "../learning/compute.ts";
import { acceptanceChecks, hasVerifierFor, turnLogLine } from "../routes/chat/turn-meta.ts";
import { executeTool } from "../tool-plane/execute.ts";
import { registerTool, unregisterTool } from "../tools.ts";
import { declaredToolNames, executeOwnedToolCalls } from "../routes/dispatch/guard.ts";
import { runTracedTool } from "../engine/dispatch/normalize.ts";
import { registryResponse } from "./registry_fixture.ts";
import type { Context } from "hono";

// KV keeps a long-lived resource open; background skill writes may outlive a test.
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

function fakeContext(): Context {
  return { req: { header: (_name: string) => undefined } } as unknown as Context;
}

// ---- decideCompute gating: the exact gate a best-of-n knob would have to force ----

Deno.test("packet B: decideCompute escalates only with a verifier, high variance, no stream", () => {
  const high = { alpha: 2, beta: 1 }; // Beta(2,1) variance 0.0556 > 0.015
  const low = { alpha: 50, beta: 50 }; // variance ~0.0025 < 0.015
  const base = { taskClass: "code" as const, stream: false };
  assertEquals(
    decideCompute({ ...base, ...high, hasVerifier: true, armCompute: "best_of_n" }).mode,
    "best_of_n",
    "verifier + high variance + arm best_of_n → best_of_n",
  );
  assertEquals(
    decideCompute({ ...base, ...high, hasVerifier: true, armCompute: "best_of_n" }).n,
    2,
    "best_of_n hardcodes n: 2",
  );
  assertEquals(
    decideCompute({ ...base, ...high, hasVerifier: false, armCompute: "best_of_n" }).mode,
    "single",
    "no verifier → single even when the arm asks for best-of-n",
  );
  assertEquals(
    decideCompute({ ...base, ...high, hasVerifier: true, armCompute: "single" }).mode,
    "verify_retry",
    "verifier + high variance → verify_retry when the arm does not ask for best-of-n",
  );
  assertEquals(
    decideCompute({ ...base, ...high, hasVerifier: false, armCompute: "single" }).mode,
    "single",
    "no verifier + high variance → single",
  );
  assertEquals(
    decideCompute({ ...base, ...high, hasVerifier: true, armCompute: "best_of_n", stream: true }).mode,
    "single",
    "streaming answers cannot escalate — stream forces single",
  );
  assertEquals(
    decideCompute({ ...base, ...low, hasVerifier: true, armCompute: "best_of_n" }).mode,
    "single",
    "confident posterior → single even with a verifier and a best-of-n arm",
  );
  assertEquals(
    decideCompute({ ...base, ...low, hasVerifier: true, armCompute: "verify_retry" }).mode,
    "verify_retry",
    "arm verify_retry escalates even on a confident posterior",
  );
});

// ---- hasVerifier wire: kono_tests is what makes a code turn verifiable ----

Deno.test("packet B: acceptanceChecks trims, drops empties, and caps at 20", () => {
  assertEquals(acceptanceChecks(["  Clicking Save shows a toast  ", "", "   ", "Empty name is rejected"]), ["Clicking Save shows a toast", "Empty name is rejected"], "trim + drop empties");
  assertEquals(acceptanceChecks([]), [], "empty stays empty");
  assertEquals(acceptanceChecks(undefined), [], "missing stays empty");
  assertEquals(acceptanceChecks("not an array"), [], "a non-array is not checks");
  assertEquals(acceptanceChecks(Array.from({ length: 25 }, (_, i) => `check ${i}`)).length, 20, "capped at 20");
});

Deno.test("packet B: hasVerifierFor treats kono_tests as the verifier for code turns", () => {
  assertEquals(hasVerifierFor("code", ["clicking Save shows a toast"]), true, "code + checks → verifier");
  assertEquals(hasVerifierFor("code", []), false, "code without checks → no verifier");
  assertEquals(hasVerifierFor("code", undefined), false, "code without kono_tests → no verifier");
  assertEquals(hasVerifierFor("chat", ["a check"]), false, "checks do not make a chat turn verifiable");
  assertEquals(hasVerifierFor("math", []), true, "math is verifiable without checks");
  assertEquals(hasVerifierFor("json", []), true, "json is verifiable without checks");
  assertEquals(hasVerifierFor("tool", []), true, "tool is verifiable without checks");
});

// ---- turn log line: one line per turn, modes + derived settings ----

Deno.test("packet B: turnLogLine carries modes and every derived setting on one line", () => {
  const line = turnLogLine({
    modes: ["find", "fix"],
    rounds: 64,
    gate: "always",
    gateRounds: 10,
    continueOn: true,
    tools: 42,
    readonly: false,
    preamble: true,
    rag: true,
    tests: 2,
    hasVerifier: true,
    compute: "verify_retry",
    traceId: "abc123",
  });
  assert(!line.includes("\n"), "the turn log is a single line");
  for (const part of [
    "modes=find,fix", "rounds=64", "gate=always+10", "continue=true", "tools=42",
    "preamble=true", "rag=true", "tests=2", "has_verifier=true", "compute=verify_retry", "trace=abc123",
  ]) {
    assertStringIncludes(line, part, `log line must carry ${part}: ${line}`);
  }
  const readOnly = turnLogLine({
    modes: ["find"], rounds: 64, gate: "off", gateRounds: 0, continueOn: true,
    tools: 42, readonly: true, preamble: true, rag: true, tests: 0,
    hasVerifier: false, compute: "single", traceId: "def456",
  });
  assertStringIncludes(readOnly, "readonly", "a read-only turn must say so in the log line");
  assertStringIncludes(readOnly, "gate=off", "gate off must read gate=off, not gate=off+0");
});

// ---- declared-set enforcement, unit level ----

Deno.test("packet B: executeTool refuses a call outside the declared set without running it", async () => {
  let runs = 0;
  const name = "packet_b_probe_write";
  registerTool({
    name, kind: "compute", description: "test-only write probe",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
    run: () => { runs++; return { wrote: true }; },
  });
  try {
    const refused = await executeTool(name, { path: "x.txt" }, { declared: ["calculate"] });
    assert(!refused.ok && refused.code === "TOOL_NOT_DECLARED", `must refuse, got ${JSON.stringify(refused)}`);
    assertStringIncludes(refused.error ?? "", name, "refusal must name the tool");
    assertStringIncludes(refused.error ?? "", "not in this turn's declared tool set", "refusal must say why");
    assertEquals(runs, 0, "a refused tool must never run");
    const allowed = await executeTool(name, { path: "x.txt" }, { declared: ["calculate", name] });
    assert(allowed.ok && runs === 1, `a declared tool must execute, got ${JSON.stringify(allowed)} runs=${runs}`);
    const unknown = await executeTool("packet_b_zzzqqqx", {}, { declared: ["calculate"] });
    assert(!unknown.ok && unknown.code === "UNKNOWN_TOOL", `a genuinely unresolvable name keeps UNKNOWN_TOOL, got ${JSON.stringify(unknown)}`);
    // A fuzzy near-miss resolves to a real tool first (pre-existing repair),
    // so it is refused as that tool, not as unknown: the resolver repaired
    // "packet_b_no_such_tool" to forge_tool, which is not declared.
    const nearMiss = await executeTool("packet_b_no_such_tool", {}, { declared: ["calculate"] });
    assert(!nearMiss.ok && nearMiss.code === "TOOL_NOT_DECLARED" && nearMiss.tool === "forge_tool",
      `a fuzzy near-miss is refused as its resolved tool, got ${JSON.stringify(nearMiss)}`);
    const unrestricted = await executeTool(name, { path: "x.txt" }, {});
    assert(unrestricted.ok, `no declared set must not enforce, got ${JSON.stringify(unrestricted)}`);
    assertEquals(runs, 2, "no declared set means no enforcement (REST/compile callers unchanged)");
  } finally {
    unregisterTool(name);
  }
});

Deno.test("packet B: runTracedTool refuses an undeclared call and never escalates it to REPEATED_CALL", async () => {
  let runs = 0;
  const name = "packet_b_probe_write_rest";
  registerTool({
    name, kind: "compute", description: "test-only write probe for the REST entry",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
    run: () => { runs++; return { wrote: true }; },
  });
  try {
    const ac = new AbortController();
    const span = startTrace("packet-b-test");
    const c = fakeContext();
    const first = await runTracedTool(c, span, { id: "t1", name, arguments: { path: "x.txt" } }, { locals: {}, signal: ac.signal, declared: ["calculate"] });
    assert(!first.ok && first.code === "TOOL_NOT_DECLARED", `first must refuse, got ${JSON.stringify(first)}`);
    assertEquals(runs, 0, "a refused tool must never run");
    const second = await runTracedTool(c, span, { id: "t2", name, arguments: { path: "x.txt" } }, { locals: {}, signal: ac.signal, declared: ["calculate"] });
    assert(!second.ok && second.code === "TOOL_NOT_DECLARED", `a refused call must not be guard-recorded into REPEATED_CALL, got ${JSON.stringify(second)}`);
    assertEquals(runs, 0, "still never run");
  } finally {
    unregisterTool(name);
  }
});

Deno.test("packet B: declaredToolNames extracts spec names the way the grader does", () => {
  const names = declaredToolNames([
    { type: "function", function: { name: "fs_read", parameters: {} } },
    { function: { name: "Calculate" } },
    { name: "bare_name" },
    null,
    "not-an-object",
  ]);
  assert(names.has("fs_read") && names.has("calculate") && names.has("bare_name"), `names: ${[...names]}`);
  assertEquals(names.size, 3, "nulls and non-objects contribute no names");
});

Deno.test("packet B: executeOwnedToolCalls refuses an undeclared write in a batch while a declared call runs", async () => {
  let runs = 0;
  const name = "packet_b_probe_write_batch";
  registerTool({
    name, kind: "compute", description: "test-only write probe for the chat entry",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
    run: () => { runs++; return { wrote: true }; },
  });
  try {
    const ac = new AbortController();
    const outcome = await executeOwnedToolCalls([
      { id: "c1", name, arguments: { path: "x.txt" } },
      { id: "c2", name: "calculate", arguments: { expression: "17*3" } },
    ], {
      signal: ac.signal,
      declaredTools: [{ type: "function", function: { name: "calculate", parameters: { type: "object", properties: {} } } }],
    });
    assertEquals(outcome.loop, true, "the plane still owns the batch");
    assertEquals(outcome.executed.length, 2, "one entry per call");
    const refused = outcome.executed.find((e) => e.name === name);
    assert(refused && !refused.ok && refused.code === "TOOL_NOT_DECLARED", `write must be refused, got ${JSON.stringify(refused)}`);
    const calc = outcome.executed.find((e) => e.name === "calculate");
    assert(calc && calc.ok, `declared calculate must run, got ${JSON.stringify(calc)}`);
    assertEquals(runs, 0, "the refused write must never run");
    const msg = outcome.messages.find((m) => m.tool_call_id === "c1");
    const content = JSON.parse(String(msg?.content ?? "{}"));
    assertEquals(content.code, "TOOL_NOT_DECLARED", "the model must see the refusal code in its tool message");
    assertStringIncludes(String(content.error ?? ""), "not in this turn's declared tool set");
  } finally {
    unregisterTool(name);
  }
});

Deno.test("packet B: executeOwnedToolCalls without a declared set keeps the old behavior", async () => {
  let runs = 0;
  const name = "packet_b_probe_write_open";
  registerTool({
    name, kind: "compute", description: "test-only write probe, unrestricted",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
    run: () => { runs++; return { wrote: true }; },
  });
  try {
    const ac = new AbortController();
    const outcome = await executeOwnedToolCalls(
      [{ id: "c1", name, arguments: { path: "x.txt" } }],
      { signal: ac.signal },
    );
    assert(outcome.executed[0]?.ok === true && runs === 1, `no declared set → no enforcement, got ${JSON.stringify(outcome.executed)} runs=${runs}`);
  } finally {
    unregisterTool(name);
  }
});

// ---- end-to-end chat tests: mocked upstream, real Hono app ----

const realFetch = globalThis.fetch;
const encoder = new TextEncoder();

function installMock(responder: (url: string, init?: RequestInit) => Response) {
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return Promise.resolve(responder(url, init));
  }) as typeof globalThis.fetch;
}

function restoreMock() {
  globalThis.fetch = realFetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** One healthy endpoint; every POST to it is recorded and answered in order. */
function scripted(good: string, respond: (payload: any, call: number) => Response, seen?: any[]) {
  return (url: string, init?: RequestInit) => {
    if (!init || init.method !== "POST") return jsonResponse({ data: [] });
    if (url !== good) return jsonResponse({ error: "dead" }, 503);
    const payload = JSON.parse(String(init.body));
    const call = seen?.length ?? 0;
    seen?.push(payload);
    return respond(payload, call);
  };
}

function sseOf(deltas: Array<Record<string, unknown>>, finish = "stop"): Response {
  const lines = [
    ...deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const l of lines) ctrl.enqueue(encoder.encode(l));
      ctrl.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function toolCallCompletion(name: string, args: string, id = "call_plane_1"): Response {
  return jsonResponse({
    id: "mock", object: "chat.completion", created: 1,
    choices: [{
      index: 0, finish_reason: "tool_calls",
      message: {
        role: "assistant", content: null,
        tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
      },
    }],
  });
}

function multiCallCompletion(calls: Array<{ name: string; args: string; id: string }>): Response {
  return jsonResponse({
    id: "mock", object: "chat.completion", created: 1,
    choices: [{
      index: 0, finish_reason: "tool_calls",
      message: {
        role: "assistant", content: null,
        tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args } })),
      },
    }],
  });
}

function answerCompletion(content: string): Response {
  return jsonResponse({
    id: "mock", object: "chat.completion", created: 1,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
  });
}

const AUTH: Record<string, string> = {
  authorization: `Bearer ${Deno.env.get("ROUTER_API_KEY") ?? "testkey"}`,
};

function chatRequest(body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request("https://router.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...AUTH, ...headers },
    body: JSON.stringify(body),
  });
}

async function asJson(res: Response): Promise<any> {
  return await res.json() as any;
}

let healthyUrl: string | null = null;
async function pickHealthyUrl(): Promise<string> {
  if (healthyUrl) return healthyUrl;
  const data = await (await registryResponse()).json();
  const list = data.data as Array<{ url: string }>;
  healthyUrl = list[Math.floor(list.length * 0.63)]?.url ?? list[0].url;
  return healthyUrl!;
}

function rootAttrs(traceId: string): Record<string, unknown> {
  const spans = getTrace(traceId)?.spans ?? [];
  const root = spans.find((s) => s.name === "chat.completions");
  if (!root) throw new Error(`no chat.completions root span in trace ${traceId}: ${spans.map((s) => s.name).join(",")}`);
  return root.attrs as Record<string, unknown>;
}

test("packet B e2e: a read-only turn refuses an undeclared fs_write while a declared calculate runs", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, (_p, call) =>
    call === 0
      ? multiCallCompletion([
        { name: "fs_write", args: '{"path": "__kono_packet_b_probe.txt", "content": "must not be written"}', id: "call_write" },
        { name: "calculate", args: '{"expression": "17*3"}', id: "call_calc" },
      ])
      : answerCompletion("Write refused; calculation done."), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: false,
      kono_tools: ["fs_read", "calculate", "web_search"],
      kono_rounds: 4, kono_gate: "off", kono_modes: ["find"],
      messages: [{ role: "user", content: "Hello, what can you do?" }],
    }));
    const data = await asJson(res);
    if (data.kono?.degraded === true) throw new Error(`degraded: ${JSON.stringify(data.kono)}`);
    if (data.choices?.[0]?.message?.content !== "Write refused; calculation done.") {
      throw new Error(`final answer ${JSON.stringify(data.choices?.[0]?.message)}`);
    }
    const executed = data.kono?.tools_executed as Array<{ tool: string; ok: boolean; code?: string }> | undefined;
    if (!executed || executed.length !== 2) throw new Error(`tools_executed ${JSON.stringify(executed)}`);
    const write = executed.find((e) => e.tool === "fs_write");
    if (!write || write.ok !== false || write.code !== "TOOL_NOT_DECLARED") {
      throw new Error(`fs_write must be refused with TOOL_NOT_DECLARED, got ${JSON.stringify(write)}`);
    }
    const calc = executed.find((e) => e.tool === "calculate");
    if (!calc || calc.ok !== true) throw new Error(`declared calculate must run, got ${JSON.stringify(calc)}`);
    // The model sees the refusal in its tool message on the next round.
    const second = seen[1];
    if (!second) throw new Error("no continuation upstream call");
    const toolMsgs = (second.messages as any[]).filter((m) => m.role === "tool");
    const writeMsg = toolMsgs.find((m) => m.name === "fs_write");
    if (!writeMsg || !String(writeMsg.content).includes("TOOL_NOT_DECLARED")) {
      throw new Error(`model must see TOOL_NOT_DECLARED, got ${JSON.stringify(toolMsgs)}`);
    }
    const calcMsg = toolMsgs.find((m) => m.name === "calculate");
    if (!calcMsg || !String(calcMsg.content).includes("51")) throw new Error(`calculate result missing: ${JSON.stringify(toolMsgs)}`);
    // Server logging: trace root span carries modes + derived settings.
    const attrs = rootAttrs(data.kono.trace_id);
    assertEquals(attrs["kono.modes"], "find", `kono.modes attr: ${JSON.stringify(attrs)}`);
    assertEquals(attrs["kono.derived.rounds"], 4, "derived rounds 4");
    assertEquals(attrs["kono.derived.gate"], "off", "read-only turn derives gate off");
    assertEquals(attrs["kono.derived.readonly"], true, "read-only turn is marked readonly");
    // Three tools were declared; an admin context adds retire_tool, so the
    // count is env-dependent (3 without the admin secret, 4 with it unset).
    assert((attrs["kono.derived.tools"] as number) >= 3, `at least the three declared tools: ${JSON.stringify(attrs)}`);
    const upstreamNames = ((seen[0].tools ?? []) as any[]).map((t) => t.function?.name);
    for (const n of ["fs_read", "calculate", "web_search"]) {
      assert(upstreamNames.includes(n), `upstream must be shown ${n}: ${JSON.stringify(upstreamNames)}`);
    }
    assert(!upstreamNames.includes("fs_write"), "fs_write must never be shown to the model in a read-only turn");
  } finally {
    restoreMock();
  }
});

test("packet B e2e: modes land on the trace with the merged derived settings", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () => answerCompletion("done"), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: false, tools: "auto",
      kono_modes: ["find", "fix"], kono_rounds: 64, kono_gate: "auto", kono_gate_rounds: 6,
      messages: [{ role: "user", content: "hi" }],
    }));
    const data = await asJson(res);
    if (data.kono?.degraded === true) throw new Error(`degraded: ${JSON.stringify(data.kono)}`);
    const attrs = rootAttrs(data.kono.trace_id);
    assertEquals(attrs["kono.modes"], "find,fix", `kono.modes attr: ${JSON.stringify(attrs)}`);
    assertEquals(attrs["kono.derived.rounds"], 64, "derived rounds 64");
    assertEquals(attrs["kono.derived.gate"], "auto", "derived gate auto");
    assertEquals(attrs["kono.derived.gate_rounds"], 6, "derived gate rounds 6");
    assertEquals(attrs["kono.derived.readonly"], false, "full-tools turn is not readonly");
    assertEquals(typeof attrs["kono.derived.tools"], "number", "derived tool count is a number");
    assert((attrs["kono.derived.tools"] as number) > 10, "auto tools declare the full plane");
  } finally {
    restoreMock();
  }
});

test("packet B e2e: kono_tests are injected as acceptance criteria and flip has_verifier on a code turn", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () => answerCompletion("sorted"), seen));
  try {
    const body = {
      model: "free:smart", stream: false, tools: "auto",
      kono_tests: ["Clicking Save shows a toast", "Empty name is rejected"],
      messages: [{ role: "user", content: "Write a function that sorts a list of numbers" }],
    };
    const res = await app.fetch(chatRequest(body));
    const data = await asJson(res);
    if (data.kono?.degraded === true) throw new Error(`degraded: ${JSON.stringify(data.kono)}`);
    const sysMsgs = (seen[0].messages as any[]).filter((m) => m.role === "system");
    const checksMsg = sysMsgs.find((m) => String(m.content).includes("[Acceptance checks for this turn]"));
    if (!checksMsg) throw new Error(`checks never reached the model: ${JSON.stringify(sysMsgs.map((m) => String(m.content).slice(0, 120)))}`);
    assertStringIncludes(String(checksMsg.content), "Clicking Save shows a toast", "first check must be in the message");
    assertStringIncludes(String(checksMsg.content), "Empty name is rejected", "second check must be in the message");
    const attrs = rootAttrs(data.kono.trace_id);
    assertEquals(attrs["kono.has_verifier"], true, "code + kono_tests → has_verifier true");
    assertEquals(attrs["kono.derived.tests"], 2, "two acceptance checks recorded");
  } finally {
    restoreMock();
  }
});

test("packet B e2e: the same code turn without kono_tests has no verifier and no checks message", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () => answerCompletion("sorted"), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: false, tools: "auto",
      messages: [{ role: "user", content: "Write a function that sorts a list of numbers" }],
    }));
    const data = await asJson(res);
    if (data.kono?.degraded === true) throw new Error(`degraded: ${JSON.stringify(data.kono)}`);
    const sysMsgs = (seen[0].messages as any[]).filter((m) => m.role === "system");
    if (sysMsgs.some((m) => String(m.content).includes("[Acceptance checks for this turn]"))) {
      throw new Error("checks message must not appear without kono_tests");
    }
    const attrs = rootAttrs(data.kono.trace_id);
    assertEquals(attrs["kono.has_verifier"], false, "code without kono_tests → has_verifier false");
    assertEquals(attrs["kono.derived.tests"], 0, "zero acceptance checks recorded");
  } finally {
    restoreMock();
  }
});

test("packet B e2e (stream): a read-only turn refuses an undeclared fs_write in the SSE tool_round frame", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, (_p, call) =>
    call === 0
      ? sseOf([{
        tool_calls: [{
          index: 0, id: "call_s1", type: "function",
          function: { name: "fs_write", arguments: '{"path": "__kono_packet_b_probe.txt", "content": "must not be written"}' },
        }],
      }], "tool_calls")
      : sseOf([{ content: "Write refused." }], "stop"), seen));
  try {
    const res = await app.fetch(chatRequest({
      model: "free:smart", stream: true,
      kono_tools: ["fs_read", "calculate", "web_search"],
      kono_rounds: 4, kono_gate: "off", kono_modes: ["find"],
      messages: [{ role: "user", content: "Hello, what can you do?" }],
    }));
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    if (!res.headers.get("content-type")?.includes("text/event-stream")) throw new Error("not SSE");
    const text = await res.text();
    const frames = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
    const rounds = frames.filter((f) => f.kono?.type === "tool_round" && f.kono.stage !== "running");
    if (rounds.length !== 1) throw new Error(`expected one completed tool_round frame, got ${rounds.length}`);
    const refused = rounds[0].kono.tools?.[0];
    if (!refused || refused.name !== "fs_write" || refused.ok !== false || refused.code !== "TOOL_NOT_DECLARED") {
      throw new Error(`SSE frame must carry the refusal, got ${JSON.stringify(rounds[0].kono.tools)}`);
    }
    if (!String(refused.result ?? "").includes("TOOL_NOT_DECLARED")) {
      throw new Error(`SSE frame result must carry the refusal text, got ${JSON.stringify(refused.result)}`);
    }
    const content = frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("");
    if (!content.includes("Write refused.")) throw new Error(`final content ${JSON.stringify(content)}`);
  } finally {
    restoreMock();
  }
});

test("packet B e2e: kono_preamble:true keeps the tool preamble in the upstream messages", async () => {
  const good = await pickHealthyUrl();
  const seen: any[] = [];
  installMock(scripted(good, () => answerCompletion("done"), seen));
  try {
    await app.fetch(chatRequest({
      model: "free:smart", stream: false, tools: "auto", kono_preamble: true,
      messages: [{ role: "user", content: "hi" }],
    }));
    if (seen.length < 1) throw new Error("no upstream call");
    if (!seen[0].messages.some((m: any) => m.role === "system" && String(m.content).includes("You have server-side tools executed by the kono-router tool plane."))) {
      throw new Error(`preamble missing with kono_preamble:true: ${JSON.stringify(seen[0].messages)}`);
    }
  } finally {
    restoreMock();
  }
});
