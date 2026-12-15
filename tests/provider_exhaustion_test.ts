// deno-lint-ignore-file no-explicit-any
/**
 * Try ALL providers before returning any error (user directive
 * 2026-12-13). Seeded acceptance:
 *  - every upstream failure class fails over to the next provider; the
 *    user sees the last provider's success, never an intermediate error
 *  - all providers failing yields ONE structured ProvidersExhaustedError
 *    naming every provider tried + its failure class
 *  - circuit-breaker skips get a final sweep, never dropped
 *  - deadline bounds exhaustion and names untried providers
 *  - mid-stream tail disposition: pre-commit failover, post-commit
 *    checkpoint+resume, for every failure class (not just 429/cutoff)
 *  - [ui] failover progress frame renders "provider X failed, trying
 *    next provider" through the real chat-stream consumer in jsdom,
 *    and errorFrameInfo surfaces the exhaustion payload
 */
import {
  isProvidersExhausted,
  isRetryableElsewhere,
  ProvidersExhaustedError,
  providerExhaustionDeadlineMs,
  runExhaustive,
} from "../engine/dispatch/exhaustion.ts";
import { classifyFailure } from "../engine/dispatch/failure.ts";
import {
  enrichedErrorFrame,
  MAX_EMPTY_COMPLETIONS,
  MAX_MIDSTREAM_FAILOVERS,
  resolveTailError,
  tailErrorDisposition,
} from "../routes/chat/idle.ts";
import { loadJsdom } from "./jsdom_harness.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn: async () => { await fn(); }, sanitizeOps: false, sanitizeResources: false });

const cand = (providerId: string, modelId = "m1") => ({
  providerId,
  modelId,
  tupleId: `${providerId}::${modelId}`,
});

/** One representative thrown error per upstream failure class. */
const CLASS_ERRORS: Array<[string, string]> = [
  ["rate_limit", "HTTP_429: rate limit exceeded"],
  ["upstream", "HTTP_503: service unavailable"],
  ["timeout", "TIMEOUT_FIRST_TOKEN: 6000ms"],
  ["auth", "HTTP_401: invalid api key"],
  ["credits", "HTTP_402: insufficient credits"],
  ["waf_challenge", "HTTP_403: just a moment... cloudflare ray id abc"],
  ["content_policy", "HTTP_403: blocked by upstream safety filter"],
  ["context_length", "HTTP_400: prompt is too long, exceeds the maximum context"],
  ["bad_request", "PROTOCOL_HTTP_422: unknown field temperature2"],
  ["not_found", "HTTP_404: model not found"],
  ["provider_block", "HTTP_403: provider returned error"],
];

test("every failure class is retryable elsewhere; only client abort is terminal", () => {
  for (const [kind, message] of CLASS_ERRORS) {
    const e = new Error(message);
    assert(classifyFailure(e).kind === kind, `${message} classified ${classifyFailure(e).kind}, want ${kind}`);
    assert(isRetryableElsewhere(e), `${kind} must fail over to another provider`);
  }
  assert(!isRetryableElsewhere(new Error("CLIENT_DISCONNECTED")));
});

test("first N providers fail with each class, last succeeds — user sees success", async () => {
  const providers = CLASS_ERRORS.map((_, i) => cand(`prov${i}`));
  const winner = cand("provWinner");
  const seen: string[] = [];
  const result = await runExhaustive([...providers, winner], async (c) => {
    seen.push(c.providerId);
    const idx = providers.indexOf(c);
    if (idx >= 0) throw new Error(CLASS_ERRORS[idx][1]);
    return "the answer";
  });
  assert(result === "the answer");
  assert(seen.length === providers.length + 1, `tried ${seen.length}, want all ${providers.length + 1}`);
  assert(seen[seen.length - 1] === "provWinner");
});

test("all fail — one structured exhaustion error naming every provider + class", async () => {
  const providers = CLASS_ERRORS.map((_, i) => cand(`prov${i}`));
  let caught: unknown;
  try {
    await runExhaustive(providers, async (c) => {
      throw new Error(CLASS_ERRORS[providers.indexOf(c)][1]);
    });
  } catch (e) {
    caught = e;
  }
  assert(isProvidersExhausted(caught), `want ProvidersExhaustedError, got ${caught}`);
  const err = caught as ProvidersExhaustedError;
  assert(err.attempts.length === providers.length);
  assert(err.providers.length === providers.length);
  for (const [i, [kind]] of CLASS_ERRORS.entries()) {
    assert(err.attempts[i].providerId === `prov${i}`);
    assert(err.attempts[i].kind === kind, `attempt ${i} kind ${err.attempts[i].kind} want ${kind}`);
    assert(err.message.includes(`- prov${i}/m1: ${kind}`), `message must name prov${i} ${kind}: ${err.message}`);
    assert(!Number.isNaN(Date.parse(err.attempts[i].tested_at)), "attempt carries test date/time");
  }
  assert(err.message.startsWith("PROVIDERS_EXHAUSTED:"));
  assert(err.toJSON().providers_tried.length === providers.length);
});

test("circuit-breaker skips get a final sweep before any error", async () => {
  const order: string[] = [];
  const result = await runExhaustive(
    [cand("benched"), cand("healthy")],
    async (c) => {
      order.push(c.providerId);
      if (c.providerId === "healthy") throw new Error("HTTP_503: down");
      return "recovered";
    },
    { skip: (c) => c.providerId === "benched" },
  );
  assert(result === "recovered");
  assert(order.join(",") === "healthy,benched", `final sweep order: ${order}`);
});

