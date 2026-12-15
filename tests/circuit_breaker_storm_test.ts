// 502/503/429 storm guards: shared circuit breaker (fail fast, one
// half-open probe, Retry-After/429 floors), health force backoff,
// router-error retry_after shaping, password fields inside forms.
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const eq = (a: unknown, b: unknown, m = "") => assert(a === b, `${m} expected ${b}, got ${a}`);

async function loadBreaker() {
  const src = await Deno.readTextFile(new URL("../ui/circuit-breaker.js", import.meta.url));
  return new Function(`${src}; return konoBreakerFactory;`)() as (
    nowFn: () => number,
  ) => {
    noteFailure: (o: { status?: number; retryAfterSec?: number }) => number;
    noteSuccess: () => void;
    acquire: () => { ok: boolean; probe?: boolean; waitMs?: number; status?: number; cause?: string };
    releaseProbe: () => void;
    waitMs: () => number;
    state: () => { failures: number; open: boolean; waitMs: number; lastStatus: number; lastCause: string };
  };
}

Deno.test("breaker: host-down failure opens, requests fail fast, one probe after cooldown", async () => {
  const make = await loadBreaker();
  let t = 0;
  const b = make(() => t);
  eq(b.acquire().ok, true, "closed allows");
  b.noteFailure({ status: 503 });
  const blocked = b.acquire();
  eq(blocked.ok, false, "open blocks");
  eq(blocked.status, 503);
  eq(blocked.cause, "host-restart");
  assert((blocked.waitMs ?? 0) > 0 && (blocked.waitMs ?? 0) <= 5000, "first cooldown 5s");
  t = 5000;
  const probe = b.acquire();
  eq(probe.ok, true, "half-open probe allowed");
  eq(probe.probe, true);
  eq(b.acquire().ok, false, "second concurrent request blocked during probe");
  b.noteSuccess();
  eq(b.acquire().ok, true, "success closes");
  eq(b.state().failures, 0);
});

Deno.test("breaker: cooldown grows, 429 floors 90s, Retry-After honored capped", async () => {
  const make = await loadBreaker();
  let t = 0;
  const b = make(() => t);
  eq(b.noteFailure({ status: 502 }), 5000);
  t += 5000; b.acquire();
  eq(b.noteFailure({ status: 502 }), 10000, "second cooldown grows");
  eq(b.noteFailure({ status: 429 }), 90000, "edge 429 hard floor");
  eq(b.state().lastCause, "rate-limit");
  const b2 = make(() => t);
  eq(b2.noteFailure({ status: 503, retryAfterSec: 45 }), 45000, "Retry-After floor");
  const b3 = make(() => t);
  eq(b3.noteFailure({ status: 503, retryAfterSec: 9999 }), 180000, "Retry-After capped");
  // Probe lease release on abort lets the next request probe.
  const b4 = make(() => t);
  b4.noteFailure({ status: 0 });
  t += 5000;
  eq(b4.acquire().probe, true);
  b4.releaseProbe();
  eq(b4.acquire().ok, true, "released lease re-probes");
});

Deno.test("health: force respects backoff, 429 floor and 5s min interval", async () => {
  const src = await Deno.readTextFile(new URL("../ui/health-client.js", import.meta.url));
  const make = new Function(`${src}; return konoHealthClient;`)() as (
    fetchFn: (url: string) => Promise<unknown>, nowFn: () => number, isHiddenFn: () => boolean,
  ) => ((opts?: { maxAgeMs?: number; force?: boolean }) => Promise<any>) & { state: () => any };
  let t = 0, fetches = 0, mode: "ok" | "429" = "ok";
  const health = make(async () => {
    fetches++;
    if (mode === "429") return { ok: false, status: 429, headers: { get: () => null }, json: async () => ({}) };
    return { ok: true, json: async () => ({ n: fetches }) };
  }, () => t, () => false);
  eq((await health()).n, 1);
  t = 500;
  eq((await health({ force: true })).n, 1, "force inside 5s min interval serves cache");
  eq(fetches, 1, "no extra fetch");
  mode = "429"; t = 30000;
  let threw = false;
  try { await health({ force: true }); } catch { threw = true; }
  assert(threw || fetches === 2, "429 attempt happened once");
  eq(fetches, 2);
  // During the 90s 429 backoff, force must not fetch again.
  t = 40000;
  await health({ force: true }).catch(() => null);
  eq(fetches, 2, "force during 429 backoff does not hammer");
  t = 30000 + 91000;
  mode = "ok";
  eq((await health({ force: true })).n, 3, "probe after backoff recovers");
});

Deno.test("router errors: providers-exhausted not retryable, transient carries retry_after", async () => {
  const { routerErrorBody } = await import("../engine/router-errors.ts");
  const exhausted = routerErrorBody(502, "all providers failed", "PROVIDERS_EXHAUSTED");
  eq(exhausted.retryable, false, "exhausted 502 must not be resent");
  eq(exhausted.retry_after, 30);
  eq(routerErrorBody(429, "slow down").retry_after, 60);
  eq(routerErrorBody(503, "restarting").retry_after, 15);
  eq(routerErrorBody(404, "nope").retry_after, undefined);
  eq(routerErrorBody(401, "nope").retryable, false);
});

Deno.test("index: every password field is inside a form; breaker loads before core", async () => {
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  let forms = 0;
  const outside: string[] = [];
  for (const m of html.matchAll(/<form\b|<\/form>|<input[^>]*type="password"[^>]*>/g)) {
    if (m[0].startsWith("<form")) forms++;
    else if (m[0].startsWith("</form")) forms--;
    else if (forms === 0) outside.push(m[0]);
  }
  eq(outside.length, 0, `password outside form: ${outside.join(" ")}`);
  eq(forms, 0, "forms balanced");
  assert(html.indexOf("/ui/circuit-breaker.js") < html.indexOf("/ui/core.js"), "breaker before core");
  const core = await Deno.readTextFile(new URL("../ui/core.js", import.meta.url));
  assert(core.includes("breakerOpen"), "req fails fast while breaker open");
  assert(core.includes("reqInflightGets"), "identical GETs dedupe in flight");
});
