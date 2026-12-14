// deno-lint-ignore-file no-explicit-any
/**
 * Packet C acceptance tests — fast-fail chat orchestration.
 *
 * Covers the Packet C surface directly (Packet A repro tests, when they
 * land, are the cross-packet acceptance suite; these pin Packet C's own
 * behaviour):
 *  - silence budget env/default + TIMEOUT_UPSTREAM_SILENCE detection
 *  - no-usable-output hard bound: fires, is a timeout (never budget
 *    exhaustion), and is disarmed by the first usable output
 *  - enriched error frames name provider/tuple/tier/attempts/kind in the
 *    message text (the shipped UI renders text only) and as fields
 *  - tail abort with committed text checkpoints + resumes, never errors
 *  - mid-stream error with zero committed text fails over once
 *  - empty completions fail over across providers (try-all directive)
 *
 * Run: deno test --unstable-kv -A tests/chat_fastfail_packet_c_test.ts
 */
import { ChatLifetime } from "../routes/chat/lifetime.ts";
import { streamChatSse } from "../routes/chat/stream.ts";
import {
  enrichChatError,
  enrichedErrorFrame,
  requestError,
} from "../routes/chat/idle.ts";
import {
  isUpstreamSilenceTimeout,
  noUsableOutputHardBoundMs,
  upstreamSilenceBudgetMs,
} from "../engine/deadline.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn: async () => { await fn(); }, sanitizeOps: false, sanitizeResources: false });

function withEnv(key: string, value: string | undefined, fn: () => void): void {
  const prev = Deno.env.get(key);
  try {
    if (value === undefined) Deno.env.delete(key);
    else Deno.env.set(key, value);
    fn();
  } finally {
    if (prev === undefined) Deno.env.delete(key);
    else Deno.env.set(key, prev);
  }
}

// ---- engine/deadline.ts: silence budget + hard bound settings -------------

test("silence budget defaults to 30s, honours env, rejects invalid values", () => {
  withEnv("KONO_UPSTREAM_SILENCE_BUDGET_MS", undefined, () => {
    assert(upstreamSilenceBudgetMs() === 30_000, `default must be 30000, got ${upstreamSilenceBudgetMs()}`);
  });
  withEnv("KONO_UPSTREAM_SILENCE_BUDGET_MS", "5000", () => {
    assert(upstreamSilenceBudgetMs() === 5_000);
  });
  for (const bad of ["", "0", "-1", "NaN"]) {
    withEnv("KONO_UPSTREAM_SILENCE_BUDGET_MS", bad, () => {
      assert(upstreamSilenceBudgetMs() === 30_000, `invalid ${JSON.stringify(bad)} must keep the default`);
    });
  }
});

test("hard bound defaults to 900s (try-all-providers), honours env, rejects invalid values", () => {
  withEnv("KONO_NO_USABLE_OUTPUT_MS", undefined, () => {
    assert(noUsableOutputHardBoundMs() === 900_000, `default must be 900000, got ${noUsableOutputHardBoundMs()}`);
  });
  withEnv("KONO_NO_USABLE_OUTPUT_MS", "45000", () => {
    assert(noUsableOutputHardBoundMs() === 45_000);
  });
  for (const bad of ["", "0", "-1", "NaN"]) {
    withEnv("KONO_NO_USABLE_OUTPUT_MS", bad, () => {
      assert(noUsableOutputHardBoundMs() === 900_000, `invalid ${JSON.stringify(bad)} must keep the default`);
    });
  }
});

test("isUpstreamSilenceTimeout matches only the silence-budget abort", () => {
  assert(isUpstreamSilenceTimeout(new Error("TIMEOUT_UPSTREAM_SILENCE: 30000ms")));
  assert(isUpstreamSilenceTimeout("TIMEOUT_UPSTREAM_SILENCE: 30000ms"));
  assert(!isUpstreamSilenceTimeout(new Error("TIMEOUT_UPSTREAM_FIRST_TOKEN: 20000ms")));
  assert(!isUpstreamSilenceTimeout(new Error("TIMEOUT_NO_USABLE_OUTPUT: no usable output")));
  assert(!isUpstreamSilenceTimeout(new Error("HTTP_503: upstream unavailable")));
  assert(!isUpstreamSilenceTimeout(null));
});

// ---- lifetime.ts: hard bound behaviour -------------------------------------

