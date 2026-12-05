import { clamp } from "../math.ts";

// ---------------------------------------------------------------------------
// 2. GRADED REWARD with provenance — the generator never grades itself
// ---------------------------------------------------------------------------

export interface RewardSignal {
  kind: string;
  /** 0..1 */
  value: number;
  weight?: number;
  /** Who produced this grade: "router", "verifier:<kind>", "user", a tuple id… */
  source: string;
}

export interface GradedReward {
  reward: number;
  accepted: RewardSignal[];
  rejected: Array<{ signal: RewardSignal; reason: string }>;
}

export function gradeReward(
  signals: RewardSignal[],
  ctx: { tupleId?: string; armId?: string },
): GradedReward | null {
  const accepted: RewardSignal[] = [];
  const rejected: GradedReward["rejected"] = [];
  let wsum = 0;
  let total = 0;
  for (const s of signals) {
    if (!Number.isFinite(s.value)) {
      rejected.push({ signal: s, reason: "non-finite value" });
      continue;
    }
    if (s.kind === "self_eval" || (ctx.tupleId && s.source === ctx.tupleId) || (ctx.armId && s.source === ctx.armId)) {
      rejected.push({ signal: s, reason: "generator grading itself" });
      continue;
    }
    // Verifier grades must come from a verifier, not from the arm under test.
    if (s.kind.startsWith("verifier") && !s.source.startsWith("verifier:")) {
      rejected.push({ signal: s, reason: "verifier signal without verifier provenance" });
      continue;
    }
    const w = clamp(s.weight ?? 1, 0, 3);
    accepted.push(s);
    wsum += w;
    total += w * clamp(s.value, 0, 1);
  }
  if (accepted.length === 0 || wsum <= 0) return null;
  return { reward: Number(clamp(total / wsum, 0, 1).toFixed(4)), accepted, rejected };
}
