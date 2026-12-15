// deno-lint-ignore-file no-explicit-any
/**
 * Provider intelligence (user directive 2026-12-14): quickly locate a
 * working provider returning the right type of data; dynamic scoreboard
 * + arena.ai sort order. Seeded acceptance:
 *  - HTML-200 classified wrong_shape and fails over (never content)
 *  - scoreboard ordering updates from real outcomes
 *  - arena prior blending (thin data) + fetch-failure degradation
 *  - hedged top-K race: first correct-shape token wins, losers scored
 *  - exhaustion still total (ordering reorders, never truncates)
 *  - probe gate yields to chat; [ui] scoreboard renders in jsdom
 */
import { classifyResponseShape, shapeFromDeltas } from "../engine/dispatch/shape.ts";
import { classifyFailure, classifyUpstreamHttpError } from "../engine/dispatch/failure.ts";
import { runExhaustive } from "../engine/dispatch/exhaustion.ts";
import {
  applyIntelObservation,
  hedgeTopK,
  intelScore,
  orderByIntel,
  probeGate,
} from "../engine/provider-intel.ts";
import {
  arenaLookup,
  parseArenaRows,
  refreshArenaPrior,
  setArenaPriorForTest,
} from "../engine/arena-prior.ts";
import { hedgedDispatch } from "../routes/dispatch/hedge.ts";
import { loadJsdom } from "./jsdom_harness.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn: async () => { await fn(); }, sanitizeOps: false, sanitizeResources: false });

const rec = (provider: string, model: string, over: any = {}): any => ({
  tuple_id: `${provider}::${model}`, provider_id: provider, model_id: model,
  iq_prior: 0.7, iq_verified: 0.55, supports_reasoning: false, supports_vision: false,
  is_coding_specialist: false, context_window: 128000, ewma_ttft_ms: 2000, ewma_tps: 40,
  alpha_success: 2, beta_failure: 1, success_count: 0, failure_streak: 0,
  cooldown_until: 0, last_probed: 0, last_error: null, ...over,
});
const cand = (provider: string, model: string, smartScore = 0.7): any => ({
  tupleId: `${provider}::${model}`, providerId: provider, modelId: model,
  iqEffective: 0.7, supportsReasoning: false, supportsVision: false, isCodingSpecialist: false,
  contextWindow: 128000, reliabilityDraw: 0.6, ewmaTtftMs: 2000, ewmaTps: 40,
  logTtftMu: Math.log(2000), logTtftSigma: 0.5, expectedFastMs: 8000, smartScore,
  toolCompetence: 0, toolPulls: 0,
});

