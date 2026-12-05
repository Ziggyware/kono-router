/** ASCK-L learning kernel public API — split into learning/*.ts by stage. */

// ---------------------------------------------------------------------------
// Seeded RNG (tests must be reproducible; the live path passes Math.random)
// ---------------------------------------------------------------------------

export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rngNormal(rng: Rng): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function rngGamma(rng: Rng, shape: number): number {
  const alpha = Math.max(0.5, shape);
  if (alpha < 1) return rngGamma(rng, 1 + alpha) * Math.pow(Math.max(1e-12, rng()), 1 / alpha);
  const d = alpha - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x = 0;
    let v = 0;
    do {
      x = rngNormal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(Math.max(1e-300, u)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/** Beta draw driven by an injectable RNG (math.ts's sampler uses Math.random). */
export function rngBeta(rng: Rng, alpha: number, beta: number): number {
  const x = rngGamma(rng, Math.max(0.5, alpha));
  const y = rngGamma(rng, Math.max(0.5, beta));
  return x / (x + y);
}
