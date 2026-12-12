import { CHAT_DEADLINE_FLOOR_MS, ChatLifetime, chatOverallDeadlineMs, chatTimeoutMs, optionalPreflight } from "../routes/chat/lifetime.ts";
import { chatEventBody, idleBuffered, keepalive } from "../routes/chat/idle.ts";
function assert(value: unknown, message = "assertion failed"): asserts value { if (!value) throw new Error(message); }
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function budget(ms: number, test: () => Promise<void>) {
  // Short budgets must stay reachable in tests: pin the five-minute floor to its minimum,
  // then set every mode budget to the millisecond value the test asks for.
  const keys = ["FAST", "SMART", "CODE", "REASONING"].map((m) => `KONO_CHAT_TIMEOUT_${m}_MS`);
  const original = keys.map((k) => Deno.env.get(k)), floor = Deno.env.get("KONO_CHAT_DEADLINE_FLOOR_MS");
  try {
    Deno.env.set("KONO_CHAT_DEADLINE_FLOOR_MS", "1");
    for (const k of keys) Deno.env.set(k, String(ms));
    await test();
  } finally {
    keys.forEach((k, i) => original[i] === undefined ? Deno.env.delete(k) : Deno.env.set(k, original[i]!));
    if (floor === undefined) Deno.env.delete("KONO_CHAT_DEADLINE_FLOOR_MS"); else Deno.env.set("KONO_CHAT_DEADLINE_FLOOR_MS", floor);
  }
}
async function rejected(work: Promise<unknown>, pattern: RegExp) {
  try { await work; throw new Error("unexpected success"); }
  catch (e) { assert(pattern.test(String(e)), String(e)); }
}

Deno.test("hung preflight obeys provisional deadline and cannot resume after late completion", () => budget(20, async () => {
  const life = new ChatLifetime(new AbortController().signal);
  let finish!: () => void, dispatched = false;
  const pending = new Promise<void>((r) => { finish = r; });
  const setup = async () => {
    await life.wait(() => pending);
    dispatched = true;
  };
  await rejected(setup(), /TIMEOUT_GLOBAL/);
  finish(); await Promise.resolve();
  assert(!dispatched && life.signal.aborted);
  life.dispose();
}));

