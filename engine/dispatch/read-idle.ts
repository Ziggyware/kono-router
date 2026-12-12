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
 * Post-commit silence budget (Packet B): `options.silenceBudgetMs` bounds
 * CONSECUTIVE silence with zero bytes on a committed stream (default 30s
 * via KONO_UPSTREAM_SILENCE_BUDGET_MS, see engine/deadline.ts).
 * Past the budget the pending read aborts with
 * `TIMEOUT_UPSTREAM_SILENCE: <ms>ms` — classified as a timeout and
 * gateway-cutoff-routable (resume if text committed, failover if not).
 * The abort is attempt-scoped: it calls the caller's `abort`, which in
 * openUpstream aborts only that attempt's controller, never the run. The
 * stall hook keeps firing at its interval while the budget has not
 * expired; the budget wait is the sooner of the stall interval and the
 * remaining budget, so a dead relay is cut at the budget instead of at
 * the next 60s checkpoint. A downstream pause (active() false) arms
 * neither the stall timer nor the budget.
 *
 * Host-side truth: Render free-tier and upstream gateway limits still
 * exist outside this code and cannot be removed by a timer. A host-side
 * cut is handled by checkpoint+resume, not by killing the run here. */
export interface StallInfo { stallMs: number; bytes: number; stalls: number }
export type StallHandler = (info: StallInfo) => Promise<void> | void;

/** Options for readIdleBody. `silenceBudgetMs` bounds consecutive
 *  zero-byte silence on a committed stream; unset (or non-positive)
 *  disables the budget and preserves stall-only behaviour. */
export interface ReadIdleOptions { silenceBudgetMs?: number }

export interface ReadIdleMonitor { pendingSince?: number; budgetMs: number; bytes: number; stalls?: number }

export function readIdleBody(body: ReadableStream<Uint8Array>, signal: AbortSignal, abort: (error: Error) => void, ms: number, active: () => boolean = () => true, monitor?: ReadIdleMonitor, onStall?: StallHandler, options?: ReadIdleOptions): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  // `abort` ends the attempt: the upstream layer passes its per-attempt
  // aborter, and the silence budget (below) is the only path here that
  // invokes it. External aborts still flow through `signal`, which is the
  // only other thing that ends a read.
  const silenceBudgetMs = options?.silenceBudgetMs;
  const budgetOn = typeof silenceBudgetMs === "number" && Number.isFinite(silenceBudgetMs) && silenceBudgetMs > 0;
  const source = (async function* () {
    // The outstanding reader.read() promise is kept across stall
    // intervals: re-issuing read() while one is pending is invalid.
    let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
    let stalls = 0;
    // Last read issue (or generator start): the silence budget measures
    // consecutive zero-byte time of the outstanding read from here. It is
    // reset when a new read is issued — not on byte arrival — so a
    // downstream pause between reads does not burn the budget: no read is
    // outstanding while the consumer is paused, so no silence accrues.
    let silentSince = performance.now();
    try {
      for (;;) {
        signal.throwIfAborted();
        const timed = active();
        if (monitor) monitor.pendingSince = timed ? performance.now() : undefined;
        try {
          if (!pending) { pending = reader.read(); silentSince = performance.now(); }
          let r: ReadableStreamReadResult<Uint8Array>;
          if (timed) {
            // Wait for the sooner of the stall-checkpoint interval and
            // the remaining silence budget, so a dead relay is cut at
            // the budget instead of at the next 60s checkpoint.
            const remainingBudget = budgetOn ? Math.max(0, silenceBudgetMs! - (performance.now() - silentSince)) : Infinity;
            const waitMs = Math.min(ms, remainingBudget);
            const stalled = await new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => resolve(true), waitMs);
              pending!.then(
                () => { clearTimeout(timer); resolve(false); },
                () => { clearTimeout(timer); resolve(false); },
              );
            });
            if (stalled) {
              if (budgetOn && performance.now() - silentSince >= silenceBudgetMs!) {
                const err = new Error(`TIMEOUT_UPSTREAM_SILENCE: ${silenceBudgetMs}ms`);
                abort(err);
                throw err;
              }
              stalls++;
              if (monitor) monitor.stalls = stalls;
              if (onStall) {
                // A slow checkpoint hook must not extend the silence
                // budget: the hook is best-effort checkpointing, and a
                // KV save stalled behind lock contention (or any slow
                // hook) would otherwise park the read past the budget
                // with the abort never firing. Bound the wait by the
                // remaining budget, then re-check and abort.
                const hookP = (async () => {
                  try { await onStall({ stallMs: ms, bytes: monitor?.bytes ?? 0, stalls }); }
                  catch { /* a stall hook must never break the stream */ }
                })();
                if (budgetOn) {
                  const remaining = silenceBudgetMs! - (performance.now() - silentSince);
                  let hookTimer: ReturnType<typeof setTimeout> | undefined;
                  await Promise.race([
                    hookP,
                    new Promise<void>((resolve) => { hookTimer = setTimeout(resolve, Math.max(0, remaining)); }),
                  ]);
                  clearTimeout(hookTimer);
                  if (performance.now() - silentSince >= silenceBudgetMs!) {
                    const err = new Error(`TIMEOUT_UPSTREAM_SILENCE: ${silenceBudgetMs}ms`);
                    abort(err);
                    throw err;
                  }
                } else {
                  await hookP;
                }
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
