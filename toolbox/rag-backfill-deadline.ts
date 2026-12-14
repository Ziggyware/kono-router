// Deadline plumbing for backfill jobs.
//
// The live failure was not a slow embedder: source reads (notably the
// checkpoint listing over Turso) could hang forever, and nothing in the
// job observed the 30-minute AbortSignal. Every potentially-blocking
// step now races the job signal plus a per-operation timeout. A race
// cannot cancel the underlying store/embed call, so callers also check
// the signal after each await before writing anything else.

export class BackfillDeadlineError extends Error {
  readonly label: string;
  readonly timeoutMs?: number;

  constructor(label: string, timeoutMs?: number) {
    super(
      timeoutMs === undefined
        ? `backfill deadline exceeded during ${label}`
        : `backfill read timed out after ${timeoutMs}ms during ${label}`,
    );
    this.name = "BackfillDeadlineError";
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

export function isBackfillDeadlineError(
  error: unknown,
): error is BackfillDeadlineError {
  return error instanceof BackfillDeadlineError ||
    (error instanceof Error && error.name === "BackfillDeadlineError");
}

/** A per-operation timeout (timeoutMs set) is recoverable: the caller
 *  records it and skips that unit of work. A bare deadline error means
 *  the JOB signal expired and must propagate. Confusing the two either
 *  killed the whole job on one slow run or froze it on an unbounded
 *  step (Dec 13 stall). */
export function isBackfillTimeoutError(
  error: unknown,
): error is BackfillDeadlineError {
  return isBackfillDeadlineError(error) && error.timeoutMs !== undefined;
}

export function throwIfAborted(signal: AbortSignal, label: string): void {
  if (signal.aborted) throw new BackfillDeadlineError(label);
}

/** Race an operation against the job signal and an optional per-read
 *  timeout. The operation factory is only invoked after the pre-check,
 *  so an already-expired job starts no new store/embed work.
 *
 *  The operation receives a combined AbortSignal (job signal OR this
 *  op's timeout) so cancellable work — fetch, libSQL — actually stops
 *  instead of being merely abandoned. `onTimeout` runs when the
 *  per-op budget fires (e.g. recreate a poisoned embedder session);
 *  it never runs for a job-signal abort. */
export async function withBackfillDeadline<T>(
  signal: AbortSignal,
  label: string,
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs?: number,
  opts?: { onTimeout?: () => void },
): Promise<T> {
  throwIfAborted(signal, label);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const opAbort = new AbortController();
  try {
    const racers: Array<Promise<T>> = [
      Promise.resolve().then(() => operation(opAbort.signal)),
    ];
    racers.push(new Promise<never>((_, reject) => {
      onAbort = () => {
        opAbort.abort();
        reject(new BackfillDeadlineError(label));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }));
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      racers.push(new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          opAbort.abort();
          try {
            opts?.onTimeout?.();
          } catch {
            // Cleanup hooks never mask the timeout result.
          }
          reject(new BackfillDeadlineError(label, Math.round(timeoutMs)));
        }, timeoutMs);
      }));
    }
    const value = await Promise.race(racers);
    throwIfAborted(signal, label);
    return value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Bounded async-iterator step. On deadline the iterator is asked to
 *  return (best effort, not awaited: a hung iterator must not hang the
 *  cleanup path too). */
export async function nextWithBackfillDeadline<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
  label: string,
  timeoutMs?: number,
): Promise<IteratorResult<T>> {
  try {
    return await withBackfillDeadline(
      signal,
      label,
      () => iterator.next(),
      timeoutMs,
    );
  } catch (error) {
    if (isBackfillDeadlineError(error)) {
      try {
        void iterator.return?.().catch(() => {});
      } catch {
        // Cleanup is best-effort; the deadline result stands.
      }
    }
    throw error;
  }
}
