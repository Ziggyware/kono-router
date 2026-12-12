/** Time only outstanding network reads, not parser buffering or downstream pauses.
 *
 * Stall handling (no 120s kill): when no upstream bytes arrive for the
 * stall-checkpoint interval, the run is NOT aborted. Instead a stall event
 * fires through `onStall` (the chat layer checkpoints the run there) and
 * the same outstanding read is awaited again with a fresh interval. A
 * reasoning provider that thinks silently for minutes, and a relay that
 * pauses between chunks, both survive; only the client disconnect, the
 * shared run wall budget, or a first-token failure can end the run.
 *
 * Host-side truth: Render free-tier and upstream gateway limits still
 * exist outside this code and cannot be removed by a timer. A host-side
 * cut is handled by checkpoint+resume, not by killing the run here. */
export interface StallInfo { stallMs: number; bytes: number; stalls: number }
export type StallHandler = (info: StallInfo) => Promise<void> | void;

export interface ReadIdleMonitor { pendingSince?: number; budgetMs: number; bytes: number; stalls?: number }

export function readIdleBody(body: ReadableStream<Uint8Array>, signal: AbortSignal, abort: (error: Error) => void, ms: number, active: () => boolean = () => true, monitor?: ReadIdleMonitor, onStall?: StallHandler): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  // `abort` is retained for signature compatibility (callers pass the
  // upstream aborter); a stall never invokes it. External aborts still
  // flow through `signal`, which is the only thing that ends a read.
  void abort;
  const source = (async function* () {
    // The outstanding reader.read() promise is kept across stall
    // intervals: re-issuing read() while one is pending is invalid.
    let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
    let stalls = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        const timed = active();
        if (monitor) monitor.pendingSince = timed ? performance.now() : undefined;
        try {
          if (!pending) pending = reader.read();
          let r: ReadableStreamReadResult<Uint8Array>;
          if (timed) {
            const stalled = await new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => resolve(true), ms);
              pending!.then(
                () => { clearTimeout(timer); resolve(false); },
                () => { clearTimeout(timer); resolve(false); },
              );
            });
            if (stalled) {
              stalls++;
              if (monitor) monitor.stalls = stalls;
              if (onStall) {
                try { await onStall({ stallMs: ms, bytes: monitor?.bytes ?? 0, stalls }); }
                catch { /* a stall hook must never break the stream */ }
              }
              signal.throwIfAborted();
              continue;
            }
            r = await pending;
          } else {
            r = await pending;
          }
          pending = null;
          if (monitor && r.value) monitor.bytes += r.value.length;
          signal.throwIfAborted();
          if (r.done) return;
          yield r.value;
        } finally { if (monitor) monitor.pendingSince = undefined; }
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
