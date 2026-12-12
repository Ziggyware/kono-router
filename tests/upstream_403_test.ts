// deno-lint-ignore-file no-explicit-any
/**
 * Regression suite for "after several messages the AI starts returning 403".
 *
 * Root causes covered:
 *  1. Upstream 401/403/429 error bodies were discarded (`HTTP_403: Blocked`).
 *  2. Request-local moderation / context-overflow 403s benched healthy models for
 *     15 minutes, poisoned posteriors, and opened provider circuit breakers.
 *  3. Last-finishing slow WAF/timeout masked fast rate-limit / moderation causes.
 *  4. Revoked keys were re-picked at random across every OpenRouter tuple.
 *  5. Spoofed desktop-browser User-Agents from server IPs invited WAF 403s.
 *  6. The dashboard saved `k.degradedNote` but never painted it.
 */
import { app } from "../main.ts";
import {
  classifyFailure,
  classifyUpstreamHttpError,
  clearKeyBenchesForTest,
  failureAdvice,
  isNegotiableFailure,
  keyDigest,
  noteBearerKeyFailure,
  openUpstreamAdaptive,
  preferFailure,
  readBoundedErrorBody,
  selectHealthyKey,
  UpstreamFailureError,
} from "../engine/dispatch.ts";
import { buildRotatedHeaders, DEFAULT_UPSTREAM_UA } from "../util.ts";
import { pickOpenRouterKey, KV_PREFIX } from "../engine/core.ts";
import { recordTupleFailure } from "../engine/learning.ts";
import { PROVIDER_BREAKER } from "../constants.ts";
import { L1_CACHE, kv } from "../state.ts";
import { degradationMessage } from "../routes/chat-dispatch.ts";
import { readUiBundle } from "./ui_src.ts";

const test = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const assert: (v: unknown, msg: string) => asserts v = (v, msg) => { if (!v) throw new Error(msg); };
const realFetch = globalThis.fetch;

