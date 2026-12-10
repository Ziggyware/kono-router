/** Positive, bounded millisecond settings. Invalid values retain the default. */
export function timeoutSetting(name: string, fallback: number, max = 1_800_000): number {
  const raw = Deno.env.get(name);
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(1, Math.round(n))) : fallback;
}

/** Bound a pending operation, including implementations that ignore AbortSignal. */
export async function withReadDeadline<T>(pending: Promise<T>, ms: number, abort: (reason: Error) => void, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`TIMEOUT_UPSTREAM_${phase}: ${ms}ms`);
        abort(error);
        reject(error);
      }, ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