test("shape classification: json/sse/text/tool ok; html/empty/malformed wrong", () => {
  assert(classifyResponseShape({ status: 200, contentType: "application/json", bodyText: '{"choices":[{"message":{"content":"hi"}}]}' }).shape === "json_completion");
  assert(classifyResponseShape({ status: 200, contentType: "text/event-stream", bodyText: 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n' }).shape === "sse_stream");
  assert(classifyResponseShape({ status: 200, contentType: "text/plain", bodyText: "hello there" }).shape === "plain_text");
  assert(classifyResponseShape({ status: 200, bodyText: '{"choices":[{"message":{"tool_calls":[{"id":"1"}]}}]}' }).shape === "tool_call");
  const html = classifyResponseShape({ status: 200, contentType: "text/html", bodyText: "<!DOCTYPE html><html><body>login</body></html>" });
  assert(html.shape === "html" && !html.ok, "html-200 wrong shape");
  // Mislabeled content-type does not save an HTML body.
  assert(classifyResponseShape({ status: 200, contentType: "application/json", bodyText: "<html><body>oops</body></html>" }).shape === "html");
  assert(classifyResponseShape({ status: 200, bodyText: "   " }).shape === "empty");
  assert(classifyResponseShape({ status: 200, bodyText: '{"foo":1}' }).shape === "json_no_completion");
  assert(classifyResponseShape({ status: 200, bodyText: "data: [DONE]\n" }).shape === "malformed_stream");
  assert(shapeFromDeltas([{ toolCalls: [{ index: 0 }] }]).shape === "tool_call");
  assert(!shapeFromDeltas([{ reasoning: "thinking" }]).ok, "reasoning-only is not an answer");
});

test("HTML-200 is failure class wrong_shape and fails over to next provider", async () => {
  const f = classifyUpstreamHttpError(200, new Headers({ "content-type": "text/html" }),
    "<!DOCTYPE html><html><head><title>Sign in</title></head><body>login</body></html>");
  assert(f.kind === "wrong_shape", `kind ${f.kind}`);
  assert(f.message.startsWith("POISON_SOFTBLOCK:"), f.message);
  assert(classifyFailure(f.message).kind === "wrong_shape", "round-trips through errText");
  assert(classifyFailure(new Error("POISON_SOFTBLOCK: Upstream HTML page instead of a completion")).kind === "wrong_shape");
  assert(classifyFailure(new Error("POISON_EMPTY: Zero content tokens")).kind === "wrong_shape");
  // WAF challenge pages keep their more specific class.
  assert(classifyUpstreamHttpError(403, new Headers({ "cf-mitigated": "challenge" }),
    "<html><title>Just a moment...</title>cloudflare ray id x</html>").kind === "waf_challenge");
  const seen: string[] = [];
  const out = await runExhaustive(
    [{ providerId: "htmlprov", tupleId: "htmlprov::m", modelId: "m" }, { providerId: "good", tupleId: "good::m", modelId: "m" }],
    async (c) => {
      seen.push(c.providerId);
      if (c.providerId === "htmlprov") throw new Error(f.message);
      return "real answer";
    },
  );
  assert(out === "real answer" && seen.join(",") === "htmlprov,good", "wrong_shape fails over, HTML never surfaced");
});

test("scoreboard ordering updates from outcomes (shape + success + latency)", () => {
  const now = Date.now();
  let a = rec("provA", "m1");
  let b = rec("provB", "m1");
  // B repeatedly returns HTML; A succeeds fast with correct shape.
  for (let i = 0; i < 4; i++) {
    b = { ...b, ...applyIntelObservation(b, { ok: false, failureKind: "wrong_shape", shape: "html" }, now), beta_failure: b.beta_failure + 2 };
    a = { ...a, ...applyIntelObservation(a, { ok: true, shape: "sse_stream" }, now), alpha_success: a.alpha_success + 1, success_count: a.success_count + 1, ewma_ttft_ms: 600 };
  }
  assert(b.last_shape === "html" && b.shape_bad_count === 4 && b.last_failure_kind === "wrong_shape");
  assert(intelScore(a, now).score > intelScore(b, now).score + 0.2, "proven correct-shape tuple scores far above HTML tuple");
  const records = new Map([[a.tuple_id, a], [b.tuple_id, b]]);
  const ordered = orderByIntel([cand("provB", "m1"), cand("provA", "m1")], records, { now });
  assert(ordered[0].providerId === "provA", `ordering flipped to working provider: ${ordered.map((c) => c.providerId)}`);
  assert(ordered[1].shapeVerdict === "html" && ordered[1].lastFailureKind === "wrong_shape");
  assert(ordered.length === 2, "ordering never drops candidates (exhaustion preserved)");
  // Failure-class decay: old wrong_shape load fades after 24h.
  const later = intelScore(b, now + 24 * 3600_000);
  assert(later.recentFailureLoad < intelScore(b, now).recentFailureLoad / 4, "failure classes decay");
});

test("arena prior: blending dominates thin data, live dominates with samples; fetch failure degrades", async () => {
  const now = Date.now();
  const thin = rec("provX", "gpt-5");
  const arena = { model: "GPT-5 (High)", rank: 3, rating: 1480 };
  const thinScore = intelScore(thin, now, arena);
  const noArena = intelScore(thin, now);
  assert(thinScore.score > noArena.score + 0.05, `arena prior lifts thin-data tuple ${thinScore.score} vs ${noArena.score}`);
  assert(thinScore.arenaRank === 3);
  const proven = rec("provX", "gpt-5", { intel_samples: 200, alpha_success: 40, beta_failure: 2, success_count: 200 });
  const provenDelta = Math.abs(intelScore(proven, now, arena).score - intelScore(proven, now).score);
  assert(provenDelta < 0.02, `live evidence dominates arena after samples (delta ${provenDelta})`);
  // Lookup matching across naming dialects.
  const prior: any = { source: "test", fetchedAt: now, publishDate: "2026-11-22", entries: [arena, { model: "claude-opus-4-6-thinking", rank: 1, rating: 1505 }] };
  assert(arenaLookup(prior, "openai/gpt-5:free")?.rank === 3, "org/suffix-insensitive match");
  assert(arenaLookup(prior, "claude-opus-4.6")?.rank === 1, "variant-suffix match");
  assert(arenaLookup(prior, "unknown-model-xyz") === undefined);
  // Parse + refresh success, then failure keeps serving cache.
  const parsed = parseArenaRows({ rows: [{ row: { model_name: "GPT-5 (High)", rank: 3, rating: 1480, leaderboard_publish_date: "2026-11-22" } }] });
  assert(parsed.entries[0].rank === 3 && parsed.publishDate === "2026-11-22");
  setArenaPriorForTest(null);
  const okFetch = async () => new Response(JSON.stringify({ rows: [{ row: { model_name: "GPT-5 (High)", rank: 3, rating: 1480 } }] }), { status: 200 });
  const fresh = await refreshArenaPrior(okFetch as any, now);
  assert(fresh?.entries.length === 1, "refresh populates prior");
  const failFetch = async () => { throw new Error("network down"); };
  const degraded = await refreshArenaPrior(failFetch as any, now + 1000);
  assert(degraded?.entries.length === 1 && degraded.error?.includes("network down"), "fetch failure serves stale cache, never throws");
  setArenaPriorForTest(null);
  const empty = await refreshArenaPrior(failFetch as any, now);
  assert(empty === null, "no cache + fetch failure = null prior (live/static order)");
  setArenaPriorForTest(null);
});

test("hedged top-K race: first correct-shape wins, wrong-shape fast loser fails over, losers scored", async () => {
  assert(hedgeTopK(() => undefined) === 2, "default K=2 (paced fan-out)");
  assert(hedgeTopK(() => "1") === 1 && hedgeTopK(() => "99") === 16, "env-tunable, clamped");
  const span: any = { child: () => span, event: () => {}, end: () => {}, run: (fn: any) => fn() };
  const started: string[] = [];
  const losers: string[] = [];
  const up = (text: string): any => ({
    t0: performance.now(), ttftMs: 5, head: [{ content: text }],
    tail: (async function* () {})(),
  });
  const execute = (c: any, signal: AbortSignal): Promise<any> => {
    started.push(c.providerId);
    if (c.providerId === "htmlfast") {
      return Promise.reject(new Error("WRONG_SHAPE: Upstream returned an HTML page instead of a completion (HTTP 200)"));
    }
    if (c.providerId === "good") return new Promise((r) => setTimeout(() => r(up("correct answer")), 700));
    return new Promise((_, rej) => signal.addEventListener("abort", () => rej(signal.reason), { once: true }));
  };
  const order = [cand("htmlfast", "m"), cand("good", "m"), cand("slow", "m"), cand("never", "m")];
  // Memory governor would shrink top-K under test-host RSS; pin it off
  // so the race width under test is the configured default.
  Deno.env.set("KONO_MEM_WARN_MB", "100000");
  Deno.env.set("KONO_MEM_SHED_MB", "100001");
  Deno.env.set("KONO_MEM_CRITICAL_MB", "100002");
  let won;
  try {
    won = await hedgedDispatch(order, "smart", [{ role: "user", content: "hi" }], {},
      new AbortController().signal, new Set(), 4, span, undefined,
      { execute, onHedgeLoss: (c) => losers.push(c.providerId) });
  } finally {
    Deno.env.delete("KONO_MEM_WARN_MB");
    Deno.env.delete("KONO_MEM_SHED_MB");
    Deno.env.delete("KONO_MEM_CRITICAL_MB");
  }
  assert(won.cand.providerId === "good", `winner ${won.cand.providerId}`);
  assert(won.shape?.ok && won.shape.shape === "plain_text", "winner shape verified");
  assert(started.slice(0, 2).join(",") === "htmlfast,good" && started.includes("slow"), `top-K launched in parallel, hedge followed: ${started}`);
  assert(losers.includes("slow"), `loser aborted + scored: ${losers}`);
});

test("exhaustion still total under intel ordering + wrong_shape everywhere", async () => {
  const now = Date.now();
  const records = new Map<string, any>();
  const cands = ["p1", "p2", "p3"].map((p) => {
    const r = rec(p, "m", { intel_samples: 50, beta_failure: 30, last_shape: "html", shape_bad_count: 9 });
    records.set(r.tuple_id, r);
    return cand(p, "m");
  });
  const ordered = orderByIntel(cands, records, { now });
  assert(ordered.length === 3, "low intel score reorders, never truncates");
  const tried: string[] = [];
  let err: any;
  try {
    await runExhaustive(ordered, async (c) => {
      tried.push(c.providerId);
      throw new Error("WRONG_SHAPE: HTML page");
    });
  } catch (e) { err = e; }
  assert(tried.length === 3, `every provider attempted: ${tried}`);
  assert(err?.code === "PROVIDERS_EXHAUSTED" && err.attempts.every((a: any) => a.kind === "wrong_shape"),
    "structured exhaustion names wrong_shape per provider");
});

test("probe gate yields to chat (active + idle tail)", () => {
  const now = Date.now();
  assert(!probeGate({ activeChatRuns: 1, lastChatEndedAt: 0, now }).allowed);
  assert(!probeGate({ activeChatRuns: 0, lastChatEndedAt: now - 1000, now }).allowed, "idle tail");
  assert(probeGate({ activeChatRuns: 0, lastChatEndedAt: now - 60_000, now }).allowed);
  assert(probeGate({ activeChatRuns: 0, lastChatEndedAt: 0, now }).allowed);
});

const jsdom = loadJsdom();
Deno.test({
  name: "[ui] provider scoreboard renders rows + arena citation in jsdom",
  ignore: !jsdom, sanitizeOps: false, sanitizeResources: false,
  fn: async () => {
    const { JSDOM } = jsdom;
    const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
    assert(html.includes('id="tp-providers"'), "scoreboard section in Tools tab");
    assert(html.includes("/ui/provider-scoreboard.js"), "scoreboard script loaded");
    const src = await Deno.readTextFile(new URL("../ui/provider-scoreboard.js", import.meta.url));
    const dom = new JSDOM(`<!DOCTYPE html><body><details id="tp-providers"><div id="tp-providers-body"></div></details></body>`, { runScripts: "outside-only" });
    dom.window.eval(src);
    dom.window.eval(`renderProviderScoreboard({ hedge_top_k: 3, total_tuples: 2,
      arena: { source: "arena.ai leaderboard (test)", fetched_at: "2026-12-14T00:00:00Z", publish_date: "2026-11-22", models: 427 },
      rows: [{ endpoint: "provA", model: "gpt-5", score: 0.812, samples: 42, ttft_ewma_ms: 640,
        shape_verdict: "sse_stream", shape_ok: 40, shape_bad: 1, last_failure_class: "rate_limit", arena_rank: 3, arena_rating: 1480 },
      { endpoint: "provB", model: "m<script>", score: 0.21, samples: 9, ttft_ewma_ms: 9000,
        shape_verdict: "html", shape_ok: 0, shape_bad: 9, last_failure_class: "wrong_shape", arena_rank: null }] })`);
    const text = dom.window.document.querySelector("#tp-providers-body").textContent;
    assert(text.includes("provA") && text.includes("0.812") && text.includes("sse_stream"), text.slice(0, 200));
    assert(text.includes("wrong_shape") && text.includes("#3"), "failure class + arena rank shown");
    assert(text.includes("arena.ai leaderboard") && text.includes("2026-12-14"), "arena source + fetched-at cited");
    assert(!dom.window.document.querySelector("#tp-providers-body script"), "model names escaped");
  },
});
