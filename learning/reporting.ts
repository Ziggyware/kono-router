import type { TaskClass } from "./context.ts";
import type { BetaCell } from "./posterior.ts";
import type { ComputeMode } from "./thompson.ts";
import type { DecisionLog } from "./lessons.ts";

// ---------------------------------------------------------------------------
// 9. REPORTING — regret curve, calibration, reward per extra token, caps
// ---------------------------------------------------------------------------

export interface DecisionRecord extends DecisionLog {
  traceId: string;
  tupleId: string;
  ts: number;
  computeMode: ComputeMode;
  lessonIds: string[];
}

/** Cumulative regret against an oracle that always earns `oracleMean`
 *  (in the endpoint: the current best posterior mean for the class). */
export function regretCurve(records: DecisionRecord[], oracleMean: (taskClass: TaskClass) => number): Array<{ t: number; regret: number }> {
  const sorted = [...records].sort((a, b) => a.ts - b.ts);
  let acc = 0;
  return sorted.map((r, i) => {
    acc += Math.max(0, oracleMean(r.taskClass) - r.reward);
    return { t: i + 1, regret: Number(acc.toFixed(3)) };
  });
}

/** Fit the exponent b in regret ~ t^b by log-log least squares.
 *  b < 1 is sublinear — the signature of a learning (not guessing) policy. */
export function fitRegretExponent(points: Array<{ t: number; regret: number }>): number {
  const usable = points.filter((p) => p.t > 1 && p.regret > 0);
  if (usable.length < 2) return 0;
  const xs = usable.map((p) => Math.log(p.t));
  const ys = usable.map((p) => Math.log(p.regret));
  const mx = xs.reduce((a, x) => a + x, 0) / xs.length;
  const my = ys.reduce((a, x) => a + x, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) * (xs[i] - mx);
  }
  return den > 0 ? Number((num / den).toFixed(3)) : 0;
}

/** Predicted (posterior mean at decision time) vs realized reward, bucketed. */
export function calibrationBuckets(records: DecisionRecord[], buckets = 5): Array<{
  bucket: number;
  predicted: number;
  realized: number;
  n: number;
}> {
  const out: Array<{ bucket: number; predicted: number; realized: number; n: number }> = [];
  for (let b = 0; b < buckets; b++) {
    const lo = b / buckets;
    const hi = (b + 1) / buckets;
    const rows = records.filter((r) => (r.expectedReward ?? 0) >= lo && (r.expectedReward ?? 0) < hi || (b === buckets - 1 && (r.expectedReward ?? 0) === 1));
    out.push({
      bucket: b,
      predicted: rows.length ? Number((rows.reduce((a, r) => a + (r.expectedReward ?? 0), 0) / rows.length).toFixed(3)) : 0,
      realized: rows.length ? Number((rows.reduce((a, r) => a + r.reward, 0) / rows.length).toFixed(3)) : 0,
      n: rows.length,
    });
  }
  return out;
}

/** Realized reward gained per extra token spent on escalation, over the
 *  escalated decisions only. Null when nothing has escalated yet. */
export function rewardPerExtraToken(records: DecisionRecord[]): number | null {
  const esc = records.filter((r) => (r.extraTokens ?? 0) > 0);
  if (esc.length === 0) return null;
  const gain = esc.reduce((a, r) => a + (r.reward - (r.expectedReward ?? r.reward)), 0);
  const tokens = esc.reduce((a, r) => a + (r.extraTokens ?? 0), 0);
  return tokens > 0 ? Number((gain / tokens).toFixed(6)) : null;
}

/** Bounded growth: keep the most valuable cells (evidence + recency). */
export function pruneCells<T extends BetaCell>(cells: T[], cap: number, now: number): T[] {
  if (cells.length <= cap) return cells;
  const score = (c: BetaCell) => c.pulls * 2 - (now - c.lastAt) / 86_400_000;
  return [...cells].sort((a, b) => score(b) - score(a)).slice(0, cap);
}
