import { ChatLifetime, chatDeadlineAutoContinueRounds, optionalPreflight, runWallBudgetMs } from "../routes/chat/lifetime.ts";
import { chatEventBody, idleBuffered, keepalive } from "../routes/chat/idle.ts";
function assert(value: unknown, message = "assertion failed"): asserts value { if (!value) throw new Error(message); }
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function budget(ms: number, test: () => Promise<void>) {
  // One shared wall budget per run: pin it to the millisecond value the
  // test asks for. No per-mode deadline, no floor, no fresh windows.
  const key = "KONO_RUN_WALL_BUDGET_MS";
  const original = Deno.env.get(key);
  try {
    Deno.env.set(key, String(ms));
    await test();
  } finally {
    if (original === undefined) Deno.env.delete(key); else Deno.env.set(key, original);
  }
}
async function rejected(work: Promise<unknown>, pattern: RegExp) {
  try { await work; throw new Error("unexpected success"); }
  catch (e) { assert(pattern.test(String(e)), String(e)); }
}
/** Poll until the lifetime aborts; returns the elapsed ms at abort. */
async function abortAfterMs(life: ChatLifetime, timeoutMs = 500): Promise<number> {
  const t0 = performance.now();
  while (!life.signal.aborted) {
    if (performance.now() - t0 > timeoutMs) throw new Error("lifetime did not abort in time");
    await delay(5);
  }
  return performance.now() - t0;
}

Deno.test("hung preflight obeys the shared wall budget and cannot resume after late completion", () => budget(20, async () => {
  const life = new ChatLifetime(new AbortController().signal);
  let finish!: () => void, dispatched = false;
  const pending = new Promise<void>((r) => { finish = r; });
  const setup = async () => {
    await life.wait(() => pending);
    dispatched = true;
  };
  await rejected(setup(), /RUN_BUDGET_EXHAUSTED/);
  assert(!/TIMEOUT_GLOBAL/.test(String(life.signal.reason)), "budget exhaustion is accounting, not a deadline abort");
  finish(); await Promise.resolve();
  assert(!dispatched && life.signal.aborted);
  life.dispose();
}));

Deno.test("resolved mode charges elapsed setup time and never restarts the clock", () => budget(1000, async () => {
  const life = new ChatLifetime(new AbortController().signal);
  try {
    await delay(25);
    life.selectMode("fast");
    const remaining = life.remainingMs;
    assert(remaining < 1000 && remaining > 900, `mode selection must charge elapsed time, remaining=${remaining}`);
    life.selectMode("reasoning");
    assert(life.remainingMs <= remaining, "a second mode selection must not reset the clock either");
    assert(!life.signal.aborted);
  } finally { life.dispose(); }
}));

Deno.test("setup time past the shared budget ends the run before mode selection", () => budget(20, async () => {
  const life = new ChatLifetime(new AbortController().signal);
  try {
    await delay(30);
    assert(life.signal.aborted, "budget spent during setup must end the run");
    assert(/RUN_BUDGET_EXHAUSTED/.test(String(life.signal.reason)), String(life.signal.reason));
    try { life.selectMode("fast"); throw new Error("unexpected success"); }
    catch (e) { assert(/RUN_BUDGET_EXHAUSTED/.test(String(e))); }
  } finally { life.dispose(); }
}));

Deno.test("already-disconnected requests never start work; dispose removes client listener", async () => {
  const client = new AbortController(); client.abort();
  const life = new ChatLifetime(client.signal); let started = false;
  await rejected(life.wait(() => { started = true; }), /CLIENT_DISCONNECTED/);
  assert(!started); life.dispose();
  const other = new AbortController(); const done = new ChatLifetime(other.signal);
  done.dispose(); other.abort(); assert(String(done.signal.reason).includes("REQUEST_CLOSED"));
});

Deno.test("cancellation bounds an uncooperative tool and prevents a second round", async () => {
  const client = new AbortController(), life = new ChatLifetime(client.signal);
  let started = 0, complete!: () => void;
  const rounds = async () => {
    await life.wait(() => { started++; return new Promise<void>((r) => { complete = r; }); });
    await life.wait(() => { started++; });
  };
  const pending = rounds(); await Promise.resolve(); client.abort();
  await rejected(pending, /CLIENT_DISCONNECTED/); complete(); await Promise.resolve();
  assert(started === 1); life.dispose();
});