Deno.test("resolved mode charges elapsed setup time, does not restart clock", () => budget(1000, async () => {
  // Pin legacy semantics (0 auto-continuations): with extensions enabled
  // an exhausted budget would auto-continue instead of aborting here.
  const roundsKey = "KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS";
  const prevRounds = Deno.env.get(roundsKey);
  Deno.env.set(roundsKey, "0");
  const life = new ChatLifetime(new AbortController().signal);
  try {
    await delay(25);
    Deno.env.set("KONO_CHAT_TIMEOUT_FAST_MS", "10");
    try { life.selectMode("fast"); throw new Error("unexpected success"); }
    catch (e) { assert(String(e).includes("TIMEOUT_GLOBAL")); }
    assert(life.signal.aborted);
  } finally {
    life.dispose();
    if (prevRounds === undefined) Deno.env.delete(roundsKey); else Deno.env.set(roundsKey, prevRounds);
  }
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

Deno.test("keepalive does not extend timeout even when the source hangs", () => budget(20, async () => {
  const life = new ChatLifetime(new AbortController().signal);
  let finish!: () => void;
  async function* hung() { await new Promise<void>((r) => { finish = r; }); yield "late"; }
  let text = "";
  for await (const frame of keepalive(hung(), 5, life)) text += frame;
  assert(text.includes(": keepalive") && text.includes('"type":"timeout"') && text.includes("[DONE]") && !text.includes("late"));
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

Deno.test("buffered whitespace terminates with JSON timeout for hung generation", () => budget(100, async () => {
  const original = Deno.env.get("KONO_IDLE_MS"); Deno.env.set("KONO_IDLE_MS", "50");
  const life = new ChatLifetime(new AbortController().signal);
  try {
    const response = await idleBuffered(new Promise(() => {}), () => { throw new Error("must not rerun generation"); }, {}, life);
    const text = await response.text();
    assert(text.startsWith(" ") && JSON.parse(text).error.type === "timeout");
  } finally { life.dispose(); original === undefined ? Deno.env.delete("KONO_IDLE_MS") : Deno.env.set("KONO_IDLE_MS", original); }
}));

Deno.test("buffered early timeout is explicit 504 and successful results stay intact", () => budget(20, async () => {
  const life = new ChatLifetime(new AbortController().signal);
  const response = await idleBuffered(new Promise(() => {}), async () => new Response("wrong"), {}, life);
  assert(response.status === 504 && (await response.json()).error.type === "timeout");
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

Deno.test("all chat modes default to fifteen minutes and stale short overrides hit the five-minute floor", () => {
  const floor = Deno.env.get("KONO_CHAT_DEADLINE_FLOOR_MS");
  Deno.env.delete("KONO_CHAT_DEADLINE_FLOOR_MS");
  try {
    for (const mode of ["fast", "smart", "code", "reasoning"] as const) {
      const key = `KONO_CHAT_TIMEOUT_${mode.toUpperCase()}_MS`;
      const original = Deno.env.get(key);
      try {
        Deno.env.delete(key);
        assert(chatTimeoutMs(mode) === 900_000, `${mode} default must be fifteen minutes`);
        // A stale 120000 override produced the reported `overall deadline 120s`.
        Deno.env.set(key, "120000");
        assert(chatTimeoutMs(mode) === CHAT_DEADLINE_FLOOR_MS, "short overrides are raised to the five-minute floor");
        Deno.env.set(key, "600000");
        assert(chatTimeoutMs(mode) === 600_000, "explicit overrides above the floor remain effective");
        Deno.env.set(key, "7200000");
        assert(chatTimeoutMs(mode) === 1_800_000, "overrides stay bounded by the thirty-minute ceiling");
        Deno.env.set(key, "invalid");
        assert(chatTimeoutMs(mode) === 900_000, "invalid overrides retain the default");
        Deno.env.set(key, "0");
        assert(chatTimeoutMs(mode) === 900_000, "a non-positive value is not a deadline; the default applies");
      } finally {
        if (original === undefined) Deno.env.delete(key); else Deno.env.set(key, original);
      }
    }
  } finally { if (floor !== undefined) Deno.env.set("KONO_CHAT_DEADLINE_FLOOR_MS", floor); }
});

Deno.test("the deadline floor itself stays configurable and a provisional deadline is never shorter", async () => {
  const original = Deno.env.get("KONO_CHAT_DEADLINE_FLOOR_MS");
  try {
    Deno.env.set("KONO_CHAT_DEADLINE_FLOOR_MS", "1000");
    const fast = Deno.env.get("KONO_CHAT_TIMEOUT_FAST_MS");
    Deno.env.set("KONO_CHAT_TIMEOUT_FAST_MS", "100");
    assert(chatTimeoutMs("fast") === 1000, "a raised floor wins over a shorter mode deadline");
    if (fast === undefined) Deno.env.delete("KONO_CHAT_TIMEOUT_FAST_MS"); else Deno.env.set("KONO_CHAT_TIMEOUT_FAST_MS", fast);
    // The provisional budget (largest mode cap) is bounded by the floor as well.
    const life = new ChatLifetime(new AbortController().signal);
    try { assert(life.remainingMs >= 1000, "provisional remaining budget must honour the floor"); }
    finally { life.dispose(); }
  } finally {
    if (original === undefined) Deno.env.delete("KONO_CHAT_DEADLINE_FLOOR_MS"); else Deno.env.set("KONO_CHAT_DEADLINE_FLOOR_MS", original);
  }
});

Deno.test("overall stream deadline overrides every mode and honours explicit short values", () => {
  const overall = Deno.env.get("KONO_CHAT_OVERALL_DEADLINE_MS");
  const floor = Deno.env.get("KONO_CHAT_DEADLINE_FLOOR_MS");
  const smart = Deno.env.get("KONO_CHAT_TIMEOUT_SMART_MS");
  try {
    Deno.env.delete("KONO_CHAT_OVERALL_DEADLINE_MS");
    assert(chatOverallDeadlineMs() === 0, "unset overall means per-mode deadlines");
    Deno.env.set("KONO_CHAT_TIMEOUT_SMART_MS", "600000");
    assert(chatTimeoutMs("smart") === 600_000, "per-mode deadline applies without overall");
    // One master knob for all modes; explicit intent bypasses the floor.
    Deno.env.set("KONO_CHAT_OVERALL_DEADLINE_MS", "1800000");
    for (const mode of ["fast", "smart", "code", "reasoning"] as const) assert(chatTimeoutMs(mode) === 1_800_000, `${mode} honours overall deadline`);
    Deno.env.set("KONO_CHAT_OVERALL_DEADLINE_MS", "120000");
    assert(chatTimeoutMs("fast") === 120_000, "explicit 120s overall is deliberate, not raised to the floor");
    Deno.env.set("KONO_CHAT_OVERALL_DEADLINE_MS", "99999999");
    assert(chatTimeoutMs("fast") === 1_800_000, "overall stays bounded by the thirty-minute ceiling");
    Deno.env.set("KONO_CHAT_OVERALL_DEADLINE_MS", "0");
    assert(chatTimeoutMs("smart") === 600_000, "0 restores per-mode deadlines");
    Deno.env.set("KONO_CHAT_OVERALL_DEADLINE_MS", "invalid");
    assert(chatTimeoutMs("smart") === 600_000, "invalid overall falls back to per-mode deadlines");
  } finally {
    if (overall === undefined) Deno.env.delete("KONO_CHAT_OVERALL_DEADLINE_MS"); else Deno.env.set("KONO_CHAT_OVERALL_DEADLINE_MS", overall);
    if (floor === undefined) Deno.env.delete("KONO_CHAT_DEADLINE_FLOOR_MS"); else Deno.env.set("KONO_CHAT_DEADLINE_FLOOR_MS", floor);
    if (smart === undefined) Deno.env.delete("KONO_CHAT_TIMEOUT_SMART_MS"); else Deno.env.set("KONO_CHAT_TIMEOUT_SMART_MS", smart);
  }
});

Deno.test("overall deadline auto-continues through extra budget windows instead of aborting", () =>
  budget(80, async () => {
    const roundsKey = "KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS";
    const overallKey = "KONO_CHAT_OVERALL_DEADLINE_MS";
    const prevRounds = Deno.env.get(roundsKey), prevOverall = Deno.env.get(overallKey);
    Deno.env.delete(overallKey);
    try {
      // Default 2 extensions: 80ms budget x3 windows.
      Deno.env.delete(roundsKey);
      const life = new ChatLifetime(new AbortController().signal);
      try {
        await delay(190);
        assert(!life.signal.aborted, "stream must survive the first deadline via auto-continue");
        assert(life.deadlineExtensions === 2, `expected 2 extensions consumed, got ${life.deadlineExtensions}`);
        await delay(130);
        assert(life.signal.aborted, "stream aborts once auto-continuations are exhausted");
        assert(/TIMEOUT_GLOBAL: 80ms total request deadline \(after 2 auto-continuations\)/.test(String(life.signal.reason)), String(life.signal.reason));
      } finally { life.dispose(); }

      // 0 extensions: legacy abort at the first deadline.
      Deno.env.set(roundsKey, "0");
      const strict = new ChatLifetime(new AbortController().signal);
      try {
        await delay(130);
        assert(strict.signal.aborted && strict.deadlineExtensions === 0, "rounds=0 aborts at the first deadline");
        assert(/TIMEOUT_GLOBAL: 80ms total request deadline$/.test(String(strict.signal.reason)), String(strict.signal.reason));
      } finally { strict.dispose(); }
    } finally {
      if (prevRounds === undefined) Deno.env.delete(roundsKey); else Deno.env.set(roundsKey, prevRounds);
      if (prevOverall === undefined) Deno.env.delete(overallKey); else Deno.env.set(overallKey, prevOverall);
    }
  }));
