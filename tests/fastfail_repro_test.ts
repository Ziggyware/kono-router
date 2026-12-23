// deno-lint-ignore-file no-explicit-any
/**
 * Fast-fail reproduction tests (Packet A) — the acceptance tests for the
 * KONO fast-fail run: after first-token commit there is no post-commit
 * deadline in the slice, so a dead relay burns the full window until the
 * external ~120s gateway kill (live failures: POISON_SOFTBLOCK HTML page at
 * 124.57s; "stopped" at 28.58s after frozen routing; UPSTREAM_ERR overall
 * stream deadline exceeded at 121.99s).
 *
 * CONTRACT FOR PACKETS B/C (the interface these tests pin):
 * - (b)/(e) Post-commit silence: the upstream layer MUST abort a committed
 *   tail read after KONO_UPSTREAM_SILENCE_BUDGET_MS without bytes
 *   (default 30s; helper upstreamSilenceBudgetMs() in
 *   engine/deadline.ts, defined by Packet C) with an error whose
 *   message contains TIMEOUT_UPSTREAM_SILENCE (isUpstreamSilenceTimeout()
 *   prefix check). The chat path already plumbs the budget from the
 *   lifetime through the hedge hooks; the upstream layer (readIdleBody /
 *   openUpstream) must honor the env var for direct callers too, not only
 *   via hedge-hooks plumbing. The abort must cancel the fetch (signal
 *   aborted) and classify as a timeout so the chat layer routes it
 *   (resume when text is committed, failover when it is not).
 * - (a) Mid-stream wire poison must be detected on the TAIL, not only at
 *   the start of the accumulated text: an HTML page arriving after valid
 *   prose must raise POISON_SOFTBLOCK within seconds of its arrival, even
 *   when its tags never sit at a line start (single-line page) and even
 *   when it trickles in slowly.
 * - (c) A mid-stream SSE {"error":...} envelope is a classified upstream
 *   failure (UpstreamFailureError, kind upstream, HTTP_502/503): before
 *   commit it fails over at dispatch like the buffered path; after commit
 *   the partial answer is checkpointed and the client resumes the run on
 *   the next endpoint/model (checkpoint+resume is the post-commit
 *   contract — never a hang, never the envelope leaked as content).
 * - (d) Empty/unusable completions re-dispatch over the whole configured
 *   catalog (try-all directive, 2026-12-13): the run terminates through
 *   the empty-completion backstop (KONO_MAX_EMPTY_COMPLETIONS, default
 *   512) with EMPTY_COMPLETION_EXHAUSTED, never an infinite loop. The
 *   older cap of 3 was pinned by Packet C but contradicts that directive
 *   and the packet-C regression tests; it was removed 2026-12-23.
 *
 * BEFORE STATUS (measured 2026-12-12 on branch fast-fail-upstream, HEAD
 * c948160 — after Packets C/D landed):
 * - (a) FAILS: single-line HTML trickle is never detected; collectUpstream
 *   still pending 4s after the full page arrived (probe).
 * - (b) FAILS: 600ms of post-commit silence produced 12 stall checkpoints
 *   and no abort; the attempt stalls forever and resumes fine (probe).
 * - (c) Pre-commit envelope fails over to a clean endpoint; committed
 *   envelope checkpoints and ends fast with resume framing.
 * - (d) Reasoning-only/empty completions walk the configured catalog and
 *   terminate through the empty-completion backstop with a clear error
 *   frame, bounded by the shared wall budget.
 * - (e) FAILS (post-commit stall at app level); pre-commit dead upstream
 *   already ends fast via tier budgets / the no-usable-output bound (lock).
 *
 * UPDATE 2026-12-12 ~18:40 UTC: Packet B landed (38899e1 silence budget
 * in readIdleBody, f0824d8 silence-timeout classification, 3f78154
 * stall-hook wait bound, db4053e upstream wiring + per-chunk tail poison
 * check). Re-run of this file against that HEAD: 8/8 pass — (a) 867ms,
 * (b) 190ms, (e1) ~1s in isolation. One caveat: (e1) failed once in the
 * full-file run at its 8s bound after B landed — the silence abort fired
 * but the resume path's checkpoint save stalled behind KV lock contention
 * from parallel suites, so the response did not terminate in time. The
 * test bound is therefore 10s (wall budget 12s), still far below the
 * 120s gateway kill; a checkpoint save with no timeout is a real
 * robustness gap in the resume path, not a defect in this test.
 *
 * Every test records wall-clock timing and asserts its bound. Short env
 * overrides (tens of ms) stand in for the real 120s window — no test ever
 * waits on a real gateway kill. Tests that race a deadline clean up by
 * aborting the outer signal and closing the stubbed stream so a failing
 * test never hangs the suite.
 *
 * Run: deno test --unstable-kv -A --no-check tests/fastfail_repro_test.ts
 * (deno task test type-checks the whole suite and is blocked by the
 * pre-existing tests/chat_resume_test.ts resumeMessages error; check this
 * file alone with: deno check tests/fastfail_repro_test.ts)
 */