Deno.test("optional preflight cancels its local signal and clears its timer", async () => {
  const life = new ChatLifetime(new AbortController().signal); let signal!: AbortSignal;
  try {
    const value = await optionalPreflight(life, 10, (s) => { signal = s; return new Promise(() => {}); });
    assert(value === null && signal.aborted && !life.signal.aborted);
    const pending = optionalPreflight(life, 60_000, () => new Promise(() => {}));
    life.abort(new Error("TIMEOUT_GLOBAL")); await rejected(pending, /TIMEOUT_GLOBAL/);
  } finally { life.dispose(); }
});

Deno.test("keepalive does not extend the wall budget even when the source hangs", () => budget(20, async () => {
  const life = new ChatLifetime(new AbortController().signal);
  let finish!: () => void;
  async function* hung() { await new Promise<void>((r) => { finish = r; }); yield "late"; }
  let text = "";
  for await (const frame of keepalive(hung(), 5, life)) text += frame;
  assert(text.includes(": keepalive") && text.includes('"type":"budget"') && text.includes("[DONE]") && !text.includes("late"));
  finish(); await Promise.resolve();
}));

Deno.test("SSE body cancellation aborts immediately during pending source next", async () => {
  const life = new ChatLifetime(new AbortController().signal); let finish!: () => void;
  async function* hung() { await new Promise<void>((r) => { finish = r; }); yield "late"; }
  const reader = chatEventBody(keepalive(hung(), 60_000, life), life).getReader();
  const reading = reader.read(); await Promise.resolve(); await Promise.resolve();
  await reader.cancel(); assert(life.signal.aborted);
  await reading; finish(); await Promise.resolve();
});

Deno.test("buffered whitespace terminates with JSON budget error for hung generation", () => budget(100, async () => {
  const original = Deno.env.get("KONO_IDLE_MS"); Deno.env.set("KONO_IDLE_MS", "50");
  const life = new ChatLifetime(new AbortController().signal);
  try {
    const response = await idleBuffered(new Promise(() => {}), () => { throw new Error("must not rerun generation"); }, {}, life);
    const text = await response.text();
    assert(text.startsWith(" ") && JSON.parse(text).error.type === "budget");
  } finally { life.dispose(); original === undefined ? Deno.env.delete("KONO_IDLE_MS") : Deno.env.set("KONO_IDLE_MS", original); }
}));

Deno.test("buffered early budget exhaustion is explicit 504 and successful results stay intact", () => budget(20, async () => {
  const life = new ChatLifetime(new AbortController().signal);
  const response = await idleBuffered(new Promise(() => {}), async () => new Response("wrong"), {}, life);
  assert(response.status === 504 && (await response.json()).error.type === "budget");
  const success = new ChatLifetime(new AbortController().signal);
  const good = await idleBuffered(Promise.resolve(Response.json({ ok: true })), async () => new Response("wrong"), {}, success);
  assert((await good.json()).ok);
}));

Deno.test("buffered cancellation clears whitespace timer and consumes late rejection", async () => {
  const original = Deno.env.get("KONO_IDLE_MS"); Deno.env.set("KONO_IDLE_MS", "50");
  const life = new ChatLifetime(new AbortController().signal);
  let reject!: (e: Error) => void;
  try {
    const response = await idleBuffered(new Promise((_resolve, r) => { reject = r; }), async () => new Response("wrong"), {}, life);
    const reader = response.body!.getReader(); await reader.read();
    await reader.cancel(); assert(life.signal.aborted);
    reject(new Error("late private tool error"));
    await Promise.resolve(); await Promise.resolve();
  } finally { life.dispose(); original === undefined ? Deno.env.delete("KONO_IDLE_MS") : Deno.env.set("KONO_IDLE_MS", original); }
});

Deno.test("successful SSE completes without cancellation error and clears lifetime", async () => {
  const life = new ChatLifetime(new AbortController().signal);
  async function* source() { yield "data: [DONE]\n\n"; }
  const text = await new Response(chatEventBody(keepalive(source(), 1000, life), life)).text();
  assert(text === "data: [DONE]\n\n" && life.signal.aborted);
});