const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function sseRes(text: string): Response {
  const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: text }, index: 0 }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
  return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("classifyUpstreamHttpError distinguishes moderation, WAF, quota, auth, credits, context and bare 403", () => {
  const mod = classifyUpstreamHttpError(403, null, JSON.stringify({
    error: {
      code: 403,
      message: "Provider returned error",
      metadata: { raw: JSON.stringify({ error: { code: 403, message: "Content blocked: PROHIBITED_CONTENT" } }), provider_name: "Google" },
    },
  }));
  assert(mod.kind === "content_policy", `moderation kind: ${mod.kind} (${mod.message})`);
  assert(mod.cooldownSec === 0 && !mod.penalizesModel && !mod.countsTowardBreaker, "moderation must not bench or trip breaker");
  assert(mod.message.startsWith("HTTP_403:") && mod.message.includes("Google"), `moderation detail: ${mod.message}`);

  const waf = classifyUpstreamHttpError(403, new Headers({ "cf-mitigated": "challenge" }),
    "<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>Error code: 1020<br>Cloudflare Ray ID: 9f00</body></html>");
  assert(waf.kind === "waf_challenge" && waf.cooldownSec === 300, `waf: ${waf.kind}`);
  assert(!/<[a-z!/]/i.test(waf.message) && !waf.message.includes("9f00"), `waf leaked HTML: ${waf.message}`);

  const quota = classifyUpstreamHttpError(403, new Headers({ "Retry-After": "45" }),
    JSON.stringify({ error: { message: "Daily quota exceeded for anonymous token" } }));
  assert(quota.kind === "rate_limit" && quota.retryAfterSec === 45 && quota.cooldownSec === 45, `quota: ${JSON.stringify(quota)}`);
  assert(!quota.countsTowardBreaker, "quota backpressure must not trip breaker");

  const auth = classifyUpstreamHttpError(403, null, JSON.stringify({ error: { message: "Invalid API key or disabled account" } }));
  assert(auth.kind === "auth" && auth.cooldownSec === 900 && auth.countsTowardBreaker, `auth: ${auth.kind}`);

  const credits = classifyUpstreamHttpError(403, null, JSON.stringify({
    error: { message: "This request requires more credits, or fewer max_tokens. You can only afford 120 tokens." },
  }));
  assert(credits.kind === "credits", `credits: ${credits.kind}`);

  const ctx = classifyUpstreamHttpError(400, null, JSON.stringify({
    error: { code: "context_length_exceeded", message: "This model's maximum context length is 32768 tokens." },
  }));
  assert(ctx.kind === "context_length" && !ctx.penalizesModel && ctx.cooldownSec === 0, `ctx: ${ctx.kind}`);

  const deadline = classifyUpstreamHttpError(408, null, JSON.stringify({
    error: { message: "stream exceeded overall deadline 120s" },
  }));
  assert(deadline.kind === "timeout", `overall-deadline relay error must classify as timeout: ${deadline.kind} (${deadline.message})`);
  const deadlineThrown = classifyFailure(new Error("stream exceeded overall deadline 120s"));
  assert(deadlineThrown.kind === "timeout", `thrown overall-deadline must classify as timeout: ${deadlineThrown.kind}`);
  const gateway = classifyUpstreamHttpError(502, null, JSON.stringify({
    error: { message: "The response exceeded the gateway's time limit and was cut off." },
  }));
  assert(gateway.kind === "timeout", `gateway time-limit must classify as timeout: ${gateway.kind} (${gateway.message})`);

  const bare = classifyUpstreamHttpError(403, null, JSON.stringify({ error: { code: 403, message: "Provider returned error" } }));
  assert(bare.kind === "provider_block" && bare.cooldownSec === 45 && !bare.countsTowardBreaker, `bare 403: ${bare.kind}`);

  const leaky = classifyUpstreamHttpError(401, null, JSON.stringify({ error: { message: "Bad key sk-or-v1-secretsecretsecret123 for Bearer abcdef123456789" } }));
  assert(!leaky.message.includes("secretsecret") && !leaky.message.includes("abcdef123"), `credential echoed: ${leaky.message}`);

  // Wrapped status inside a 502 envelope still reveals rate limiting.
  const wrapped = classifyUpstreamHttpError(502, null, JSON.stringify({ error: { code: 429, message: "Slow down" } }));
  assert(wrapped.kind === "rate_limit" && wrapped.status === 429, `wrapped 429: ${wrapped.kind}/${wrapped.status}`);

  // Every classified failure round-trips through errText(e) without losing its kind.
  for (const f of [mod, waf, quota, auth, credits, ctx, bare]) {
    const again = classifyFailure(f.message);
    assert(again.kind === f.kind, `round-trip ${f.kind} -> ${again.kind} (${f.message})`);
  }
});