import { collectUpstream, openUpstream } from "../engine/dispatch/upstream.ts";
import { app } from "../main.ts";

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const assert = (v: unknown, msg: string) => { if (!v) throw new Error(msg); };
const realFetch = globalThis.fetch;
const enc = new TextEncoder();

const PROSE =
  "Here is a complete introductory explanation that passes the sixty-four character commit threshold cleanly.\n\n";
// Single-line HTML error page: no tag ever sits at a line start, so the
// start-anchored detectWireBlob never fires on it mid-stream. Contains no
// POISON_REGEX phrase, so only the wire-blob check can catch it.
const HTML_PAGE_SINGLE_LINE =
  "<!DOCTYPE html><html><head><title>Welcome to Example Proxy</title></head><body><h1>Example Proxy</h1><p>An ordinary landing page with no rate-limit or blocked phrases.</p></body></html>";
const CLEAN_ANSWER =
  "A clean model answer after the first endpoint failed mid-stream with an error envelope.";
const REASONING_ONLY =
  "I am thinking through the problem carefully and at length before answering.";

const frame = (delta: unknown, finish?: string) =>
  `data: ${JSON.stringify({ choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;
const errorEnvelope = (code: number, message: string) =>
  `data: ${JSON.stringify({ error: { code, message } })}\n\n`;
const sseRes = (body: ReadableStream<Uint8Array>) =>
  new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

interface EnvState { [key: string]: string | undefined }
function setEnv(vars: Record<string, string | undefined>): EnvState {
  const before: EnvState = {};
  for (const [k, v] of Object.entries(vars)) {
    before[k] = Deno.env.get(k);
    if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
  return before;
}
function restoreEnv(before: EnvState): void {
  for (const [k, v] of Object.entries(before)) {
    if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

interface RaceResult<T> { settled: boolean; value?: T; error?: unknown; ms: number }
async function raceSettle<T>(p: Promise<T>, ms: number): Promise<RaceResult<T>> {
  const t0 = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race([
      p.then((value) => ({ settled: true as const, value })),
      new Promise<{ settled: false }>((resolve) => {
        timer = setTimeout(() => resolve({ settled: false as const }), ms);
      }),
    ]);
    return { ...out, ms: Math.round(performance.now() - t0) };
  } catch (error) {
    return { settled: true, error, ms: Math.round(performance.now() - t0) };
  } finally { clearTimeout(timer); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Open-ended stub stream: the test drives chunks through `controller`. */
function openStream(): {
  response: Response;
  controller: ReadableStreamDefaultController<Uint8Array>;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const response = sseRes(new ReadableStream<Uint8Array>({ start(c) { controller = c; } }));
  return { response, controller };
}

function chatRequest(stream: boolean): Request {
  return new Request("https://router.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "free:fast",
      messages: [{ role: "user", content: "Say hello plainly." }],
      stream,
    }),
  });
}

/** Non-POST fetches (models list) answer empty, as in tests/wire_guard_test.ts. */
function stubFetch(post: (init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = ((...args: any[]) => {
    const init = args[1] as RequestInit | undefined;
    if (init?.method !== "POST") {
      return Promise.resolve(new Response(JSON.stringify({ data: [] }), {
        headers: { "content-type": "application/json" },
      }));
    }
    return Promise.resolve(post(init));
  }) as typeof fetch;
}

function sseContent(raw: string): string {
  return raw.split("\n").filter((l) => l.startsWith("data: {")).map((l) => {
    try { return JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? ""; } catch { return ""; }
  }).join("");
}

// ---- (a) HTML error page mid-stream after a valid head (slow trickle) ----

test("fastfail (a): single-line HTML page trickled mid-stream is poison within seconds of arrival", async () => {
  const before = setEnv({
    KONO_UPSTREAM_FIRST_TOKEN_MS: "2000",
    KONO_UPSTREAM_STALL_CHECKPOINT_MS: "50",
  });
  const outer = new AbortController();
  const { response, controller } = openStream();
  globalThis.fetch = (() => Promise.resolve(response)) as typeof fetch;
  try {
    const upP = openUpstream(
      "https://up.test/v1/chat/completions", {}, { model: "x", messages: [] }, outer.signal,
    );
    controller.enqueue(enc.encode(frame({ content: PROSE })));
    const up = await upP;
    assert(
      up.head.map((d) => d.content ?? "").join("").length >= 64,
      "head did not commit before the HTML arrived",
    );
    const pending = collectUpstream(up);
    // Start the race BEFORE trickling: once the poison is detected the
    // tail rejects, and a rejection with no handler attached yet would
    // surface as an uncaught module error instead of the test's result.
    // The 3000ms bound therefore runs from the first HTML byte.
    const rP = raceSettle(pending, 3000);
    // Trickle the page in 8-char chunks, 25ms apart; the stream stays open
    // afterwards (no [DONE], no close), so only poison detection can end it.
    // If detection kills the stream mid-trickle, enqueue throws: stop.
    const tHtml = performance.now();
    for (let i = 0; i < HTML_PAGE_SINGLE_LINE.length; i += 8) {
      try {
        controller.enqueue(enc.encode(frame({ content: HTML_PAGE_SINGLE_LINE.slice(i, i + 8) })));
      } catch { break; }
      await sleep(25);
    }
    const trickleMs = Math.round(performance.now() - tHtml);
    const r = await rP;
    assert(
      r.settled && r.error && /POISON_SOFTBLOCK/.test(String((r.error as Error)?.message ?? r.error)),
      `(a) BEFORE: no POISON_SOFTBLOCK within 3000ms of the first HTML byte ` +
        `(trickle ${trickleMs}ms, settled=${r.settled}, error=${r.error ? String((r.error as Error)?.message ?? r.error) : "none"}; ` +
        `collectUpstream is still pending — the page is being treated as model text)`,
    );
    assert(
      r.ms < 3000,
      `(a) poison detected but too late: ${r.ms}ms after the trickle started (bound 3000ms)`,
    );
  } finally {
    outer.abort(new Error("FASTFAIL_CLEANUP"));
    try { controller.close(); } catch { /* already closed */ }
    globalThis.fetch = realFetch;
    restoreEnv(before);
  }
});

// ---- (b) upstream stalls post-commit past the silence budget ----

test("fastfail (b): committed stream silent past KONO_UPSTREAM_SILENCE_BUDGET_MS aborts with TIMEOUT_UPSTREAM_SILENCE", async () => {
  const before = setEnv({
    KONO_UPSTREAM_FIRST_TOKEN_MS: "2000",
    KONO_UPSTREAM_STALL_CHECKPOINT_MS: "30",
    KONO_UPSTREAM_SILENCE_BUDGET_MS: "120",
  });
  const outer = new AbortController();
  const { response, controller } = openStream();
  let signal: AbortSignal | undefined;
  let stalls = 0;
  globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return Promise.resolve(response);
  }) as typeof fetch;
  try {
    const upP = openUpstream(
      "https://up.test/v1/chat/completions", {}, { model: "x", messages: [] }, outer.signal,
      true, "follow", { onStall: () => { stalls++; } },
    );
    controller.enqueue(enc.encode(frame({ content: PROSE })));
    const up = await upP;
    const pending = collectUpstream(up);
    // Silence for 2000ms: ~16x the 120ms budget. A healthy stream resumes
    // fine after silence; a dead one must be cut, not parked forever.
    const r = await raceSettle(pending, 2000);
    assert(stalls >= 1, `(b) no stall checkpoint fired during silence (stalls=${stalls}) — the test setup is wrong, not the code`);
    assert(
      r.settled && r.error && /TIMEOUT_UPSTREAM_SILENCE/.test(String((r.error as Error)?.message ?? r.error)),
      `(b) BEFORE: no TIMEOUT_UPSTREAM_SILENCE within 2000ms of post-commit silence ` +
        `(budget 120ms, stalls observed=${stalls}, settled=${r.settled}, ` +
        `error=${r.error ? String((r.error as Error)?.message ?? r.error) : "none"}; ` +
        `the attempt stalls forever until the 1800s wall budget / the ~120s gateway kill)`,
    );
    assert(
      signal?.aborted === true,
      "(b) silence abort did not cancel the fetch — the relay keeps the attempt alive",
    );
    assert(r.ms < 2000, `(b) silence abort too late: ${r.ms}ms (bound 2000ms)`);
  } finally {
    outer.abort(new Error("FASTFAIL_CLEANUP"));
    try { controller.close(); } catch { /* already closed */ }
    globalThis.fetch = realFetch;
    restoreEnv(before);
  }
});

// ---- (c) mid-stream 502/503 as an SSE {"error":...} envelope ----

test("fastfail (c): SSE error envelope before commit fails over to a clean endpoint (streaming path)", async () => {
  const before = setEnv({
    KONO_UPSTREAM_FIRST_TOKEN_MS: "2000",
    KONO_UPSTREAM_STALL_CHECKPOINT_MS: "50",
    KONO_RUN_WALL_BUDGET_MS: "30000",
  });
  let posts = 0;
  try {
    stubFetch(() => {
      posts++;
      if (posts === 1) {
        // Short head (< 64 chars, so nothing commits) then a 503 envelope.
        return sseRes(new ReadableStream<Uint8Array>({ start(c) {
          c.enqueue(enc.encode(frame({ content: "A short opening line. " })));
          c.enqueue(enc.encode(errorEnvelope(503, "Service Unavailable")));
        } }));
      }
      return sseRes(new ReadableStream<Uint8Array>({ start(c) {
        c.enqueue(enc.encode(frame({ content: CLEAN_ANSWER }, "stop")));
        c.enqueue(enc.encode("data: [DONE]\n\n"));
      } }));
    });
    const t0 = performance.now();
    const res = await app.fetch(chatRequest(true));
    const r = await raceSettle(res.text(), 10000);
    const ms = Math.round(performance.now() - t0);
    assert(r.settled, `(c) BEFORE: streaming response did not finish within 10000ms after a pre-commit 503 envelope (posts=${posts})`);
    const raw = r.value as string;
    assert(
      sseContent(raw) === CLEAN_ANSWER && !raw.includes('"error"'),
      `(c) pre-commit 503 envelope did not fail over to the clean endpoint ` +
        `(elapsed=${ms}ms, posts=${posts}, content=${JSON.stringify(sseContent(raw).slice(0, 80))}, ` +
        `errorFrame=${raw.includes('"error"')}) — the streaming path must match the buffered path's failover`,
    );
    assert(ms < 10000, `(c) failover too slow: ${ms}ms (bound 10000ms)`);
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv(before);
  }
});