Deno.test("one shared wall budget replaces the per-mode deadlines: 1800s default, stale overrides inert", () => {
  const budgetKey = "KONO_RUN_WALL_BUDGET_MS";
  const before = Deno.env.get(budgetKey);
  const stale = ["KONO_CHAT_TIMEOUT_FAST_MS", "KONO_CHAT_TIMEOUT_SMART_MS", "KONO_CHAT_TIMEOUT_CODE_MS", "KONO_CHAT_TIMEOUT_REASONING_MS", "KONO_CHAT_OVERALL_DEADLINE_MS", "KONO_CHAT_DEADLINE_FLOOR_MS"].map((k) => [k, Deno.env.get(k)] as const);
  try {
    Deno.env.delete(budgetKey);
    assert(runWallBudgetMs() === 1_800_000, "shared wall budget defaults to thirty minutes");
    // Stale per-mode / overall / floor overrides can no longer kill a run.
    for (const [k] of stale) Deno.env.set(k, "120000");
    assert(runWallBudgetMs() === 1_800_000, "a stale 120s override must not change the shared budget");
    Deno.env.set(budgetKey, "600000");
    assert(runWallBudgetMs() === 600_000, "an explicit budget below the default is honoured");
    Deno.env.set(budgetKey, "7200000");
    assert(runWallBudgetMs() === 1_800_000, "the budget stays bounded by the thirty-minute ceiling");
    Deno.env.set(budgetKey, "invalid");
    assert(runWallBudgetMs() === 1_800_000, "invalid budgets retain the default");
    Deno.env.set(budgetKey, "0");
    assert(runWallBudgetMs() === 1_800_000, "a non-positive value is not a budget; the default applies");
  } finally {
    if (before === undefined) Deno.env.delete(budgetKey); else Deno.env.set(budgetKey, before);
    for (const [k, v] of stale) { if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v); }
  }
});

Deno.test("the shared budget caps total wall time across continuations: no stacking", () =>
  budget(80, async () => {
    const roundsKey = "KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS";
    const prevRounds = Deno.env.get(roundsKey);
    try {
      // Default 2 auto-continuation rounds must NOT grant fresh windows:
      // the run ends at ~80ms, not 80ms x 3 windows.
      Deno.env.delete(roundsKey);
      assert(chatDeadlineAutoContinueRounds() === 2, "auto-continue rounds default to 2");
      const life = new ChatLifetime(new AbortController().signal);
      try {
        const elapsed = await abortAfterMs(life, 500);
        assert(elapsed >= 60 && elapsed < 160, `run must end at the shared budget (~80ms), ended at ${elapsed}ms`);
        assert(life.deadlineExtensions === 0, `no fresh windows may be granted, got ${life.deadlineExtensions}`);
        assert(/RUN_BUDGET_EXHAUSTED: 80ms shared run wall budget/.test(String(life.signal.reason)), String(life.signal.reason));
      } finally { life.dispose(); }

      // Even 5 rounds cannot extend the budget.
      Deno.env.set(roundsKey, "5");
      assert(chatDeadlineAutoContinueRounds() === 5);
      const generous = new ChatLifetime(new AbortController().signal);
      try {
        const elapsed = await abortAfterMs(generous, 500);
        assert(elapsed >= 60 && elapsed < 160, `rounds=5 must not extend the budget, ended at ${elapsed}ms`);
        assert(generous.deadlineExtensions === 0, "rounds=5 still grants no fresh windows");
      } finally { generous.dispose(); }
    } finally {
      if (prevRounds === undefined) Deno.env.delete(roundsKey); else Deno.env.set(roundsKey, prevRounds);
    }
  }));

// Regression (2026-12-13 live failure): one tool round, then the stream
// died at 45.7s with no terminal frame — keepalive rethrew any error
// that escaped the generator while the lifetime was not aborted, and
// chatEventBody errored the transport. Every termination must now carry
// the real error in a terminal frame plus [DONE].
Deno.test("keepalive frames a generator error instead of ending silently", async () => {
  const life = new ChatLifetime(new AbortController().signal);
  async function* dying(): AsyncGenerator<string> {
    yield 'data: {"choices":[]}\n\n';
    throw new Error("TIMEOUT_UPSTREAM_SILENCE: upstream went silent");
  }
  let text = "";
  for await (const frame of keepalive(dying(), 5_000, life)) text += frame;
  assert(text.includes("TIMEOUT_UPSTREAM_SILENCE"), text);
  assert(text.includes('"type":"stream_error"'), text);
  assert(text.includes("[DONE]"), text);
});

Deno.test("chatEventBody closes with a terminal frame on source error", async () => {
  const life = new ChatLifetime(new AbortController().signal);
  async function* dying(): AsyncGenerator<string> {
    yield 'data: {"choices":[]}\n\n';
    throw new Error("checkpoint machinery exploded");
  }
  const text = await new Response(chatEventBody(dying(), life)).text();
  assert(text.includes("checkpoint machinery exploded"), text);
  assert(text.includes("[DONE]"), text);
});
