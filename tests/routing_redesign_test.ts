// deno-lint-ignore-file no-explicit-any
/** Routing redesign (2026-12-22): pin the proven path across tool rounds and
 *  across runs, bench credential-dead providers, and fold deadlines telemetry
 *  into one line. Pins are dropped the moment the pinned tuple fails. */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { hedgedDispatch } from "../routes/dispatch/hedge.ts";
import { providerFatalMs, providerRateLimitMs } from "../engine/deadline.ts";
import { recordTupleFailure, recordTupleSuccess } from "../engine/learning.ts";
import { PROVIDER_FATAL, PROVIDER_RATELIMIT_BENCH } from "../constants.ts";
import { JSDOM } from "npm:jsdom@24";

const span: any = { child: () => span, event: () => {}, end: () => {}, run: (fn: any) => fn() };
const up = (text: string): any => ({
  t0: performance.now(),
  ttftMs: 5,
  head: [{ content: text }],
  tail: (async function* () {})(),
});
const cand = (provider: string, model = "m"): any => ({
  tupleId: `${provider}::${model}`, providerId: provider, modelId: model,
  iqEffective: 0.7, supportsReasoning: false, supportsVision: false, isCodingSpecialist: false,
  contextWindow: 128000, reliabilityDraw: 0.6, ewmaTtftMs: 2000, ewmaTps: 40,
  logTtftMu: Math.log(2000), logTtftSigma: 0.5, expectedFastMs: 8000, smartScore: 0.7,
  toolCompetence: 0, toolPulls: 0,
});
const messages = [{ role: "user", content: "hi" }];

Deno.test("preferTuple: the pinned tuple launches even inside `tried` and wins the round", async () => {
  const winner = cand("provA", "m1");
  const order = [cand("provB", "m2"), winner];
  // Round N+1: the winner from round N sits in `tried` (it was launched).
  const tried = new Set([winner.tupleId]);
  const launched: string[] = [];
  const execute = (c: any) => {
    launched.push(c.tupleId);
    return Promise.resolve(up("ok"));
  };
  const res = await hedgedDispatch(order, "smart", messages, {}, new AbortController().signal,
    tried, 2, span, undefined, { execute, preferTuple: winner, onHedgeLoss: () => {} });
  assertEquals(res.cand.tupleId, winner.tupleId, "pinned tuple wins even though it was already tried");
  assertEquals(launched[0], winner.tupleId, "pinned tuple launches first");
});

Deno.test("preferTuple: a pinned tuple excluded from the pool (benched) is NOT force-launched", async () => {
  // If the ranked pool no longer contains the pin (e.g. its provider was
  // fatal-benched after an auth failure), the pin must not resurrect it —
  // benches outrank stickiness; the pin only reorders what may launch.
  const winner = cand("provPin", "m9");
  const order = [cand("provB", "m2")];
  const launched: string[] = [];
  const execute = (c: any) => {
    launched.push(c.tupleId);
    return Promise.resolve(up("ok"));
  };
  const res = await hedgedDispatch(order, "smart", messages, {}, new AbortController().signal,
    new Set(), 2, span, undefined, { execute, preferTuple: winner, onHedgeLoss: () => {} });
  assertEquals(launched.includes(winner.tupleId), false, "benched pin stays benched");
  assertEquals(res.cand.tupleId, "provB::m2");
});

Deno.test("providerRateLimitMs: defaults to 120s, capped at 15min, 0 disables", () => {
  assertEquals(providerRateLimitMs(() => undefined), 120_000);
  assertEquals(providerRateLimitMs(() => "0"), 0, "0 disables the bench");
  assertEquals(providerRateLimitMs(() => "99999999999"), 900_000, "capped at 15min");
  assertEquals(providerRateLimitMs(() => "not-a-number"), 120_000, "invalid keeps default");
  assertEquals(providerRateLimitMs(() => "45000"), 45_000);
});

Deno.test("recordTupleFailure rate_limit benches the whole provider; success lifts it", async () => {
  const tuple = `prov429Test::${Date.now()}::m1`;
  const provider = tuple.split("::")[0];
  PROVIDER_RATELIMIT_BENCH.delete(provider);
  await recordTupleFailure(tuple, "HTTP_429: rate limit exceeded, retry-after: 120");
  const until = PROVIDER_RATELIMIT_BENCH.get(provider);
  assert(until && until > Date.now() + 60_000, `429 benches the provider: ${until}`);
  await recordTupleSuccess(tuple, 10, 50, 10);
  assertEquals(PROVIDER_RATELIMIT_BENCH.get(provider), undefined, "success lifts the rate-limit bench");
});