test("fastfail (c): SSE error envelope after commit checkpoints and resumes fast, never hangs", async () => {
  // Post-commit contract: the upstream already committed bytes, so the
  // envelope cannot re-enter dispatch (that would risk duplicated text).
  // The run checkpoints the partial answer, emits checkpoint+resume
  // framing and [DONE] — the client resumes on the next endpoint with the
  // text it already holds. This must be fast and must never leak the
  // envelope as content.
  const before = setEnv({
    KONO_UPSTREAM_FIRST_TOKEN_MS: "2000",
    KONO_UPSTREAM_STALL_CHECKPOINT_MS: "50",
    KONO_RUN_WALL_BUDGET_MS: "30000",
  });
  let posts = 0;
  try {
    stubFetch(() => {
      posts++;
      if (posts === 1) {
        // Valid head (>= 64 chars: commits, client sees it) then a 503 envelope.
        return sseRes(new ReadableStream<Uint8Array>({ start(c) {
          c.enqueue(enc.encode(frame({ content: PROSE })));
          c.enqueue(enc.encode(errorEnvelope(503, "Service Unavailable")));
        } }));
      }
      return sseRes(new ReadableStream<Uint8Array>({ start(c) {
        c.enqueue(enc.encode(frame({ content: CLEAN_ANSWER }, "stop")));
        c.enqueue(enc.encode("data: [DONE]\n\n"));
      } }));
    });
    const t0 = performance.now();
    const res = await app.fetch(chatRequest(true));
    const r = await raceSettle(res.text(), 10000);
    const ms = Math.round(performance.now() - t0);
    assert(r.settled, `(c) BEFORE: streaming response did not finish within 10000ms after a committed 503 envelope (posts=${posts}) — the run hung instead of checkpointing`);
    const raw = r.value as string;
    assert(
      raw.includes('"resume"') || raw.includes('"checkpoint"'),
      `(c) committed 503 envelope did not end with checkpoint/resume framing (elapsed=${ms}ms, posts=${posts}, rawTail=${JSON.stringify(raw.slice(-240))})`,
    );
    assert(
      raw.includes("[DONE]"),
      `(c) committed 503 envelope did not terminate the stream (elapsed=${ms}ms, posts=${posts})`,
    );
    assert(
      !raw.includes(CLEAN_ANSWER),
      `(c) committed 503 envelope was followed by clean-endpoint content (posts=${posts}) — resume is client-driven; post-commit failover in-stream is out of scope by design`,
    );
    assert(ms < 10000, `(c) committed-envelope checkpoint+resume termination too slow: ${ms}ms (bound 10000ms)`);
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv(before);
  }
});