test("hard bound aborts a run with no usable output as a timeout, not budget exhaustion", async () => {
  const prevWall = Deno.env.get("KONO_RUN_WALL_BUDGET_MS");
  const prevBound = Deno.env.get("KONO_NO_USABLE_OUTPUT_MS");
  try {
    Deno.env.set("KONO_RUN_WALL_BUDGET_MS", "10000");
    Deno.env.set("KONO_NO_USABLE_OUTPUT_MS", "60");
    const t0 = performance.now();
    const life = new ChatLifetime(new AbortController().signal);
    try {
      assert(life.hardBoundMs === 60, `hard bound must be 60ms, got ${life.hardBoundMs}`);
      assert(life.silenceBudgetMs === 30_000, `silence budget must default to 30000, got ${life.silenceBudgetMs}`);
      assert(life.wallBudgetMs === 10_000, "wall budget must stay 10000");
      while (!life.signal.aborted) {
        if (performance.now() - t0 > 1000) throw new Error("hard bound did not fire");
        await delay(5);
      }
      const elapsed = performance.now() - t0;
      assert(elapsed >= 40 && elapsed < 500, `hard bound must fire at ~60ms, fired at ${elapsed}ms`);
      assert(/TIMEOUT_NO_USABLE_OUTPUT/.test(String(life.signal.reason)), String(life.signal.reason));
      assert(!/RUN_BUDGET_EXHAUSTED/.test(String(life.signal.reason)), "hard bound must not masquerade as budget exhaustion");
      assert(life.remainingMs > 9000, `wall budget must be untouched, remaining=${life.remainingMs}`);
    } finally {
      life.dispose();
    }
  } finally {
    if (prevWall === undefined) Deno.env.delete("KONO_RUN_WALL_BUDGET_MS");
    else Deno.env.set("KONO_RUN_WALL_BUDGET_MS", prevWall);
    if (prevBound === undefined) Deno.env.delete("KONO_NO_USABLE_OUTPUT_MS");
    else Deno.env.set("KONO_NO_USABLE_OUTPUT_MS", prevBound);
  }
});

test("first usable output disarms the hard bound; the wall budget still governs", async () => {
  const prevWall = Deno.env.get("KONO_RUN_WALL_BUDGET_MS");
  const prevBound = Deno.env.get("KONO_NO_USABLE_OUTPUT_MS");
  try {
    Deno.env.set("KONO_RUN_WALL_BUDGET_MS", "10000");
    Deno.env.set("KONO_NO_USABLE_OUTPUT_MS", "60");
    const life = new ChatLifetime(new AbortController().signal);
    try {
      life.markUsableOutput();
      assert(life.usableOutputProduced);
      await delay(150);
      assert(!life.signal.aborted, "a run with usable output must survive the hard bound");
      assert(life.remainingMs < 10_000 && life.remainingMs > 9000, "the wall budget keeps ticking");
      life.markUsableOutput(); // idempotent
      assert(!life.signal.aborted);
    } finally {
      life.dispose();
    }
  } finally {
    if (prevWall === undefined) Deno.env.delete("KONO_RUN_WALL_BUDGET_MS");
    else Deno.env.set("KONO_RUN_WALL_BUDGET_MS", prevWall);
    if (prevBound === undefined) Deno.env.delete("KONO_NO_USABLE_OUTPUT_MS");
    else Deno.env.set("KONO_NO_USABLE_OUTPUT_MS", prevBound);
  }
});

test("hard bound is capped at the wall budget", () => {
  const prevWall = Deno.env.get("KONO_RUN_WALL_BUDGET_MS");
  const prevBound = Deno.env.get("KONO_NO_USABLE_OUTPUT_MS");
  try {
    Deno.env.set("KONO_RUN_WALL_BUDGET_MS", "5000");
    Deno.env.set("KONO_NO_USABLE_OUTPUT_MS", "90000");
    const life = new ChatLifetime(new AbortController().signal);
    try {
      assert(life.hardBoundMs === 5000, `hard bound must cap at the 5000ms wall budget, got ${life.hardBoundMs}`);
    } finally {
      life.dispose();
    }
  } finally {
    if (prevWall === undefined) Deno.env.delete("KONO_RUN_WALL_BUDGET_MS");
    else Deno.env.set("KONO_RUN_WALL_BUDGET_MS", prevWall);
    if (prevBound === undefined) Deno.env.delete("KONO_NO_USABLE_OUTPUT_MS");
    else Deno.env.set("KONO_NO_USABLE_OUTPUT_MS", prevBound);
  }
});

