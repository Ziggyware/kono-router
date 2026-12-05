import { clamp, discountedPosterior, wilsonLowerBound } from "../math.ts";

// ---------------------------------------------------------------------------
// 3. CONTEXTUAL POSTERIOR — Beta per (arm, class), empirical-Bayes shrinkage
// ---------------------------------------------------------------------------

export interface BetaCell {
  alpha: number;
  beta: number;
  pulls: number;
  rewardSum: number;
  lastAt: number;
}

export function emptyCell(): BetaCell {
  return { alpha: 1, beta: 1, pulls: 0, rewardSum: 0, lastAt: 0 };
}

/** Exponential forgetting toward the uniform prior (6 h half-life), the same
 *  discounting the tuple and tool posteriors already use. */
export function discountCell(cell: BetaCell, now: number, halfLifeHours = 6): BetaCell {
  if (!cell.lastAt) return { ...cell };
  const post = discountedPosterior(cell.alpha, cell.beta, cell.lastAt, now, halfLifeHours);
  const ageH = clamp((now - cell.lastAt) / 3_600_000, 0, 24 * 30);
  const lambda = Math.pow(0.5, ageH / Math.max(0.25, halfLifeHours));
  return { ...cell, alpha: post.alpha, beta: post.beta, rewardSum: cell.rewardSum * lambda };
}

export function observeCell(cell: BetaCell, reward: number, now: number): BetaCell {
  const d = discountCell(cell, now);
  const r = clamp(reward, 0, 1);
  return {
    alpha: Math.min(500, d.alpha + r),
    beta: Math.min(500, d.beta + (1 - r)),
    pulls: Math.min(1_000_000, d.pulls + 1),
    rewardSum: d.rewardSum + r,
    lastAt: now,
  };
}

/** Method-of-moments empirical Bayes: how many pseudo-counts of the global
 *  posterior a sparse cell should borrow. kappa = mu(1-mu)/var_between - 1. */
export function estimateShrinkageKappa(
  samples: Array<{ successes: number; trials: number }>,
  fallback = 8,
): number {
  const usable = samples.filter((s) => s.trials >= 2);
  if (usable.length < 3) return fallback;
  const means = usable.map((s) => s.successes / s.trials);
  const mu = means.reduce((a, x) => a + x, 0) / means.length;
  if (mu <= 0.01 || mu >= 0.99) return 64;
  const within = usable.reduce((a, s) => {
    const p = s.successes / s.trials;
    return a + (p * (1 - p)) / s.trials;
  }, 0) / usable.length;
  const total = means.reduce((a, x) => a + (x - mu) * (x - mu), 0) / means.length;
  const between = Math.max(1e-4, total - within);
  return Number(clamp(mu * (1 - mu) / between - 1, 2, 64).toFixed(2));
}

/** The cell's posterior after borrowing strength from the global posterior:
 *  prior pseudo-counts kappa*mu sit under the cell's own discounted evidence. */
export function effectivePosterior(
  cell: BetaCell,
  global: { alpha: number; beta: number },
  kappa: number,
): { alpha: number; beta: number } {
  const gTotal = Math.max(2, global.alpha + global.beta);
  const mu = clamp(global.alpha / gTotal, 0.01, 0.99);
  return {
    alpha: Math.max(0.5, kappa * mu + Math.max(0, cell.alpha - 1)),
    beta: Math.max(0.5, kappa * (1 - mu) + Math.max(0, cell.beta - 1)),
  };
}

export function betaMean(alpha: number, beta: number): number {
  return alpha / Math.max(1e-9, alpha + beta);
}

export function betaVariance(alpha: number, beta: number): number {
  const t = alpha + beta;
  return (alpha * beta) / Math.max(1e-9, t * t * (t + 1));
}

/** Deterministic-mode floor: Wilson bound over the effective pseudo-counts. */
export function posteriorLowerBound(alpha: number, beta: number): number {
  return wilsonLowerBound(alpha, Math.max(1, alpha + beta));
}
