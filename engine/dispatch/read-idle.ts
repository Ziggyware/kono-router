/** Time only outstanding network reads, not parser buffering or downstream pauses. */
import { withReadDeadline } from "./timeouts.ts";

export function readIdleBody(body: ReadableStream<Uint8Array>, signal: AbortSignal, abort: (error: Error) => void, ms: number, active: () => boolean = () => true): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  const source = (async function* () {
    try {
      for (;;) {
        signal.throwIfAborted();
        const r = active() ? await withReadDeadline(reader.read(), ms, abort, "READ_IDLE") : await reader.read();
        signal.throwIfAborted();
        if (r.done) return;
        yield r.value;
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      void reader.cancel().catch(() => {});
    }
  })();
  // No prefetch: pauses in downstream consumption must not start a read timer.
  let closed = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const r = await source.next();
        if (closed) return;
        if (r.done) { closed = true; controller.close(); }
        else controller.enqueue(r.value);
      } catch (error) {
        if (!closed) { closed = true; controller.error(error); }
      }
    },
    cancel() {
      closed = true;
      signal.removeEventListener("abort", cancel);
      void reader.cancel().catch(() => {});
      void source.return(undefined).catch(() => {});
    },
  }, { highWaterMark: 0 });
}