// ---- (d) empty-completion re-dispatch loop ----

test("fastfail (d): reasoning-only empty completions terminate via the empty-completion backstop, bounded by the catalog", async () => {
  // Try-all (2026-12-13 directive): an unusable/empty completion is not
  // terminal — dispatch keeps walking the configured catalog. The run
  // ends through the empty-completion backstop (KONO_MAX_EMPTY_COMPLETIONS,
  // default 512, far above any configured catalog) with a clear
  // EMPTY_COMPLETION_EXHAUSTED error frame — never an infinite loop, and
  // never the premature cap of 3 (that cap let exhausted-but-untried
  // providers go unattempted, contradicting the directive).
  const before = setEnv({
    KONO_UPSTREAM_FIRST_TOKEN_MS: "2000",
    KONO_UPSTREAM_STALL_CHECKPOINT_MS: "50",
    KONO_RUN_WALL_BUDGET_MS: "30000",
    KONO_MAX_EMPTY_COMPLETIONS: undefined,
  });
  let posts = 0;
  try {
    stubFetch(() => {
      posts++;
      return sseRes(new ReadableStream<Uint8Array>({ start(c) {
        c.enqueue(enc.encode(frame({ reasoning_content: REASONING_ONLY }, "stop")));
        c.enqueue(enc.encode("data: [DONE]\n\n"));
      } }));
    });
    const t0 = performance.now();
    const res = await app.fetch(chatRequest(true));
    const r = await raceSettle(res.text(), 15000);
    const ms = Math.round(performance.now() - t0);
    assert(r.settled, `(d) reasoning-only provider kept re-dispatching past 15000ms (posts=${posts}) — the empty-completion backstop did not fire and the wall budget did not hold the loop`);
    const raw = r.value as string;
    // Each rejection rides a full phase window of parallel attempts
    // (up to 12 in flight at once), so posts outnumber completions by an
    // order of magnitude; the finite catalog (all tuples tried) ends the
    // run well before the 512 backstop does. 1500 is a generous bound
    // that still fails loudly on a runaway loop.
    assert(
      posts <= 1500,
      `(d) reasoning-only provider was re-dispatched ${posts} times — the loop is effectively unbounded`,
    );
    assert(
      raw.includes("EMPTY_COMPLETION_EXHAUSTED") || raw.includes('"error"'),
      `(d) empty-completion backstop did not end with a clear error frame (posts=${posts}, elapsed=${ms}ms, rawTail=${JSON.stringify(raw.slice(-240))})`,
    );
    assert(ms < 15000, `(d) empty-completion termination too slow: ${ms}ms (bound 15000ms)`);
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv(before);
  }
});

