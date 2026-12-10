/** Time only outstanding network reads, not parser buffering or downstream pauses. */
import { withReadDeadline } from "./timeouts.ts";

export interface ReadIdleMonitor { pendingSince?: number; budgetMs: number; bytes: number }

export function readIdleBody(body: ReadableStream<Uint8Array>, signal: AbortSignal, abort: (error: Error) => void, ms: number, active: () => boolean = () => true, monitor?: ReadIdleMonitor): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  const source = (async function* () {
    try {
      for (;;) {
        signal.throwIfAborted();
        const timed = active();
        if (monitor) monitor.pendingSince = timed ? performance.now() : undefined;
        let r: ReadableStreamReadResult<Uint8Array>;
        try { r = timed ? await withReadDeadline(reader.read(), ms, abort, "READ_IDLE") : await reader.read(); }
        finally { if (monitor) monitor.pendingSince = undefined; }
        if (monitor && r.value) monitor.bytes += r.value.length;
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