// ---- idle.ts: enriched errors + hard-bound request error -------------------

test("enriched error names provider/tuple/tier/attempts/kind in the message text and as fields", () => {
  const ctx = { provider: "prov-a", tuple: "prov-a/model-x", tier: 2, attempts: 3 };
  const enriched = enrichChatError(new Error("TIMEOUT_UPSTREAM_SILENCE: 30000ms"), ctx);
  for (const fact of ["prov-a", "prov-a/model-x", "tier 2", "attempts 3", "kind timeout"]) {
    assert(enriched.message.includes(fact), `message must contain ${JSON.stringify(fact)}: ${enriched.message}`);
  }
  assert(enriched.message.startsWith("TIMEOUT_UPSTREAM_SILENCE"), "original error text must lead so classification survives");
  assert(enriched.provider === "prov-a" && enriched.tuple === "prov-a/model-x");
  assert(enriched.tier === 2 && enriched.attempts === 3 && enriched.kind === "timeout");
  const frame = enrichedErrorFrame(new Error("HTTP_429: rate limit"), ctx);
  const parsed = JSON.parse(frame.slice("data: ".length).trim());
  assert(parsed.error.provider === "prov-a" && parsed.error.tuple === "prov-a/model-x");
  assert(parsed.error.tier === 2 && parsed.error.attempts === 3 && parsed.error.kind === "rate_limit");
  assert(parsed.error.message.includes("prov-a/model-x") && parsed.error.message.includes("kind rate_limit"));
});

test("requestError names the hard bound as a timeout, distinct from budget exhaustion", () => {
  const hardBound = new AbortController();
  hardBound.abort(new Error("TIMEOUT_NO_USABLE_OUTPUT: no usable output within 90000ms of request start"));
  const err = requestError(hardBound.signal).error;
  assert(err.type === "timeout", `hard bound must be a timeout, got ${err.type}`);
  assert(err.message.includes("90s hard bound"), err.message);
  const budget = new AbortController();
  budget.abort(new Error("RUN_BUDGET_EXHAUSTED: 1800000ms shared run wall budget"));
  assert(requestError(budget.signal).error.type === "budget");
});

// ---- stream.ts: tail abort, mid-stream failover, empty-completion cap ------

const fakeSpan: any = {
  traceId: "trace-test",
  event: () => {},
  io: () => {},
  end: () => {},
  set: () => {},
  child: () => fakeSpan,
};

const candA = { tupleId: "prov-a/model-x", providerId: "prov-a", modelId: "model-x" };
const candB = { tupleId: "prov-b/model-y", providerId: "prov-b", modelId: "model-y" };

function fakeUp(head: any[], tailDeltas: any[], tailErr?: Error): any {
  return {
    t0: performance.now(),
    ttftMs: 5,
    head,
    tail: (async function* () {
      for (const d of tailDeltas) yield d;
      if (tailErr) throw tailErr;
    })(),
    readStatus: undefined,
  };
}

