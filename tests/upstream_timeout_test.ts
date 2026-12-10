import { collectUpstream, openUpstream } from "../engine/dispatch/upstream.ts";
import { timeoutSetting, withReadDeadline } from "../engine/dispatch/timeouts.ts";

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

for (const phase of ["headers", "first-token", "tail"] as const) {
  Deno.test(`upstream aborts stalled ${phase}`, async () => {
    const original = globalThis.fetch;
    let signal: AbortSignal | undefined;
    Deno.env.set("KONO_UPSTREAM_FIRST_TOKEN_MS", "40");
    Deno.env.set("KONO_UPSTREAM_READ_IDLE_MS", "20");
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      if (phase === "headers") return new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      });
      const body = new ReadableStream<Uint8Array>({ start(ctrl) {
        signal!.addEventListener("abort", () => ctrl.error(signal!.reason), { once: true });
        if (phase === "tail") ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "A useful answer with enough plain text to commit the upstream token race immediately." } }] })}\n\n`));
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
      Deno.env.delete("KONO_UPSTREAM_READ_IDLE_MS");
    }
  });
}

Deno.test("successful reads clear deadline timers and do not abort", async () => {
  let aborted = false;
  const value = await withReadDeadline(Promise.resolve(42), 10, () => { aborted = true; }, "READ_IDLE");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert(value === 42 && !aborted);
});
