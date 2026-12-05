import { clamp } from "../math.ts";
import { rngBeta } from "./rng.ts";
import type { Rng } from "./rng.ts";
import type { TaskClass } from "./context.ts";

// ---------------------------------------------------------------------------
// 4. THOMPSON CHOICE with an exploration floor + resampled propensity
// ---------------------------------------------------------------------------

export interface BanditCandidate {
  id: string;
  alpha: number;
  beta: number;
  pulls: number;
}

export interface BanditChoice {
  id: string;
  /** Estimated probability this policy selects this candidate. */
  propensity: number;
  viaFloor: boolean;
}

/** Thompson sampling over Beta posteriors. With probability `epsilon` the
 *  least-pulled candidate is chosen (exploration floor — no arm starves).
 *  The propensity is estimated by resampling the posteriors `resamples`
 *  times and counting wins, mixed with the floor probability. */
export function chooseThompson(
  candidates: BanditCandidate[],
  rng: Rng,
  opts: { epsilon?: number; resamples?: number } = {},
): BanditChoice | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return { id: candidates[0].id, propensity: 1, viaFloor: false };
  const epsilon = clamp(opts.epsilon ?? 0.05, 0, 0.5);
  const resamples = Math.max(32, Math.round(opts.resamples ?? 200));

  const minPulls = Math.min(...candidates.map((c) => c.pulls));
  const floorSet = candidates.filter((c) => c.pulls === minPulls);
  const viaFloor = rng() < epsilon;
  let chosen: BanditCandidate;
  if (viaFloor) {
    chosen = floorSet[Math.floor(rng() * floorSet.length) % floorSet.length];
  } else {
    let best = -1;
    chosen = candidates[0];
    for (const c of candidates) {
      const draw = rngBeta(rng, c.alpha, c.beta);
      if (draw > best) {
        best = draw;
        chosen = c;
      }
    }
  }
  // Propensity by resampling: how often does plain Thompson pick `chosen`?
  let wins = 0;
  for (let s = 0; s < resamples; s++) {
    let best = -1;
    let winner = "";
    for (const c of candidates) {
      const draw = rngBeta(rng, c.alpha, c.beta);
      if (draw > best) {
        best = draw;
        winner = c.id;
      }
    }
    if (winner === chosen.id) wins++;
  }
  const mc = wins / resamples;
  const floorP = floorSet.some((c) => c.id === chosen.id) ? epsilon / floorSet.length : 0;
  const propensity = clamp((1 - epsilon) * mc + floorP, 1e-4, 1);
  return { id: chosen.id, propensity: Number(propensity.toFixed(4)), viaFloor };
}

/** Propensity of one fixed candidate under Thompson resampling (used to log
 *  the tuple choice the contextual posterior made, after dispatch settles). */
export function thompsonPropensity(
  candidates: BanditCandidate[],
  chosenId: string,
  rng: Rng,
  resamples = 200,
): number {
  if (candidates.length <= 1) return 1;
  let wins = 0;
  for (let s = 0; s < resamples; s++) {
    let best = -1;
    let winner = "";
    for (const c of candidates) {
      const draw = rngBeta(rng, c.alpha, c.beta);
      if (draw > best) {
        best = draw;
        winner = c.id;
      }
    }
    if (winner === chosenId) wins++;
  }
  return Number(clamp(wins / resamples, 1e-4, 1).toFixed(4));
}

// ---------------------------------------------------------------------------
// 5. STRATEGY ARMS — data, not code. Defaults below; KV can add more.
// ---------------------------------------------------------------------------

export type PromptVariant = "plain" | "verify" | "concise";
export type ComputeMode = "single" | "verify_retry" | "best_of_n";

export interface StrategyArm {
  id: string;
  label: string;
  promptVariant: PromptVariant;
  temperatureDelta: number;
  compute: ComputeMode;
  enabled: boolean;
  /** Optional class restriction — an arm can be scoped to some task classes. */
  classes?: TaskClass[];
}

export const DEFAULT_STRATEGY_ARMS: StrategyArm[] = [
  { id: "baseline", label: "Baseline single-shot", promptVariant: "plain", temperatureDelta: 0, compute: "single", enabled: true },
  { id: "verify", label: "Verify-and-retry", promptVariant: "verify", temperatureDelta: -0.1, compute: "verify_retry", enabled: true },
  { id: "concise", label: "Concise single-shot", promptVariant: "concise", temperatureDelta: 0, compute: "single", enabled: true },
  { id: "explore_temp", label: "Higher temperature", promptVariant: "plain", temperatureDelta: 0.25, compute: "single", enabled: true },
  { id: "best_of", label: "Best-of-2 with verifier", promptVariant: "verify", temperatureDelta: 0, compute: "best_of_n", enabled: true },
];

/** Arms whose compute mode needs a verifier are only offered where one exists. */
export function armsForClass(arms: StrategyArm[], taskClass: TaskClass, hasVerifier: boolean): StrategyArm[] {
  return arms.filter((a) =>
    a.enabled &&
    (hasVerifier || a.compute === "single") &&
    (!a.classes || a.classes.includes(taskClass))
  );
}

export const PROMPT_VARIANTS: Record<PromptVariant, string | null> = {
  plain: null,
  verify: "Before answering, work through the problem carefully and check the result. If a tool can verify a fact or a computation, use it. Give the final answer only after the check passes.",
  concise: "Answer directly and concisely. Skip preamble and repetition; keep only what the request needs.",
};