function makeHarness(dispatchQueue: Array<any | Error>) {
  const lifetime = new ChatLifetime(new AbortController().signal);
  const tried = new Set<string>();
  const messages: Array<{ role: string; content: unknown }> = [
    { role: "user", content: "Say hello." },
  ];
  let dispatchCalls = 0;
  const dispatch = async () => {
    dispatchCalls++;
    const next = dispatchQueue.shift();
    if (next instanceof Error) throw next;
    // Mirror hedgedDispatch's contract: every attempted tuple is recorded
    // in `tried`, so the stream layer can rely on it for failover.
    tried.add(next.cand.tupleId);
    return next;
  };
  const state: any = {
    completionId: "chatcmpl-test",
    runId: "run-test-1",
    owner: "test-owner",
    checkpointSeq: 0,
    lastCheckpointSavedAt: undefined,
    resumedToolRound: undefined,
    created: 1,
    tried,
    root: fakeSpan,
    traceHeaders: {},
    reqModel: "free:auto",
    wantsStream: true,
    endpointsAvailable: 2,
    lastErr: null,
    lifetime,
    routing: { phase: "routing", tier: 1, tierLabel: "mode-ranked" },
    degradedOpts: (e: unknown) => ({
      id: "chatcmpl-test",
      created: 1,
      requestedModel: "free:auto",
      attempts: tried.size,
      endpoints: 2,
      lastErr: String(e),
      stream: true,
      traceId: "trace-test",
    }),
    endDegraded: () => {},
  };
  const setup: any = {
    artifactBudget: undefined,
    baseToolChoice: undefined,
    body: {},
    clientToolNames: [],
    completionId: "chatcmpl-test",
    completionOptions: {},
    created: 1,
    declaredTools: [],
    degradedOpts: state.degradedOpts,
    dispatch,
    endDegraded: state.endDegraded,
    learnCtx: {
      traceId: "trace-test",
      taskCtx: { taskClass: "general" },
      arm: { id: "baseline" },
      armPropensity: 1,
      tenant: "test",
      lessons: [],
      hasVerifier: false,
      planeActive: false,
      compute: { mode: "single", n: 1, variance: 0, reason: "test" },
    },
    master: lifetime.master,
    messages,
    meta: (_cand: any) => ({}),
    planeActive: false,
    workspaceToolRequired: false,
    root: fakeSpan,
    runGate: async () => null,
    stallArtifact: false,
    stallMax: 0,
    taskCtx: { taskClass: "general" },
    tried,
    agentRoundsNow: () => 0,
    gateRoundsNow: () => 0,
    ranked: [],
  };
  const collect = async (): Promise<string> => {
    let out = "";
    try {
      for await (const frame of streamChatSse(setup, state, {} as any)) out += frame;
    } finally {
      lifetime.dispose();
    }
    return out;
  };
  return { state, collect, dispatchCalls: () => dispatchCalls, tried };
}

test("tail abort on TIMEOUT_UPSTREAM_SILENCE with committed text resumes, never errors", async () => {
  const h = makeHarness([{
    cand: candA,
    up: fakeUp(
      [{ content: "Partial answer text that was committed before the silence. " }],
      [],
      new Error("TIMEOUT_UPSTREAM_SILENCE: 30000ms"),
    ),
  }]);
  const out = await h.collect();
  assert(out.includes('"type":"resume"'), `must emit a resume frame, got: ${out.slice(0, 600)}`);
  assert(!out.includes('"error"'), `must not emit an error frame, got: ${out.slice(0, 600)}`);
  assert(out.includes("data: [DONE]"), "resume still terminates the transport");
});

test("mid-stream error with zero committed text fails over once, then succeeds", async () => {
  const answer = "A complete answer with enough plain text to finish cleanly and finally stop here.";
  const h = makeHarness([
    { cand: candA, up: fakeUp([], [], new Error("HTTP_503: upstream unavailable")) },
    { cand: candB, up: fakeUp([{ content: answer }], [{ finish: "stop" }]) },
  ]);
  const out = await h.collect();
  assert(h.dispatchCalls() === 2, `must dispatch twice (failover once), dispatched ${h.dispatchCalls()} times`);
  assert(h.tried.has("prov-a/model-x"), "the failed tuple must stay in tried so it is not re-picked");
  assert(out.includes(answer), "the failover generation must reach the client");
  assert(out.includes('"finish_reason":"stop"'), "the run must complete normally after failover");
  assert(!out.includes('"error"'), `failover must not surface an error frame, got: ${out.slice(0, 400)}`);
});

test("empty completions fail over across providers past the old cap of 3, then succeed", async () => {
  // Try ALL providers: an empty completion is one provider's failure,
  // not a terminal error. Four empties (past the old Packet C cap of 3)
  // still re-dispatch; the fifth provider's answer reaches the client.
  const answer = "A complete answer with enough plain text to finish cleanly and finally stop here.";
  const empty = () => ({ cand: candA, up: fakeUp([], []) });
  const h = makeHarness([empty(), empty(), empty(), empty(), { cand: candB, up: fakeUp([{ content: answer }], [{ finish: "stop" }]) }]);
  const out = await h.collect();
  assert(h.dispatchCalls() === 5, `must keep trying providers, dispatched ${h.dispatchCalls()} times`);
  assert(out.includes(answer), "the successful generation must reach the client");
  assert(!out.includes("EMPTY_COMPLETION_EXHAUSTED"), `no cap error while providers remain: ${out.slice(0, 600)}`);
  assert(out.includes("data: [DONE]"));
});
