// router/race.ts
export type MemoryLevel = 0 | 1 | 2 | 3;

export interface RaceContext {
  readonly traceId: string;
  readonly modes: readonly string[];
  readonly rounds: number;
  readonly ragEnabled: boolean;
  readonly memoryLevel: MemoryLevel;
}

const NON_RETRYABLE_ERRORS = new Set([
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "RangeError",
]);

export function resolveMemoryLevel(raw: unknown): MemoryLevel {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 3) {
    return raw as MemoryLevel;
  }
  if (typeof raw === "string") {
    switch (raw.toLowerCase()) {
      case "none":
      case "0":
        return 0;
      case "low":
      case "1":
        return 1;
      case "medium":
      case "mid":
      case "2":
        return 2;
      case "high":
      case "3":
        return 3;
    }
  }
  return 1; // Safe bounded default
}

export async function executeTieredRace<T>(
  ctx: RaceContext,
  tiers: readonly { name: string; run: (ctx: RaceContext) => Promise<T> }[],
): Promise<T> {
  // Ensure memoryLevel is explicitly bound on context before entering tier evaluation
  const boundCtx: RaceContext = {
    ...ctx,
    memoryLevel: resolveMemoryLevel(ctx.memoryLevel),
  };

  let lastError: unknown;

  for (let i = 0; i < tiers.length; i++) {
    const tier = tiers[i];
    try {
      return await tier.run(boundCtx);
    } catch (err) {
      lastError = err;
      const errName = err instanceof Error ? err.name : "UnknownError";
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`[race] tier ${i + 1} (${tier.name}) exhausted: ${errMsg}`);

      // Abort immediately on programmer/binding errors; falling back wastes heap
      if (NON_RETRYABLE_ERRORS.has(errName)) {
        throw err;
      }
    }
  }

  throw lastError ?? new Error("All race tiers exhausted");
}
