/** Numerical primitives — see math/*.ts. */

// Public barrel for math.ts — split along functional seams. Import surface is unchanged.
export { INV_SQRT_2, KALMAN_MAX_STALE_H, KALMAN_Q, KALMAN_R, SQRT_2PI, clamp, conditionalSurvival, erf, hedgePlan, kalmanObserve, logNormalQuantileMs, logNormalSf, normalCdf, normalQuantile, predictiveQuantileMs, predictiveSigma, stalenessHours } from "./math/stats.ts";
export type { HedgePlan, HedgePlanOptions, KalmanState } from "./math/stats.ts";
export { decorrelatedJitter, discountedPosterior, gumbelNoise, modelSimilarity, sampleBeta, sampleGamma, ucbBonus, wilsonLowerBound } from "./math/bandit.ts";
export type { BetaPosterior } from "./math/bandit.ts";
