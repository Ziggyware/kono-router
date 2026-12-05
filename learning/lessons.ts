import { rngBeta } from "./rng.ts";
import type { Rng } from "./rng.ts";
import type { TaskClass } from "./context.ts";
import { betaMean, posteriorLowerBound } from "./posterior.ts";
import type { BetaCell } from "./posterior.ts";

// ---------------------------------------------------------------------------
// 7. LESSONS — each lesson is itself an arm, with efficacy tracking
// ---------------------------------------------------------------------------

export interface Lesson extends BetaCell {
  id: string;
  taskClass: TaskClass;
  failureSignature: string;
  correction: string;
  createdAt: number;
  pruned: boolean;
}

export function lessonMean(lesson: Lesson): number {
  return betaMean(lesson.alpha, lesson.beta);
}

/** A lesson is pruned when it has had a fair trial (>= 10 injections) and
 *  the decisions it touched still score below the midpoint — zero measured
 *  effect. Effective lessons (mean >= 0.5) are never pruned by this rule. */
export function shouldPruneLesson(lesson: Lesson): boolean {
  if (lesson.pruned) return false;
  if (lesson.pulls < 10) return false;
  return lessonMean(lesson) < 0.5 && posteriorLowerBound(lesson.alpha, lesson.beta) < 0.45;
}

/** Top-k lessons for a class, Thompson-scored by tracked efficacy. */
export function rankLessons(
  lessons: Lesson[],
  taskClass: TaskClass,
  k: number,
  rng: Rng,
  deterministic = false,
): Lesson[] {
  return lessons
    .filter((l) => !l.pruned && l.taskClass === taskClass)
    .map((l) => ({
      l,
      score: deterministic ? posteriorLowerBound(l.alpha, l.beta) : rngBeta(rng, l.alpha, l.beta),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, k))
    .map((x) => x.l);
}

// ---------------------------------------------------------------------------
// 8. OFF-POLICY EVALUATION — IPS and doubly-robust estimators
// ---------------------------------------------------------------------------

export interface DecisionLog {
  taskClass: TaskClass;
  action: string;
  /** Probability the logging policy chose this action (must be > 0). */
  propensity: number;
  reward: number;
  tokens?: number;
  extraTokens?: number;
  expectedReward?: number;
}

/** Inverse propensity scoring: unbiased for the target policy's value when
 *  propensities are correct and coverage holds. */
export function ipsEstimate(
  logs: DecisionLog[],
  targetProb: (log: DecisionLog) => number,
): { estimate: number; n: number; effectiveSampleSize: number } {
  let sum = 0;
  let wsum = 0;
  let w2 = 0;
  let n = 0;
  for (const log of logs) {
    if (!(log.propensity > 0)) continue;
    const w = targetProb(log) / log.propensity;
    sum += w * log.reward;
    wsum += w;
    w2 += w * w;
    n++;
  }
  return {
    estimate: n ? Number((sum / n).toFixed(4)) : 0,
    n,
    effectiveSampleSize: wsum > 0 ? Number((wsum * wsum / Math.max(1e-9, w2)).toFixed(1)) : 0,
  };
}

/** Doubly robust: consistent if EITHER the propensities or the value model
 *  is right. `qLogged` = model value of the logged action, `qTarget` =
 *  model expectation under the target policy. */
export function drEstimate(
  logs: DecisionLog[],
  targetProb: (log: DecisionLog) => number,
  qLogged: (log: DecisionLog) => number,
  qTarget: (log: DecisionLog) => number,
): { estimate: number; n: number } {
  let sum = 0;
  let n = 0;
  for (const log of logs) {
    if (!(log.propensity > 0)) continue;
    const w = targetProb(log) / log.propensity;
    sum += qTarget(log) + w * (log.reward - qLogged(log));
    n++;
  }
  return { estimate: n ? Number((sum / n).toFixed(4)) : 0, n };
}

/** Evaluate "always pick arm X" from logs, per arm, with both estimators.
 *  The value model is the per-(class, action) mean reward — the standard
 *  direct-method baseline for the DR correction term. */
export function evaluateArmPolicies(logs: DecisionLog[]): Array<{
  arm: string;
  ips: number;
  dr: number;
  n: number;
  loggedMean: number;
}> {
  const arms = [...new Set(logs.map((l) => l.action))];
  const cellMean = new Map<string, { sum: number; n: number }>();
  for (const l of logs) {
    const key = `${l.taskClass}|${l.action}`;
    const cur = cellMean.get(key) ?? { sum: 0, n: 0 };
    cur.sum += l.reward;
    cur.n++;
    cellMean.set(key, cur);
  }
  const q = (taskClass: TaskClass, action: string) => {
    const cur = cellMean.get(`${taskClass}|${action}`);
    return cur ? cur.sum / cur.n : 0.5;
  };
  return arms.map((arm) => {
    const target = (log: DecisionLog) => (log.action === arm ? 1 : 0);
    const ips = ipsEstimate(logs, target);
    const dr = drEstimate(logs, target, (log) => q(log.taskClass, log.action), (log) => q(log.taskClass, arm));
    const mine = logs.filter((l) => l.action === arm);
    return {
      arm,
      ips: ips.estimate,
      dr: dr.estimate,
      n: ips.n,
      loggedMean: mine.length ? Number((mine.reduce((a, l) => a + l.reward, 0) / mine.length).toFixed(4)) : 0,
    };
  }).sort((a, b) => b.dr - a.dr);
}
