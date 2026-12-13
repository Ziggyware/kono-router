import { collectUpstream, openUpstream } from "../engine/dispatch/upstream.ts";
import { timeoutSetting, withReadDeadline } from "../engine/deadline.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}

Deno.test("deadline aborts a pending read with a classified timeout reason", async () => {
  let reason: Error | undefined;
  try {
    await withReadDeadline(new Promise(() => {}), 10, (e) => { reason = e; }, "READ_IDLE");
    throw new Error("expected timeout");
  } catch (e) {
    assert(e === reason && reason?.message.includes("TIMEOUT_UPSTREAM_READ_IDLE"));
  }
});

Deno.test("timeout settings reject non-positive/invalid values and clamp", () => {
  const key = "KONO_TEST_TIMEOUT_MS";
  try {
    for (const value of ["", "0", "-1", "NaN", "Infinity"]) {
      Deno.env.set(key, value);
      assert(timeoutSetting(key, 50) === 50);
    }
    Deno.env.set(key, "200");
    assert(timeoutSetting(key, 50, 100) === 100);
  } finally { Deno.env.delete(key); }
});

const enc = new TextEncoder();
const answer = "A useful answer with enough plain text to commit the upstream token race immediately.";
const frame = (delta: unknown, finish?: string) => `data: ${JSON.stringify({ choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`;

// First-token liveness is NOT the 120s issue: a stalled connect or a
// provider that never emits a first token still aborts.
for (const phase of ["headers", "first-token"] as const) {
  Deno.test(`upstream aborts stalled ${phase} (first-token liveness)`, async () => {
    const original = globalThis.fetch;
    let signal: AbortSignal | undefined;
    Deno.env.set("KONO_UPSTREAM_FIRST_TOKEN_MS", "40");
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      if (phase === "headers") return new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      });
      const body = new ReadableStream<Uint8Array>({ start(ctrl) {
        signal!.addEventListener("abort", () => ctrl.error(signal!.reason), { once: true });
      } });
      return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
    }) as typeof fetch;
    try {
      await collectUpstream(await openUpstream("https://example.invalid/chat", {}, {}, new AbortController().signal));
      throw new Error("expected timeout");
    } catch (e) {
      assert(String(e).includes("TIMEOUT_UPSTREAM"), String(e));
      assert(signal?.aborted, "fetch must be aborted, not merely raced");
    } finally {
      globalThis.fetch = original;
      Deno.env.delete("KONO_UPSTREAM_FIRST_TOKEN_MS");
    }
  });
}

Deno.test("upstream silent past the old 120s kill window does NOT abort: it stalls, checkpoints, and resumes", async () => {
  // Acceptance (a): the old read-idle kill aborted a healthy stream after
  // 120s of upstream silence. Silence is now a stall, not a kill. Test
  // scale: the 120s kill window is represented by a 10ms stall-checkpoint
  // interval. Wait for the stall events themselves, not a guessed sleep:
  // timer coalescing under load made a fixed 150ms assertion flaky, while
  // the event-driven wait finishes as soon as the third checkpoint lands.
  const original = globalThis.fetch;
  let signal: AbortSignal | undefined;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stalls: Array<{ stallMs: number; bytes: number; stalls: number }> = [];
  let resolveStalls!: () => void;
  const threeStalls = new Promise<void>((resolve) => { resolveStalls = resolve; });
  Deno.env.set("KONO_UPSTREAM_FIRST_TOKEN_MS", "2000");
  Deno.env.set("KONO_UPSTREAM_STALL_CHECKPOINT_MS", "10");
  globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        signal!.addEventListener("abort", () => c.error(signal!.reason), { once: true });
        c.enqueue(enc.encode(frame({ content: answer })));
      },
    }), { headers: { "content-type": "text/event-stream" } }));
  }) as typeof fetch;
  try {
    const up = await openUpstream("https://example.invalid/chat", {}, {}, new AbortController().signal, true, "follow", {
      onStall: (info) => {
        stalls.push(info);
        if (stalls.length >= 3) resolveStalls();
      },
    });
    const pending = collectUpstream(up);
    await Promise.race([
      threeStalls,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`expected 3 stall checkpoints, got ${stalls.length}`)), 2_000)
      ),
    ]);
    assert(!signal!.aborted, "a silent upstream must not abort the run");
    assert(stalls.length >= 3, `expected stall checkpoints during silence, got ${stalls.length}`);
    assert(stalls.every((s) => s.stallMs === 10 && s.bytes > 0), "stall reports carry the interval and bytes so far");
    controller.enqueue(enc.encode(frame({ content: " Continued after the silence." }, "stop")));
    controller.enqueue(enc.encode("data: [DONE]\n\n"));
    const result = await pending;
    assert(result.content === answer + " Continued after the silence.", JSON.stringify(result.content));
  } finally {
    globalThis.fetch = original;
    Deno.env.delete("KONO_UPSTREAM_FIRST_TOKEN_MS");
    Deno.env.delete("KONO_UPSTREAM_STALL_CHECKPOINT_MS");
  }
});

Deno.test("successful reads clear deadline timers and do not abort", async () => {
  let aborted = false;
  const value = await withReadDeadline(Promise.resolve(42), 10, () => { aborted = true; }, "READ_IDLE");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert(value === 42 && !aborted);
});