test("openUpstreamAdaptive reads the error body and does NOT amplify 403/429 across 5 negotiation rungs", async () => {
  let calls = 0;
  globalThis.fetch = (() => {
    calls++;
    return Promise.resolve(jsonRes({ error: { code: 403, message: "Prompt blocked by moderation system" } }, 403));
  }) as typeof fetch;
  try {
    let caught: unknown;
    try {
      await openUpstreamAdaptive("https://up.test/v1/chat/completions", {}, { model: "m", messages: [] }, new AbortController().signal);
    } catch (e) { caught = e; }
    assert(caught instanceof UpstreamFailureError, "expected UpstreamFailureError");
    assert(caught.failure.kind === "content_policy", `kind: ${caught.failure.kind}`);
    assert(calls === 1, `403 moderation must not run 5 wire-shape rungs (got ${calls} fetches)`);
    assert(!isNegotiableFailure(caught), "moderation is not negotiable");

    calls = 0;
    globalThis.fetch = (() => {
      calls++;
      return Promise.resolve(new Response('data: {"error":{"code":403,"message":"Blocked by content policy","metadata":{"provider_name":"Mistral"}}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }));
    }) as typeof fetch;
    caught = undefined;
    try {
      await openUpstreamAdaptive("https://up.test/v1/chat/completions", {}, { model: "m", messages: [] }, new AbortController().signal);
    } catch (e) { caught = e; }
    assert(caught instanceof UpstreamFailureError && caught.failure.kind === "content_policy", `in-band SSE 403: ${String(caught)}`);
    assert(calls === 1, `in-band 403 amplified across ${calls} rungs`);
  } finally { globalThis.fetch = realFetch; }
});

test("openUpstreamAdaptive still negotiates genuine wire-shape 400 rejections to non-stream JSON", async () => {
  const shapes: Array<{ stream: boolean }> = [];
  globalThis.fetch = ((_u: unknown, init?: RequestInit) => {
    const p = JSON.parse(String(init?.body ?? "{}"));
    shapes.push({ stream: p.stream });
    if (p.stream !== false) return Promise.resolve(jsonRes({ error: { message: "stream:true is not supported by this relay" } }, 400));
    return Promise.resolve(jsonRes({
      choices: [{ index: 0, message: { role: "assistant", content: "A non-streaming completion that is long enough to pass every wire hygiene gate cleanly." }, finish_reason: "stop" }],
    }));
  }) as typeof fetch;
  try {
    const up = await openUpstreamAdaptive("https://up.test/v1/chat/completions", {}, { model: "m", messages: [], temperature: 0.3 }, new AbortController().signal);
    assert(up.head.length > 0, "expected buffered head");
    assert(shapes.length > 1 && shapes.some((s) => !s.stream), `expected non-stream rung, saw ${JSON.stringify(shapes)}`);
    await up.tail.return(undefined);
  } finally { globalThis.fetch = realFetch; }
});

test("readBoundedErrorBody caps huge error pages and never stalls", async () => {
  const huge = new Response("<html><body>" + "x".repeat(64_000) + "</body></html>", { status: 403 });
  const text = await readBoundedErrorBody(huge);
  assert(text.length <= 8_192, `expected <=8192 bytes, got ${text.length}`);
});

test("preferFailure surfaces the dominant real cause instead of the slowest last-finishing error", () => {
  const errs = [
    new Error("HTTP_429: Rate limit / anonymous quota exhausted (retry in ~30s)"),
    new Error("HTTP_429: Rate limit / anonymous quota exhausted"),
    new Error("HTTP_429: Rate limit / anonymous quota exhausted"),
    new Error("TIMEOUT_FIRST_TOKEN: 4000ms"),
    new Error("HTTP_403: Edge WAF / bot challenge blocked the request (HTML page instead of completion)"),
  ];
  const chosen = classifyFailure(preferFailure(errs));
  assert(chosen.kind === "rate_limit", `expected rate_limit over late WAF/timeout, got ${chosen.kind}: ${chosen.message}`);
  assert(chosen.message.includes("3 rate limit"), `missing failure breakdown: ${chosen.message}`);

  const policyChosen = classifyFailure(preferFailure([
    new Error("HTTP_403: Blocked by upstream safety/moderation filter"),
    new Error("HTTP_403: Blocked by upstream safety/moderation filter [Google]"),
    new Error("TIER_BUDGET: sweep exceeded 4000ms"),
  ]));
  assert(policyChosen.kind === "content_policy", `expected content_policy over late tier timeout, got ${policyChosen.kind}`);
  assert(/new chat|rephrase/i.test(failureAdvice(policyChosen)), "actionable moderation advice");
});

test("recordTupleFailure: moderation 403 neither benches the model nor trips the provider breaker; 429 honors Retry-After", async () => {
  const idMod = "openrouter::test/moderation-probe:free";
  const idRate = "openrouter::test/rate-probe:free";
  const idAuth = "openrouter::test/auth-probe:free";
  for (const id of [idMod, idRate, idAuth]) {
    await kv.delete([KV_PREFIX, id]);
    L1_CACHE.delete(id);
  }
  PROVIDER_BREAKER.delete("openrouter");
  try {
    await recordTupleFailure(idMod, "HTTP_403: Blocked by upstream safety/moderation filter [Google]");
    const mod = (await kv.get<any>([KV_PREFIX, idMod])).value;
    assert(mod && !(mod.cooldown_until > Date.now()), `moderation benched tuple: ${JSON.stringify(mod)}`);
    assert(mod.failure_streak === 0, `moderation incremented failure_streak: ${mod.failure_streak}`);
    assert(mod.beta_failure <= 1.0, `moderation poisoned posterior: ${mod.beta_failure}`);
    assert(!PROVIDER_BREAKER.get("openrouter")?.fails, "moderation counted toward provider breaker");
    assert(/safety\/moderation/.test(mod.last_error), `missing classified last_error: ${mod.last_error}`);

    await recordTupleFailure(idRate, "HTTP_429: Rate limit / anonymous quota exhausted (retry in ~45s)");
    const rate = (await kv.get<any>([KV_PREFIX, idRate])).value;
    const waitSec = (rate.cooldown_until - Date.now()) / 1000;
    assert(waitSec >= 40 && waitSec < 400, `429 cooldown should honor ~45s Retry-After, got ${waitSec.toFixed(1)}s`);
    assert(!PROVIDER_BREAKER.get("openrouter")?.fails, "429 counted toward provider breaker");

    await recordTupleFailure(idAuth, "HTTP_401: Upstream authentication failed (key invalid, disabled, or missing permission)");
    const auth = (await kv.get<any>([KV_PREFIX, idAuth])).value;
    assert(auth.cooldown_until > Date.now() + 60_000, "dead key should bench tuple");
    assert((PROVIDER_BREAKER.get("openrouter")?.fails ?? 0) === 1, "auth failure should count toward breaker");
  } finally {
    for (const id of [idMod, idRate, idAuth]) {
      await kv.delete([KV_PREFIX, id]);
      L1_CACHE.delete(id);
    }
    PROVIDER_BREAKER.delete("openrouter");
  }
});

test("revoked OpenRouter key is sidelined across all tuples and OPENROUTER_API_KEY + OPENROUTER_API_KEYS are merged", () => {
  clearKeyBenchesForTest();
  const dead = "sk-or-v1-deadbeefdeadbeefdeadbeefdeadbeef";
  const live = "sk-or-v1-livec0delivec0delivec0delivec0de";
  const prevSingle = Deno.env.get("OPENROUTER_API_KEY");
  const prevPlural = Deno.env.get("OPENROUTER_API_KEYS");
  try {
    Deno.env.set("OPENROUTER_API_KEY", dead);
    Deno.env.set("OPENROUTER_API_KEYS", live);
    noteBearerKeyFailure({ Authorization: `Bearer ${dead}` }, classifyUpstreamHttpError(401, null, '{"error":{"message":"Invalid API key"}}'));
    for (let i = 0; i < 20; i++) {
      assert(pickOpenRouterKey() === live, "dead key re-picked after 401");
      assert(selectHealthyKey([dead, live], () => 0) === live, "selectHealthyKey re-picked dead key");
    }
    assert(!keyDigest(dead).includes(dead) && !JSON.stringify(keyDigest(dead)).includes("deadbeef"), "digest leaked token");
    // Placeholder relay tokens ("unused") never enter credential health tracking.
    noteBearerKeyFailure({ Authorization: "Bearer unused" }, classifyUpstreamHttpError(401, null, "unauthorized"));
    assert(selectHealthyKey(["unused"]) === "unused", "placeholder token mishandled");
  } finally {
    if (prevSingle === undefined) Deno.env.delete("OPENROUTER_API_KEY"); else Deno.env.set("OPENROUTER_API_KEY", prevSingle);
    if (prevPlural === undefined) Deno.env.delete("OPENROUTER_API_KEYS"); else Deno.env.set("OPENROUTER_API_KEYS", prevPlural);
    clearKeyBenchesForTest();
  }
});

test("buildRotatedHeaders sends an honest API client UA, preserves provider UA overrides and auth", () => {
  const prev = Deno.env.get("KONO_UPSTREAM_UA");
  Deno.env.delete("KONO_UPSTREAM_UA");
  try {
    const h = buildRotatedHeaders({ Authorization: "Bearer abc" });
    assert(h.get("User-Agent") === DEFAULT_UPSTREAM_UA && !/Mozilla\/5\.0/.test(h.get("User-Agent")!), "spoofed browser UA");
    assert(h.get("Authorization") === "Bearer abc" && h.get("Content-Type") === "application/json", "missing auth/content-type");
    const kilo = buildRotatedHeaders({ "User-Agent": "Kilo-Code/3.4.0", "X-Test": "1" });
    assert(kilo.get("User-Agent") === "Kilo-Code/3.4.0" && kilo.get("X-Test") === "1", "provider UA override lost");
  } finally {
    if (prev === undefined) Deno.env.delete("KONO_UPSTREAM_UA"); else Deno.env.set("KONO_UPSTREAM_UA", prev);
  }
});

test("end-to-end: moderation 403 wall degrades with content_policy + remediation and leaves endpoints unbenched for the next turn", async () => {
  let phase: "moderation" | "healthy" = "moderation";
  globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
    if (init?.method !== "POST") return Promise.resolve(jsonRes({ data: [] }));
    if (phase === "moderation") {
      return Promise.resolve(jsonRes({
        error: { code: 403, message: "Provider returned error", metadata: { raw: "Prompt blocked by safety filter", provider_name: "Google" } },
      }, 403));
    }
    return Promise.resolve(sseRes("The router recovered immediately on the next turn because moderation blocks never benched healthy endpoints."));
  }) as typeof fetch;
  try {
    const req1 = await app.fetch(new Request("https://router.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "free:fast", messages: [{ role: "user", content: "long multi-turn history ..." }], stream: false }),
    }));
    assert(req1.status === 200 && req1.headers.get("x-kono-degraded") === "1", `expected degraded 200, got ${req1.status}`);
    const d1 = await req1.json();
    assert(d1.kono?.failure_kind === "content_policy", `expected content_policy, got ${JSON.stringify(d1.kono)}`);
    const notice = String(d1.choices?.[0]?.message?.content ?? "");
    assert(/safety/i.test(notice) && /new chat|rephrase/i.test(notice), `opaque degraded notice: ${notice}`);
    assert(/No upstream model endpoint/.test(notice), "retained degraded prefix contract");

    // Immediately send an innocent follow-up turn: no 15-minute bench may block it.
    phase = "healthy";
    const req2 = await app.fetch(new Request("https://router.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "free:fast", messages: [{ role: "user", content: "Never mind, say hello." }], stream: false }),
    }));
    const d2 = await req2.json();
    assert(d2.kono?.degraded !== true, `follow-up turn was still degraded: ${JSON.stringify(d2.kono)}`);
    assert(String(d2.choices?.[0]?.message?.content ?? "").includes("recovered immediately"), "follow-up answer missing");
  } finally { globalThis.fetch = realFetch; }
});

