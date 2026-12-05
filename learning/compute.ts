import type { TaskClass } from "./context.ts";
import { betaVariance } from "./posterior.ts";
import type { ComputeMode } from "./thompson.ts";

// ---------------------------------------------------------------------------
// 6. COMPUTE ALLOCATION BY VALUE OF INFORMATION
// ---------------------------------------------------------------------------

export interface ComputeDecision {
  mode: ComputeMode;
  n: number;
  variance: number;
  reason: string;
}

/** Escalate only when BOTH hold: posterior variance is high (the router is
 *  genuinely unsure) AND an independent verifier exists for the class.
 *  Otherwise single-shot. Variance threshold ~ Beta variance at effective
 *  n≈30 for a 0.5 mean — below that, extra samples buy little. */
export function decideCompute(input: {
  taskClass: TaskClass;
  alpha: number;
  beta: number;
  hasVerifier: boolean;
  armCompute: ComputeMode;
  stream?: boolean;
}): ComputeDecision {
  const variance = betaVariance(input.alpha, input.beta);
  const highVariance = variance > 0.015;
  if (input.stream) return { mode: "single", n: 1, variance, reason: "streaming answers cannot be re-graded before tokens ship" };
  if (!input.hasVerifier) return { mode: "single", n: 1, variance, reason: "no independent verifier for this class" };
  if (input.armCompute === "best_of_n" && highVariance) {
    return { mode: "best_of_n", n: 2, variance, reason: "arm requests best-of-n and posterior variance is high" };
  }
  if (input.armCompute === "verify_retry" || highVariance) {
    return { mode: "verify_retry", n: 1, variance, reason: highVariance ? "posterior variance is high and a verifier exists" : "arm requests verify-and-retry" };
  }
  return { mode: "single", n: 1, variance, reason: "posterior is confident; extra compute buys little" };
}
