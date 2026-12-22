// deno-lint-ignore-file no-explicit-any
/** Routing v2 (KONO_ROUTING_V2=1) acceptance tests.
 *
 * What v2 changes vs the four-tier staircase:
 *  1. ONE time-to-first-token SLO clock (admit → widen → sweep → degrade).
 *     The SLO stops ADMISSION only — an attempt already in flight is never
 *     killed by the clock; it settles or wins on its own bounds.
 *  2. Per-tuple shape quarantine: N consecutive wrong-shape/empty
 *     completions keep the tuple out of the ranked pools; success lifts it.
 *  3. MAX_EMPTY_COMPLETIONS pinned back to 3 (fastfail contract).
 *
 * Run: KONO_KV_PATH=:memory: deno test --unstable-kv --unstable-cron -A --no-check tests/routing_v2_test.ts
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { app } from "../main.ts";
import { registryResponse } from "./registry_fixture.ts";
import { hedgedDispatch } from "../routes/dispatch/hedge.ts";
import {
  phaseAdmitMs, phaseWidenMs, phaseWidenWidth, phaseWindowAt,
  shapeQuarantineMs, SHAPE_QUARANTINE_STRIKES, sweepWindow, SWEEP_WINDOW, ttftSloMs, TTFT_SLO_MS,
} from "../engine/deadline.ts";
import { recordTupleFailure, recordTupleSuccess } from "../engine/learning.ts";
import { TUPLE_SHAPE_QUARANTINE } from "../constants.ts";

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

Deno.test("[v2] phase schedule: admit → widen → sweep → degrade, SLO bounds admission", () => {
  const cfg = { admitMs: 1500, widenMs: 6000, sloMs: 60000, topK: 2, widenWidth: 8, sweepWindow: 12 };
  assertEquals(phaseWindowAt(0, cfg), { phase: "admit", width: 2 });
  assertEquals(phaseWindowAt(1499, cfg).phase, "admit");
  assertEquals(phaseWindowAt(1500, cfg), { phase: "widen", width: 8 });
  assertEquals(phaseWindowAt(5999, cfg).phase, "widen");
  assertEquals(phaseWindowAt(6000, cfg), { phase: "sweep", width: 12 });
  assertEquals(phaseWindowAt(59999, cfg).phase, "sweep");
  assertEquals(phaseWindowAt(60000, cfg), { phase: "degrade", width: 0 }, "SLO expired: admit nothing new");
  assertEquals(phaseWindowAt(600000, cfg), { phase: "degrade", width: 0 });
  // 0 disables the SLO stop (sweep stays reachable indefinitely).
  const noSlo = { ...cfg, sloMs: 0 };
  assertEquals(phaseWindowAt(10_000_000, noSlo), { phase: "sweep", width: 12 });
});

Deno.test("[v2] deadline knobs: defaults hold and env readers validate", () => {
  const unset = () => undefined;
  assertEquals(ttftSloMs(unset), TTFT_SLO_MS);
  assertEquals(phaseAdmitMs(unset), 1500);
  assertEquals(phaseWidenMs(unset), 6000);
  assertEquals(phaseWidenWidth(unset), 8);
  assertEquals(sweepWindow(unset), SWEEP_WINDOW);
  assertEquals(ttftSloMs(() => "not-a-number"), TTFT_SLO_MS, "invalid keeps default");
  assertEquals(ttftSloMs(() => "99999999999"), 600_000, "capped at 10 min");
  assertEquals(sweepWindow(() => "999"), 32, "sweep window capped");
  assertEquals(phaseWindowAt(0, { admitMs: 0, widenMs: 0, sloMs: 60000, topK: 1, widenWidth: 2, sweepWindow: 3 }).phase, "sweep");
});

Deno.test("[v2] SLO window of 0 admits nothing — zero launches, immediate rejection", async () => {
  let launches = 0;
  const execute = (c: any) => { launches++; return Promise.resolve(up("ok")); };
  let threw = false;
  try {
    await hedgedDispatch([cand("p1"), cand("p2"), cand("p3")], "smart", messages, {},
      new AbortController().signal, new Set(), 10, span, undefined,
      { execute, admissionWindow: () => 0, onHedgeLoss: () => {} });
  } catch { threw = true; }
  assertEquals(threw, true, "no admission → no winner → aggregate failure");
  assertEquals(launches, 0, "nothing launched while the SLO is spent");
});

Deno.test("[v2] an attempt in flight when the SLO closes still gets to win (intelligence over clock)", async () => {
  // Admission is suspended after the first evaluation (SLO effectively
  // closed immediately), but the attempt launched before the close must be
  // allowed to finish — the clock never murders a live generation.
  let calls = 0;
  const admissionWindow = () => (calls++ === 0 ? 1 : 0);
  const launched: string[] = [];
  const execute = (c: any): Promise<any> => {
    launched.push(c.tupleId);
    if (c.tupleId.startsWith("slowGood")) {
      return new Promise((res) => setTimeout(() => res(up("a real answer ".repeat(8))), 120));
    }
    return Promise.resolve(up("fast"));
  };
  const res = await hedgedDispatch([cand("slowGood"), cand("neverLaunched")], "smart", messages, {},
    new AbortController().signal, new Set(), 10, span, undefined,
    { execute, admissionWindow, onHedgeLoss: () => {} });
  assertEquals(res.cand.tupleId, "slowGood::m", "the in-flight attempt wins even though admission closed");
  assertEquals(launched.includes("neverLaunched::m"), false, "nothing new admitted after the close");
});

Deno.test("[v2] shape quarantine: strikes accumulate per tuple and success lifts the bench", async () => {
  const tuple = `provShapeTest::${Date.now()}::m1`;
  TUPLE_SHAPE_QUARANTINE.delete(tuple);
  await recordTupleFailure(tuple, "POISON_EMPTY: Zero content tokens");
  await recordTupleFailure(tuple, "POISON_EMPTY: Zero content tokens");
  assertEquals(TUPLE_SHAPE_QUARANTINE.has(tuple), false, `no quarantine before ${SHAPE_QUARANTINE_STRIKES} strikes`);
  await recordTupleFailure(tuple, "POISON_EMPTY: Zero content tokens");
  const until = TUPLE_SHAPE_QUARANTINE.get(tuple);
  assert(until && until > Date.now() + 60_000, `third strike quarantines: ${until}`);
  // A proven-good response proves the tuple emits content again.
  await recordTupleSuccess(tuple, 10, 50, 10);
  assertEquals(TUPLE_SHAPE_QUARANTINE.get(tuple), undefined, "success lifts the quarantine");
  assertEquals(shapeQuarantineMs(() => undefined), 600_000);
  assertEquals(shapeQuarantineMs(() => "0"), 0, "0 disables the quarantine");
});

Deno.test("[v2] all-dead catalog under KONO_ROUTING_V2=1: try-all still holds and the answer is degraded, not a hang", async () => {
  const before = Deno.env.get("KONO_ROUTING_V2");
  Deno.env.set("KONO_ROUTING_V2", "1");
  const realFetch = globalThis.fetch;
  const chatUrls = new Set<string>();
  const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (init?.method === "POST") chatUrls.add(url);
    if (!init || init.method !== "POST") return Promise.resolve(jsonResponse({ data: [] }));
    return Promise.resolve(jsonResponse({ error: { message: "upstream unavailable" } }, 503));
  }) as typeof globalThis.fetch;
  try {
    const endpoints = await (await registryResponse()).json() as Record<string, any>;
    const expected = Number(endpoints.configured_endpoints ?? 0);
    const t0 = performance.now();
    const res = await app.fetch(new Request("https://router.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "free:fast", messages: [{ role: "user", content: "Say hello." }], stream: false }),
    }));
    const elapsedMs = performance.now() - t0;
    assertEquals(res.status, 200, `degraded 200 expected, got ${res.status}`);
    const data = await res.json() as Record<string, any>;
    assertEquals(data.kono?.degraded, true, "answer must be the degraded fallback");
    const covered = (endpoints.data as Array<{ url: string }>).filter((e) => e.url && chatUrls.has(e.url)).length;
    assert(covered >= expected, `try-all: only ${covered}/${expected} endpoints attempted`);
    assert(elapsedMs < 30_000, `bounded: ${Math.round(elapsedMs)}ms (was: minutes)`);
  } finally {
    globalThis.fetch = realFetch;
    if (before === undefined) Deno.env.delete("KONO_ROUTING_V2"); else Deno.env.set("KONO_ROUTING_V2", before);
  }
});

Deno.test("[v2] SLO=1ms: degrade terminal answers immediately with zero upstream attempts (v1 would walk the catalog)", async () => {
  const before = Deno.env.get("KONO_ROUTING_V2");
  const beforeSlo = Deno.env.get("KONO_CHAT_TTFT_SLO_MS");
  Deno.env.set("KONO_ROUTING_V2", "1");
  Deno.env.set("KONO_CHAT_TTFT_SLO_MS", "1");
  const realFetch = globalThis.fetch;
  const chatUrls = new Set<string>();
  const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (init?.method === "POST") chatUrls.add(url);
    if (!init || init.method !== "POST") return Promise.resolve(jsonResponse({ data: [] }));
    return Promise.resolve(jsonResponse({ error: { message: "upstream unavailable" } }, 503));
  }) as typeof globalThis.fetch;
  try {
    const t0 = performance.now();
    const res = await app.fetch(new Request("https://router.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "free:fast", messages: [{ role: "user", content: "Say hello." }], stream: false }),
    }));
    const elapsedMs = performance.now() - t0;
    assertEquals(res.status, 200, `expected degraded 200, got ${res.status}`);
    const data = await res.json() as Record<string, any>;
    assertEquals(data.kono?.degraded, true, "SLO-expired request must degrade, not error");
    assertEquals(chatUrls.size, 0, "no upstream attempt may be admitted after the SLO expired");
    assert(elapsedMs < 5_000, `SLO-expired degrade answers fast: ${Math.round(elapsedMs)}ms`);
  } finally {
    globalThis.fetch = realFetch;
    if (before === undefined) Deno.env.delete("KONO_ROUTING_V2"); else Deno.env.set("KONO_ROUTING_V2", before);
    if (beforeSlo === undefined) Deno.env.delete("KONO_CHAT_TTFT_SLO_MS"); else Deno.env.set("KONO_CHAT_TTFT_SLO_MS", beforeSlo);
  }
});

Deno.test("[v2] wire view: deadlines line carries phase and SLO countdown, one line total", async () => {
  const { JSDOM } = await import("npm:jsdom@24");
  const wireSrc = await Deno.readTextFile(new URL("../ui/chat-wire.js", import.meta.url));
  const dom = new JSDOM(`<!doctype html><body></body>`, { url: "https://kono.test/" });
  const g = dom.window as unknown as Record<string, unknown>;
  new Function("globalThis", wireSrc)(g);
  const konoWire = g.konoWire as { open(meta: unknown): Record<string, any> };
  const meta: Record<string, unknown> = {};
  const sink = konoWire.open(meta);
  const frame = (sloRemaining: number) => new TextEncoder().encode(
    `data: ${JSON.stringify({ choices: [], kono: { type: "deadlines", attempts: 7, run_state: "routing", routing: { phase_v2: "sweep", slo_remaining_ms: sloRemaining } } })}\n\n`,
  );
  sink.sent("/v1/chat/completions", "POST", "{}");
  sink.status(200);
  sink.chunk(frame(58_200));
  sink.chunk(frame(54_900));
  sink.done();
  const lines = (meta as any).wire.attempts[0].parsed.lines as Array<{ kind: string; text: string; n?: number }>;
  const deadlines = lines.filter((l) => l.kind === "router" && /^deadlines/.test(l.text));
  assertEquals(deadlines.length, 1, `exactly one deadlines line, got: ${JSON.stringify(deadlines)}`);
  assert(deadlines[0].text.includes("sweep"), `phase shown: ${deadlines[0].text}`);
  assert(deadlines[0].text.includes("first token ≤"), `SLO countdown shown: ${deadlines[0].text}`);
  assert(deadlines[0].text.includes("7 attempts"), `attempt count shown: ${deadlines[0].text}`);
  dom.window.close();
});