test("UI paints k.degradedNote in the message card and produces kind-specific headlines", async () => {
  const renderSrc = await readUiBundle("ui/chat-render.js");
  assert(renderSrc.includes('class="degraded-note"') && renderSrc.includes("esc(k.degradedNote)"), "chat-render must paint escaped degradedNote");
  const completeSrc = await readUiBundle("ui/chat-complete.js");
  assert(completeSrc.includes("k.degraded ||= degradedHeadline(k)") || completeSrc.includes("k.error ||= degradedHeadline(k);"), "headline not wired");

  const chat = await readUiBundle("ui/chat.js");
  const start = chat.indexOf("function degradedHeadline(");
  assert(start >= 0, "degradedHeadline missing");
  const { degradedHeadline } = new Function(`${chat.slice(start, chat.indexOf("\n}", start) + 2)}; return { degradedHeadline };`)() as {
    degradedHeadline: (k: Record<string, unknown>) => string;
  };
  assert(/safety filter.*new chat/i.test(degradedHeadline({ failureKind: "content_policy" })), "moderation headline");
  assert(/retry in ~30s/i.test(degradedHeadline({ failureKind: "rate_limit", retryAfterSec: 30 })), "rate-limit headline");
  assert(/Every upstream endpoint failed \(4 attempts\)/.test(degradedHeadline({ attempts: 4 })), "generic fallback headline");

  const msg = degradationMessage(3, 10, "HTTP_403: Blocked by upstream safety/moderation filter");
  assert(msg.includes("Start a new chat or rephrase"), `degradationMessage missing remediation: ${msg}`);
});
