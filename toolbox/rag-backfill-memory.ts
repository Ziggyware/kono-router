// Backfill memory bound (Dec 13): the live host is a 512 MB instance
// that already OOM-restarted once when the first backfill ran beside
// the local MiniLM embedder. The job must never be the thing that
// kills the host: in-flight work is capped by count AND bytes, and a
// heap guard samples process memory between units of work — under
// pressure it shrinks the emit slice, then pauses/yields so GC and
// the live chat path get room, recording the reading in job progress
// instead of freezing silently or dying.

export interface MemoryReading {
  rssBytes: number;
  heapUsedBytes: number;
}

export type MemorySampler = () => MemoryReading;

export type MemoryPressure = "ok" | "shrink" | "pause";

export interface MemoryGuardState {
  reading: MemoryReading;
  ceilingBytes: number;
  pressure: MemoryPressure;
  /** Emit slice size the guard currently allows (drafts per flush). */
  sliceSize: number;
  /** How many times the guard has paused the job so far. */
  pauses: number;
}

/** Default ceiling: 384 MB RSS on a 512 MB instance — leaves headroom
 *  for the embedder model (~90 MB resident), the HTTP server, and GC
 *  slack. Override with KONO_BACKFILL_MEMORY_CEILING_MB. */
export const DEFAULT_BACKFILL_MEMORY_CEILING_BYTES = 384 * 1024 * 1024;
export const BACKFILL_EMIT_SLICE = 32;
export const BACKFILL_EMIT_SLICE_MIN = 4;

export function backfillMemoryCeilingBytes(
  override?: number,
): number {
  if (override && override > 0) return Math.floor(override);
  const mb = Number(Deno.env.get("KONO_BACKFILL_MEMORY_CEILING_MB"));
  if (Number.isFinite(mb) && mb >= 64) return Math.floor(mb) * 1024 * 1024;
  return DEFAULT_BACKFILL_MEMORY_CEILING_BYTES;
}

export const sampleProcessMemory: MemorySampler = () => {
  try {
    const usage = Deno.memoryUsage();
    return { rssBytes: usage.rss, heapUsedBytes: usage.heapUsed };
  } catch {
    return { rssBytes: 0, heapUsedBytes: 0 };
  }
};

export interface MemoryGuard {
  state(): MemoryGuardState;
  /** Sample now; returns the pressure verdict. Slice size adapts:
   *  ok → full slice, shrink → quarter (min 4), pause → minimum. */
  check(): MemoryGuardState;
  /** Wait out pressure: while RSS is over the ceiling, yield in
   *  short sleeps (bounded total wait) so GC/live traffic recover.
   *  Never throws; after the bound the job proceeds at minimum slice
   *  — a slow job beats a dead host, and per-op timeouts still apply.
   *  `sleep` is a test seam. */
  relieve(
    sleep?: (ms: number) => Promise<void>,
    maxWaitMs?: number,
  ): Promise<MemoryGuardState>;
}

export function createMemoryGuard(options: {
  ceilingBytes?: number;
  sampler?: MemorySampler;
} = {}): MemoryGuard {
  const ceilingBytes = backfillMemoryCeilingBytes(options.ceilingBytes);
  const sampler = options.sampler ?? sampleProcessMemory;
  let pauses = 0;
  let last: MemoryGuardState = {
    reading: { rssBytes: 0, heapUsedBytes: 0 },
    ceilingBytes,
    pressure: "ok",
    sliceSize: BACKFILL_EMIT_SLICE,
    pauses: 0,
  };

  const check = (): MemoryGuardState => {
    const reading = sampler();
    const used = Math.max(reading.rssBytes, reading.heapUsedBytes);
    const pressure: MemoryPressure = used >= ceilingBytes
      ? "pause"
      : used >= ceilingBytes * 0.85
      ? "shrink"
      : "ok";
    last = {
      reading,
      ceilingBytes,
      pressure,
      sliceSize: pressure === "ok"
        ? BACKFILL_EMIT_SLICE
        : pressure === "shrink"
        ? Math.max(BACKFILL_EMIT_SLICE_MIN, BACKFILL_EMIT_SLICE / 4)
        : BACKFILL_EMIT_SLICE_MIN,
      pauses,
    };
    return last;
  };

  return {
    state: () => last,
    check,
    async relieve(sleep, maxWaitMs = 10_000) {
      const wait = sleep ??
        ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      let state = check();
      let waited = 0;
      while (state.pressure === "pause" && waited < maxWaitMs) {
        pauses++;
        const step = Math.min(250, maxWaitMs - waited);
        await wait(step);
        waited += step;
        state = check();
      }
      return state;
    },
  };
}

/** Estimated in-memory bytes of a draft set (text dominates; vec and
 *  metadata are small next to it). Used to cap in-flight drafts by
 *  bytes as well as count — one huge tool result must not sneak a
 *  32-draft slice past the bound. */
export function draftsBytes(drafts: Array<{ text: string }>): number {
  let bytes = 0;
  for (const d of drafts) bytes += d.text.length * 2 + 512;
  return bytes;
}