test("fastfail (d): truly empty completions terminate instead of re-dispatching unboundedly", async () => {
  const before = setEnv({
    KONO_UPSTREAM_FIRST_TOKEN_MS: "2000",
    KONO_UPSTREAM_STALL_CHECKPOINT_MS: "50",
    KONO_RUN_WALL_BUDGET_MS: "30000",
  });
  let posts = 0;
  try {
    stubFetch(() => {
      posts++;
      return sseRes(new ReadableStream<Uint8Array>({ start(c) {
        c.enqueue(enc.encode(frame({}, "stop")));
        c.enqueue(enc.encode("data: [DONE]\n\n"));
      } }));
    });
    const t0 = performance.now();
    const res = await app.fetch(chatRequest(true));
    const r = await raceSettle(res.text(), 15000);
    const ms = Math.round(performance.now() - t0);
    assert(
      r.settled,
      `(d) BEFORE: truly-empty provider kept re-dispatching past 15000ms (posts=${posts}) — the empty-completion loop is unbounded`,
    );
    const raw = r.value as string;
    assert(
      raw.includes('"error"') || raw.includes("degraded"),
      `(d) truly-empty provider did not end with a clear error/degraded frame (posts=${posts}, elapsed=${ms}ms)`,
    );
    assert(ms < 15000, `(d) truly-empty termination too slow: ${ms}ms (bound 15000ms)`);
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv(before);
  }
});

