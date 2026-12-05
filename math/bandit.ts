import { clamp } from "./stats.ts";

// ---------------------------------------------------------------------------
// 4/5/6. Bandit primitives
// ---------------------------------------------------------------------------

/** Marsaglia–Tsang gamma sampler (shape >= 0.5). */
export function sampleGamma(shape: number): number {
  const alpha = Math.max(0.5, shape);
  if (alpha < 1) return sampleGamma(1 + alpha) * Math.pow(Math.random(), 1 / alpha);
  const d = alpha - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x = 0;
    let v = 0;
    do {
      const u1 = Math.max(1e-12, Math.random());
      const u2 = Math.random();
      x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = Math.random();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

export function sampleBeta(alpha: number, beta: number): number {
  const x = sampleGamma(Math.max(0.5, alpha));
  const y = sampleGamma(Math.max(0.5, beta));
  return x / (x + y);
}

export interface BetaPosterior {
  alpha: number;
  beta: number;
}

/** Discounted (sliding-window) Beta posterior: exponential forgetting toward
 *  the uniform prior. `lastMs` should be the last observation timestamp. */
export function discountedPosterior(
  alpha: number,
  beta: number,
  lastMs: number,
  nowMs: number,
  halfLifeHours = 6,
): BetaPosterior {
  const ageH = clamp((nowMs - (lastMs > 0 ? lastMs : nowMs)) / 3_600_000, 0, 24 * 30);
  const lambda = Math.pow(0.5, ageH / Math.max(0.25, halfLifeHours));
  return {
    alpha: 1 + Math.max(0, alpha - 1) * lambda,
    beta: 1 + Math.max(0, beta - 1) * lambda,
  };
}

/** Wilson (1927) score lower bound — a conservative, statistically honest
 *  reliability estimate for deterministic/exploit rankings. */
export function wilsonLowerBound(successes: number, trials: number, z = 1.96): number {
  const n = Math.max(0, trials);
  if (n <= 0) return 0;
  const p = clamp(successes, 0, n) / n;
  const z2 = z * z;
  return clamp(
    (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) /
      (1 + z2 / n),
    0,
    1,
  );
}

/** Hoeffding-style UCB radius, scaled to the same units as the routing score. */
export function ucbBonus(pulls: number, totalPulls: number, c = 0.045): number {
  const n = Math.max(0, pulls);
  const N = Math.max(1, totalPulls);
  return c * Math.sqrt(Math.log(N + 1) / (n + 1));
}

/** Standard Gumbel(0,1) draw; adding τ·G to scores implements Plackett–Luce
 *  sampling (Gumbel-top-k) over the candidate set. */
export function gumbelNoise(): number {
  const u = clamp(Math.random(), 1e-12, 1 - 1e-12);
  return -Math.log(-Math.log(u));
}

// ---------------------------------------------------------------------------
// 7. Model-name similarity for model-agnostic routing
// ---------------------------------------------------------------------------

function normalizeModelId(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function trigramSet(s: string): Set<string> {
  const padded = `  ${s} `;
  const out = new Set<string>();
  for (let i = 0; i + 2 < padded.length; i++) out.add(padded.slice(i, i + 3));
  return out;
}

/** Dice coefficient over character trigrams blended with token Jaccard.
 *  Returns 1 for identical ids and ~0 for unrelated ones. */
export function modelSimilarity(a: string, b: string): number {
  const na = normalizeModelId(a);
  const nb = normalizeModelId(b);
  if (na === nb) return 1;
  if (!na || !nb) return 0;
  const ta = trigramSet(na);
  const tb = trigramSet(nb);
  let overlap = 0;
  for (const t of ta) if (tb.has(t)) overlap++;
  const dice = (2 * overlap) / Math.max(1, ta.size + tb.size);
  const wa = new Set(na.split(" ").filter(Boolean));
  const wb = new Set(nb.split(" ").filter(Boolean));
  let tokOverlap = 0;
  for (const t of wa) if (wb.has(t)) tokOverlap++;
  const jaccard = tokOverlap / Math.max(1, wa.size + wb.size - tokOverlap);
  return clamp(0.72 * dice + 0.28 * jaccard, 0, 1);
}

/** Decorrelated jitter ("AWS prescriptive jitter") for cooldown backoff. */
export function decorrelatedJitter(baseMs: number, previousMs: number, capMs: number): number {
  const lo = Math.max(baseMs, 1);
  const hi = Math.max(lo, Math.min(capMs, previousMs * 3));
  return Math.round(lo + Math.random() * (hi - lo));
}