Deno.test("providerFatalMs: defaults to 2h, validates the range, 0 disables", () => {
  assertEquals(providerFatalMs(() => undefined), 7_200_000);
  assertEquals(providerFatalMs(() => "0"), 0, "0 disables the bench");
  assertEquals(providerFatalMs(() => "99999999999"), 86_400_000, "capped at 24h");
  assertEquals(providerFatalMs(() => "not-a-number"), 7_200_000, "invalid keeps default");
  assertEquals(providerFatalMs(() => "900000"), 900_000);
});

Deno.test("recordTupleFailure auth benches the whole provider; recordTupleSuccess lifts it", async () => {
  const tuple = `provFatalTest::${Date.now()}::m1`;
  const provider = tuple.split("::")[0];
  PROVIDER_FATAL.delete(provider);
  await recordTupleFailure(tuple, "HTTP_401: invalid api key provided");
  const until = PROVIDER_FATAL.get(provider);
  assert(until && until > Date.now() + 60_000, `auth failure benches the provider for a long window: ${until}`);
  // A proven-good response proves the key works again.
  await recordTupleSuccess(tuple, 10, 50, 10);
  assertEquals(PROVIDER_FATAL.get(provider), undefined, "success lifts the fatal bench");
});

Deno.test("[ui] wire: repeated deadlines frames produce ONE line, never 'deadlines ×N'", async () => {
  const wireSrc = await Deno.readTextFile(new URL("../ui/chat-wire.js", import.meta.url));
  const dom = new JSDOM(`<!doctype html><body></body>`, { url: "https://kono.test/" });
  const g = dom.window as unknown as Record<string, unknown>;
  new Function("globalThis", wireSrc)(g);
  const konoWire = g.konoWire as { open(meta: unknown): Record<string, any> };
  const meta: Record<string, unknown> = {};
  const sink = konoWire.open(meta);
  sink.sent("/v1/chat/completions", "POST", "{}");
  sink.status(200);
  const frame = (attempts: number) => new TextEncoder().encode(
    `data: ${JSON.stringify({ choices: [], kono: { type: "deadlines", attempts, run_state: "routing", routing: { attempt: attempts, tier: 1, tier_label: "mode-ranked" } } })}\n\n`,
  );
  for (let i = 1; i <= 6; i++) sink.chunk(frame(i));
  sink.done();
  const lines = (meta as any).wire.attempts[0].parsed.lines as Array<{ kind: string; text: string; n?: number }>;
  const deadlines = lines.filter((l) => l.kind === "router" && /^deadlines/.test(l.text));
  assertEquals(deadlines.length, 1, `exactly one deadlines line, got: ${JSON.stringify(deadlines)}`);
  assertEquals(deadlines[0].n ?? 1, 1, "no multiplicity counter");
  assert(!/deadlines ×/.test(JSON.stringify(deadlines)), "never renders a 'deadlines ×N' tally");
  dom.window.close();
});

Deno.test("[ui] stream rows: all-failed run auto-expands the failure list (pinned contract)", async () => {
  const { loadJsdom } = await import("./jsdom_harness.ts");
  const jsdom = loadJsdom();
  if (!jsdom) return; // jsdom unavailable — the other UI tests cover the harness
  const dom = new jsdom.JSDOM(
    `<!doctype html><body><article class="msg a"><div class="meta"></div><div class="md"></div></article></body>`,
    { url: "http://localhost/" },
  );
  const src = await Deno.readTextFile(new URL("../ui/chat-stream-rows.js", import.meta.url));
  const factory = new Function("document", "CSS", `${src}\nreturn StreamRows;`);
  const api = factory(dom.window.document, dom.window.CSS);
  const el = dom.window.document.querySelector("article");
  const k: any = {};
  for (const p of ["provX", "provY", "provZ"]) {
    api.onFrame(k, { type: "stream_attempt", attempt_id: `${p}::m#1`, provider: p, model: "m", state: "failed", kind: "auth", chars: 0, head: "", tail: "", descriptor: "chat" });
  }
  api.paint(el, { content: "" }, k);
  assert(el.querySelectorAll(".sr-row").length === 3,
    "all-failed run auto-expands every row — the user must see why nothing answered");
  assert(el.querySelector(".sr-summary")?.textContent.includes("3 providers failed (auth×3)"),
    `summary names the count and class: ${el.querySelector(".sr-summary")?.textContent}`);
  dom.window.close();
});