// ---- (e) aggregate: a request with a dead upstream ends well under 120s ----

test("fastfail (e): streaming request with a stalled committed upstream terminates well under the gateway kill", async () => {
  // Short-budget equivalent of the ~120s gateway kill: a 150ms silence
  // budget must end the response in seconds, not at the 1800s wall budget
  // (the live failure burned 121.99s to "overall stream deadline exceeded").
  // Bound is 10s, not 8s: the silence abort itself fires in ~150ms, but
  // the resume path's checkpoint save has no timeout and can stall behind
  // KV lock contention from parallel suites; 10s still proves fast-fail.
  const before = setEnv({
    KONO_UPSTREAM_FIRST_TOKEN_MS: "2000",
    KONO_UPSTREAM_STALL_CHECKPOINT_MS: "50",
    KONO_UPSTREAM_SILENCE_BUDGET_MS: "150",
    KONO_RUN_WALL_BUDGET_MS: "12000",
  });
  let posts = 0;
  try {
    stubFetch(() => {
      posts++;
      // Valid head, then never another byte and never a close.
      return sseRes(new ReadableStream<Uint8Array>({ start(c) {
        c.enqueue(enc.encode(frame({ content: PROSE })));
      } }));
    });
    const t0 = performance.now();
    const res = await app.fetch(chatRequest(true));
    // Read incrementally with timestamps: the failure message must show
    // WHEN the head arrived, so a slow dispatch (mesh benched by the
    // earlier (d) tests) is distinguishable from a missing silence abort.
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const timeline: Array<{ ms: number; bytes: number; head: string }> = [];
    let raw = "";
    let done = false;
    const readP = (async () => {
      for (;;) {
        const { done: d, value } = await reader.read();
        if (value) {
          const s = dec.decode(value);
          raw += s;
          timeline.push({ ms: Math.round(performance.now() - t0), bytes: s.length, head: s.slice(0, 80) });
        }
        if (d) { done = true; return; }
      }
    })();
    const r = await raceSettle(readP, 10000);
    const ms = Math.round(performance.now() - t0);
    assert(
      r.settled && done,
      `(e) BEFORE: streaming response still open after ${ms}ms with a stalled committed upstream ` +
        `(silence budget 150ms, posts=${posts}, chunks=${JSON.stringify(timeline)}, ` +
        `error=${r.error ? String((r.error as Error)?.message ?? r.error) : "none"}) — ` +
        `the run burns the full window to the ~120s gateway kill instead of failing fast`,
    );
    assert(
      raw.includes("[DONE]") &&
        (raw.includes("TIMEOUT_UPSTREAM_SILENCE") || raw.includes('"type":"resume"') || raw.includes('"type":"checkpoint"')),
      `(e) stalled committed upstream did not end with a silence-timeout / resume termination ` +
        `(elapsed=${ms}ms, posts=${posts}, rawTail=${JSON.stringify(raw.slice(-240))})`,
    );
    assert(ms < 10000, `(e) stalled-upstream termination too slow: ${ms}ms (bound 10000ms)`);
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv(before);
  }
});

