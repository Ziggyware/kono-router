// Stall watchdog for backfill jobs (Dec 13 hang, third failure mode).
//
// Live evidence: after the baseline-memory fix the resumed job moved
// (scanned 1->2, chunks 11->15, progress memory_mb 530) and then every
// progress field froze identical for 22 minutes while lite health
// stayed alive (memory_mb 243). Per-op deadline races (9d5137d) bound
// each await the loop makes, but three things could still freeze the
// RECORD: an abandoned op whose underlying work never settles (ONNX
// inference and libSQL execute had no timeout/abort of their own), a
// poisoned ingester flush singleton returned to every later emit, and
// a dead process whose job had no boot-sweep index entry. The watchdog
// is the backstop for the first two: if no progress FIELD changes for
// the stall budget, the current unit is abandoned, the skip is
// recorded, and the job moves on. Abandoned work is epoch-fenced: it
// runs inside an AsyncLocalStorage epoch, a watchdog skip bumps the
// runner epoch, and emit() from a stale epoch writes nothing — a
// zombie unit can never index late or double-count after being skipped.
import { AsyncLocalStorage } from "node:async_hooks";
import type { BackfillSourceStats } from "./rag-backfill-types.ts";

const epochStore = new AsyncLocalStorage<number>();

/** Epoch of the watchdog-guarded unit currently executing, if any. */
export function currentWatchdogEpoch(): number | undefined {
  return epochStore.getStore();
}

export function runInWatchdogEpoch<T>(
  epoch: number,
  fn: () => Promise<T>,
): Promise<T> {
  return epochStore.run(epoch, fn);
}

/** Progress-field signature: everything an operator watches move.
 *  updated_at / memory are deliberately excluded — heartbeat saves
 *  refreshing those must not mask a stalled unit. */
export function progressSignature(
  stats: BackfillSourceStats,
  chunksAdded: number,
): string {
  return [
    stats.listed ?? 0,
    stats.scanned,
    stats.indexed,
    stats.chunks,
    stats.dupes,
    stats.errors.length,
    chunksAdded,
  ].join("/");
}

export type StallResult<T> =
  | { skipped: false; value: T }
  | { skipped: true; reason: string };

/**
 * Run `fn`, abandoning it if `signature()` does not change for
 * `stallMs`. Abandonment does not cancel fn (a hung WASM/libSQL call
 * cannot always be cancelled); the caller epoch-fences its writes and
 * records the skip. Errors from fn propagate unchanged. A signature
 * that keeps changing resets the stall clock, so a long unit making
 * real progress is never skipped.
 */
export async function raceStall<T>(args: {
  label: string;
  stallMs: number;
  signature: () => string;
  fn: () => Promise<T>;
}): Promise<StallResult<T>> {
  const stallMs = Math.max(10, Math.floor(args.stallMs) || 10);
  let lastSignature = args.signature();
  let lastChangeAt = Date.now();
  let settled = false;
  const work = Promise.resolve()
    .then(args.fn)
    .then(
      (value) => {
        settled = true;
        return { skipped: false as const, value };
      },
      (error) => {
        settled = true;
        throw error;
      },
    );
  // If the watchdog wins, the abandoned work may reject later; that
  // rejection is already accounted as a skip, never unhandled.
  work.catch(() => {});
  const pollMs = Math.max(10, Math.min(250, Math.floor(stallMs / 4)));
  let timer: ReturnType<typeof setInterval> | undefined;
  const stall = new Promise<StallResult<T>>((resolve) => {
    timer = setInterval(() => {
      if (settled) return;
      const sig = args.signature();
      const now = Date.now();
      if (sig !== lastSignature) {
        lastSignature = sig;
        lastChangeAt = now;
        return;
      }
      if (now - lastChangeAt >= stallMs) {
        resolve({
          skipped: true,
          reason:
            `watchdog: no progress change for ${stallMs}ms during ${args.label}`,
        });
      }
    }, pollMs);
  });
  try {
    return await Promise.race([work, stall]);
  } finally {
    if (timer !== undefined) clearInterval(timer);
  }
}
