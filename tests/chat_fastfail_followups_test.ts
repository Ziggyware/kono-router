// deno-lint-ignore-file no-explicit-any
/**
 * Fast-fail follow-ups (docs/TODO.md): F3 reasoning silence budget,
 * F4 consecutive empty completions, F7 save-reason propagation through
 * the real checkpointNow adapter, F8 dispatch-exhaustion provider label,
 * F10 streamed-but-unexecuted tool calls checkpointed as pending, and
 * per-request silenceBudgetMs reaching openUpstream via the attempt
 * signal registry hedge.ts registers into. (F6 is UI-side:
 * tests/chat_activity_test.mjs.)
 *
 * Run: deno test --unstable-kv -A tests/chat_fastfail_followups_test.ts
 */
import { ChatLifetime } from "../routes/chat/lifetime.ts";
import { streamChatSse } from "../routes/chat/stream.ts";
import { loadRunCheckpoint, saveRunCheckpoint, streamedToolCallsToPending } from "../routes/chat/checkpoint.ts";
import { upstreamSilenceBudgetMsForMode } from "../engine/deadline.ts";
import { collectUpstream, openUpstream, registerUpstreamSilenceBudget } from "../engine/dispatch/upstream.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn: async () => { await fn(); }, sanitizeOps: false, sanitizeResources: false });

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const prev = new Map(Object.keys(vars).map((k) => [k, Deno.env.get(k)]));
  try {
    for (const [k, v] of Object.entries(vars)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
    fn();
  } finally {
    for (const [k, v] of prev) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
}

// ---- F3 -------------------------------------------------------------------

test("F3: reasoning mode defaults to 90s silence budget; explicit env wins", () => {
  withEnv({ KONO_UPSTREAM_SILENCE_BUDGET_MS: undefined, KONO_UPSTREAM_SILENCE_BUDGET_REASONING_MS: undefined }, () => {
    assert(upstreamSilenceBudgetMsForMode("reasoning") === 90_000);
    assert(upstreamSilenceBudgetMsForMode("fast") === 30_000);
    assert(upstreamSilenceBudgetMsForMode("smart") === 30_000);
  });
  withEnv({ KONO_UPSTREAM_SILENCE_BUDGET_MS: "5000", KONO_UPSTREAM_SILENCE_BUDGET_REASONING_MS: undefined }, () => {
    assert(upstreamSilenceBudgetMsForMode("reasoning") === 5_000, "global env must win over mode default");
  });
  withEnv({ KONO_UPSTREAM_SILENCE_BUDGET_MS: "5000", KONO_UPSTREAM_SILENCE_BUDGET_REASONING_MS: "45000" }, () => {
    assert(upstreamSilenceBudgetMsForMode("reasoning") === 45_000, "reasoning env wins over global");
    assert(upstreamSilenceBudgetMsForMode("code") === 5_000);
  });
  const life = new ChatLifetime(new AbortController().signal);
  try {
    withEnv({ KONO_UPSTREAM_SILENCE_BUDGET_MS: undefined, KONO_UPSTREAM_SILENCE_BUDGET_REASONING_MS: undefined }, () => {
      life.selectMode("reasoning");
      assert(life.silenceBudgetMs === 90_000, `lifetime must carry reasoning budget, got ${life.silenceBudgetMs}`);
      life.selectMode("fast");
      assert(Number(life.silenceBudgetMs) === 30_000);
    });
  } finally { life.dispose(); }
});

// ---- silence forward --------------------------------------------------------

test("silence forward: registered per-attempt budget reaches readIdleBody", async () => {
  const realFetch = globalThis.fetch;
  const enc = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  globalThis.fetch = (() =>
    Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }))) as typeof fetch;
  const outer = new AbortController();
  // Env default is 30s; only the registered 80ms can cut this in time.
  const unregister = registerUpstreamSilenceBudget(outer.signal, 80);
  try {
    const upP = openUpstream("https://up.test/v1/chat/completions", {}, { model: "x", messages: [] }, outer.signal);
    const prose = "A complete introductory explanation that passes the sixty-four character commit threshold cleanly.";
    controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: prose } }] })}\n\n`));
    const up = await upP;
    const t0 = performance.now();
    let err: unknown = null;
    try { await collectUpstream(up); } catch (e) { err = e; }
    assert(/TIMEOUT_UPSTREAM_SILENCE: 80ms/.test(String((err as Error)?.message ?? err)),
      `registered budget must abort the tail, got ${err}`);
    assert(performance.now() - t0 < 2000, "must cut at the registered budget, not the 30s env default");
  } finally {
    unregister();
    outer.abort(new Error("cleanup"));
    try { controller.close(); } catch { /* closed */ }
    globalThis.fetch = realFetch;
  }
});

// ---- stream harness (trimmed from chat_fastfail_packet_c_test.ts) ----------

const fakeSpan: any = { traceId: "trace-test", event: () => {}, io: () => {}, end: () => {}, set: () => {}, child: () => fakeSpan };
const candA = { tupleId: "prov-a::model-x", providerId: "prov-a", modelId: "model-x" };

function fakeUp(head: any[], tailDeltas: any[], tailErr?: Error): any {
  return {
    t0: performance.now(), ttftMs: 5, head,
    tail: (async function* () { for (const d of tailDeltas) yield d; if (tailErr) throw tailErr; })(),
    readStatus: undefined,
  };
}

function makeHarness(dispatchQueue: Array<any | Error>, runId = `run-ff-${crypto.randomUUID()}`) {
  const lifetime = new ChatLifetime(new AbortController().signal);
  const tried = new Set<string>();
  const messages: Array<{ role: string; content: unknown }> = [{ role: "user", content: "Say hello." }];
  let dispatchCalls = 0;
  const dispatch = async () => {
    dispatchCalls++;
    const next = dispatchQueue.shift();
    if (next instanceof Error) throw next;
    tried.add(next.cand.tupleId);
    return next;
  };
  const state: any = {
    completionId: "chatcmpl-test", runId, owner: "test-owner", runClaim: "claim-test",
    checkpointSeq: 0, lastCheckpointSavedAt: undefined, resumedToolRound: undefined,
    created: 1, tried, root: fakeSpan, traceHeaders: {}, reqModel: "free:auto",
    wantsStream: true, endpointsAvailable: 2, lastErr: null, lifetime,
    routing: { phase: "routing", tier: 1, tierLabel: "mode-ranked" },
    degradedOpts: (e: unknown) => ({
      id: "chatcmpl-test", created: 1, requestedModel: "free:auto", attempts: tried.size,
      endpoints: 2, lastErr: String(e), stream: true, traceId: "trace-test",
    }),
    endDegraded: () => {},
  };
  const setup: any = {
    artifactBudget: undefined, baseToolChoice: undefined, body: {}, clientToolNames: [],
    completionId: "chatcmpl-test", completionOptions: {}, created: 1, declaredTools: [],
    degradedOpts: state.degradedOpts, dispatch, endDegraded: state.endDegraded,
    learnCtx: { traceId: "trace-test", taskCtx: { taskClass: "general" }, arm: { id: "baseline" },
      armPropensity: 1, tenant: "test", lessons: [], hasVerifier: false, planeActive: false,
      compute: { mode: "single", n: 1, variance: 0, reason: "test" } },
    master: lifetime.master, messages, meta: (_c: any) => ({}), planeActive: false,
    workspaceToolRequired: false, root: fakeSpan, runGate: async () => null,
    stallArtifact: false, stallMax: 0, taskCtx: { taskClass: "general" }, tried,
    agentRoundsNow: () => 0, gateRoundsNow: () => 0, ranked: [],
  };
  const collect = async (): Promise<string> => {
    let out = "";
    try { for await (const frame of streamChatSse(setup, state, {} as any)) out += frame; }
    finally { lifetime.dispose(); }
    return out;
  };
  return { state, collect, dispatchCalls: () => dispatchCalls, runId };
}

// ---- F4 ---------------------------------------------------------------------

test("F4: empty completions count consecutively — usable output resets the cap", async () => {
  const empty = () => ({ cand: candA, up: fakeUp([], []) });
  const lengthTurn = () => ({
    cand: candA,
    up: fakeUp([{ content: "First usable part of the answer, written out in full sentences here." }], [{ finish: "length" }]),
  });
  const final = () => ({
    cand: candA,
    up: fakeUp([{ content: "And the final usable part completes the answer cleanly." }], [{ finish: "stop" }]),
  });
  // Cumulative counting would exhaust at the 4th dispatch (3rd empty overall).
  const h = makeHarness([empty(), empty(), lengthTurn(), empty(), empty(), final()]);
  const out = await h.collect();
  assert(h.dispatchCalls() === 6, `must dispatch 6 times, got ${h.dispatchCalls()}: ${out.slice(0, 400)}`);
  assert(!out.includes("EMPTY_COMPLETION_EXHAUSTED"), `cap must not fire: ${out.slice(0, 400)}`);
  assert(out.includes('"finish_reason":"stop"'), "run must complete normally");
});

// ---- F8 ---------------------------------------------------------------------

test("F8: dispatch exhaustion labels provider, not the tuple id", async () => {
  const h = makeHarness([new Error("HTTP_503: upstream unavailable")]);
  h.state.routing = { phase: "routing", tier: 2, winner: "prov-a::model-x", winnerProvider: "prov-a" };
  const out = await h.collect();
  assert(out.includes("provider prov-a | tuple prov-a::model-x"),
    `provider must be prov-a with tuple separate, got: ${out.slice(0, 600)}`);
  assert(!out.includes("provider prov-a::model-x"), "tuple id must not be mislabeled as provider");
});

// ---- F7 ---------------------------------------------------------------------

test("F7: real checkpointNow adapter propagates the save-failure reason", async () => {
  const runId = `run-ff-${crypto.randomUUID()}`;
  // Another live holder owns the run: the stream loop's save is refused
  // ambiguous, and that reason must reach the error frame (not the
  // generic "checkpoint save failed" the adapter used to collapse to).
  const seeded = await saveRunCheckpoint({
    runId, owner: "test-owner", claim: "other-holder", status: "running",
    messages: [{ role: "user", content: "hi" }], streamedText: "",
  });
  assert(seeded.ok, `seed save failed: ${seeded.reason}`);
  const h = makeHarness([{
    cand: candA,
    up: fakeUp([{ content: "Partial committed answer text before the cutoff. " }], [],
      new Error("TIMEOUT_UPSTREAM_SILENCE: 30000ms")),
  }], runId);
  const out = await h.collect();
  assert(out.includes("run claimed by another live holder"),
    `save reason must surface in the frame, got: ${out.slice(0, 800)}`);
});

// ---- F10 --------------------------------------------------------------------

test("F10: streamedToolCallsToPending keeps client-seen ids and partial args", () => {
  const pending = streamedToolCallsToPending([
    { index: 1, function: { name: "fs_write", arguments: "{\"path\":" } },
    { index: 0, id: "call_abc", function: { name: "fs_read", arguments: "{}" } },
  ], 2);
  assert(pending.length === 2 && pending[0].id === "call_abc" && pending[1].id === "call_1");
  assert(pending[1].arguments === "{\"path\":" && pending[1].round === 3 && pending[1].state === "pending");
});

test("F10: cutoff mid-tool-call checkpoints the call as pending", async () => {
  const h = makeHarness([{
    cand: candA,
    up: fakeUp(
      [{ toolCalls: [{ index: 0, id: "call_streamed_1", type: "function",
        function: { name: "fs_read", arguments: "{\"path\":\"x\"}" } }] }],
      [],
      new Error("TIMEOUT_UPSTREAM_SILENCE: 30000ms"),
    ),
  }]);
  const out = await h.collect();
  assert(out.includes('"type":"resume"'), `must resume, got: ${out.slice(0, 400)}`);
  const cp = await loadRunCheckpoint(h.runId);
  assert(cp, "checkpoint must exist");
  const p = cp!.pendingToolCalls.find((x) => x.id === "call_streamed_1");
  assert(p && p.name === "fs_read" && p.state === "pending",
    `streamed call must be pending in checkpoint, got ${JSON.stringify(cp!.pendingToolCalls)}`);
});