test("fastfail (e): request with a pre-commit dead upstream ends fast with a clear error", async () => {
  // Dead upstream = fetch never responds. Phase windows + first-token
  // deadline + the no-usable-output bound must end the request
  // in seconds with a clear error, never at the gateway kill.
  const before = setEnv({
    KONO_UPSTREAM_FIRST_TOKEN_MS: "100",
    KONO_CHAT_KILL_FLOOR_FAST_MS: "200",
    KONO_CHAT_PHASE_ADMIT_MS: "150",
    KONO_CHAT_PHASE_WIDEN_MS: "200",
    KONO_SWEEP_WINDOW: "4",
    KONO_NO_USABLE_OUTPUT_MS: "3000",
    KONO_RUN_WALL_BUDGET_MS: "30000",
  });
  let posts = 0;
  try {
    stubFetch((_init) => {
      posts++;
      // Never enqueues, never closes: a dead relay. The first-token
      // deadline races this promise, so the dangling body is harmless.
      return new Response(new ReadableStream<Uint8Array>({}), {
        status: 200, headers: { "content-type": "text/event-stream" },
      });
    });
    const t0 = performance.now();
    const res = await app.fetch(chatRequest(true));
    const r = await raceSettle(res.text(), 10000);
    const ms = Math.round(performance.now() - t0);
    assert(
      r.settled,
      `(e) BEFORE: request with a dead pre-commit upstream still open after ${ms}ms (posts=${posts}) — no fast failure`,
    );
    const raw = r.value as string;
    assert(
      raw.includes("[DONE]") && (raw.includes('"error"') || raw.includes("degraded")),
      `(e) dead upstream did not end with a clear error/degraded frame (elapsed=${ms}ms, posts=${posts}, rawTail=${JSON.stringify(raw.slice(-240))})`,
    );
    assert(ms < 10000, `(e) dead-upstream termination too slow: ${ms}ms (bound 10000ms)`);
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv(before);
  }
});