test("deadline bounds exhaustion and names untried providers", async () => {
  let clock = 0;
  let caught: unknown;
  try {
    await runExhaustive(
      [cand("slow1"), cand("slow2"), cand("never")],
      async () => {
        clock += 600;
        throw new Error("HTTP_503: down");
      },
      { deadlineMs: 1_000, now: () => clock },
    );
  } catch (e) {
    caught = e;
  }
  assert(isProvidersExhausted(caught));
  const err = caught as ProvidersExhaustedError;
  assert(err.deadlineHit, "deadlineHit must be set");
  assert(err.untriedProviders.includes("never"), `untried: ${err.untriedProviders}`);
  assert(providerExhaustionDeadlineMs(() => undefined) === 900_000);
  assert(providerExhaustionDeadlineMs(() => "60000") === 60_000);
});

test("mid-stream death: pre-commit failover, post-commit resume, every class", () => {
  const pre = { streamedText: "", reasoning: "", streamedToolCalls: 0, toolRound: 0, seenCalls: 0 };
  const post = { streamedText: "partial answer", reasoning: "", streamedToolCalls: 0, toolRound: 1, seenCalls: 2 };
  for (const [kind, message] of CLASS_ERRORS) {
    const e = new Error(message);
    assert(tailErrorDisposition(e, pre) === "failover", `${kind} pre-commit must fail over`);
    assert(tailErrorDisposition(e, post) === "resume", `${kind} post-commit must checkpoint+resume`);
    // Even after many failovers (past the old cap of 1/3), still failover.
    assert(resolveTailError(e, pre, 40, false, {}).action === "failover", `${kind} failover #41`);
  }
  assert(MAX_MIDSTREAM_FAILOVERS >= 512 && MAX_EMPTY_COMPLETIONS >= 512,
    "caps are loop guards past provider count, not budgets");
  assert(tailErrorDisposition(new Error("CLIENT_DISCONNECTED"), post) === "fail");
});

test("exhaustion error frame carries provider_attempts + exhausted flag", () => {
  const err = new ProvidersExhaustedError([
    { providerId: "a", tupleId: "a::m", kind: "rate_limit", status: 429, tested_at: "2026-12-15T06:00:00.000Z", detail: "quota" },
    { providerId: "b", tupleId: "b::m", kind: "auth", status: 401, tested_at: "2026-12-15T06:00:01.000Z", detail: "bad key" },
  ]);
  const frame = enrichedErrorFrame(err, { attempts: 2 });
  const j = JSON.parse(frame.replace(/^data: /, ""));
  assert(j.error.exhausted === true);
  assert(j.error.provider_attempts.length === 2);
  assert(j.error.provider_attempts[1].providerId === "b");
  assert(j.error.message.includes("- a: rate_limit (HTTP 429) — tested 2026-12-15T06:00:00.000Z"), j.error.message);
  assert(j.error.message.includes("- b: auth (HTTP 401) — tested 2026-12-15T06:00:01.000Z"), j.error.message);
  assert(j.error.provider_attempts[0].tested_at === "2026-12-15T06:00:00.000Z");
});

const jsdom = loadJsdom();
Deno.test({
  name: "[ui] failover progress + exhaustion payload through real chat-stream consumer",
  ignore: !jsdom,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dom = new jsdom.JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
    const errorInfo = await Deno.readTextFile(new URL("../ui/chat-error-info.js", import.meta.url));
    const stream = await Deno.readTextFile(new URL("../ui/chat-stream.js", import.meta.url));
    const frames = [
      { data: JSON.stringify({ choices: [], kono: { type: "failover", provider: "provA", kind: "rate_limit", message: "provider provA failed (rate_limit), trying next provider", failovers: 1 } }) },
      { data: JSON.stringify({ choices: [{ delta: { content: "hello" }, finish_reason: null }], provider: "provB" }) },
      { data: "[DONE]" },
    ];
    async function* fakeSse() { for (const f of frames) yield f; }
    const progressLog: string[] = [];
    const factory = new Function(
      "document", "sse", "cleanErrorText", "hasRawHttpHeaders", "chatGeneration", "saveConv", "performance",
      `${errorInfo}\n${stream}\nreturn { streamInto, errorFrameInfo };`,
    );
    const api = factory(
      dom.window.document,
      fakeSse,
      (s: unknown) => String(s ?? ""),
      () => false,
      1,
      () => {},
      performance,
    );
    const m: any = { content: "" };
    const k: any = {};
    await api.streamInto(null, true, {
      epoch: 1, t0: performance.now(),
      activity: {}, progress: (s: string) => progressLog.push(s),
      repaint: () => {}, append: (t: string) => { m.content += t; },
      signal: new AbortController().signal, streamSave: { at: 0 },
      degradedHeader: false, k, m,
    });
    assert(progressLog.some((s) => s.includes("provider provA failed (rate_limit), trying next provider")),
      `progress: ${JSON.stringify(progressLog)}`);
    assert(m.content === "hello", `content after failover: ${m.content}`);
    const info = api.errorFrameInfo({
      error: {
        message: "PROVIDERS_EXHAUSTED: all 2 provider(s) tried",
        code: "PROVIDERS_EXHAUSTED", exhausted: true,
        provider_attempts: [{ providerId: "a", kind: "rate_limit" }, { providerId: "b", kind: "auth" }],
        providers_tried: ["a", "b"],
      },
    });
    assert(info.exhausted === true && info.providerAttempts.length === 2 && info.providersTried.length === 2,
      JSON.stringify(info));
    dom.window.close();
  },
});
