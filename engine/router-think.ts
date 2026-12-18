/** Adaptive router thinking — a deterministic pre-dispatch deliberation pass.
 *
 * Before ranking, the router weighs how hard this request actually is and
 * spends thinking where it pays for accuracy, and nothing where it only
 * costs latency. The rules encode three findings from the adaptive
 * reasoning literature:
 *
 *  - Scale reasoning effort to task difficulty: hard multi-step work gains
 *    accuracy from more deliberation, easy work does not (s1-style
 *    budgeted thinking). The router only ever *escalates* — to "high",
 *    only when the caller left `reasoning_effort` unset and the provider
 *    default would otherwise apply — so it never cuts thinking on a turn
 *    that needs it, and never overrides an explicit caller choice.
 *  - Workspace/artifact turns keep the provider default outright: the
 *    tool-plane contract owns those turns (tests/tool_plane_test.ts pins
 *    "must not force reasoning effort"), and the builder profile stays
 *    deterministic.
 *  - Lane nudging: an auto-mode request that classifies as "fast" on
 *    surface features but scores heavy on structure (tool plane, gate,
 *    verifier, acceptance checks, long context) is routed to "smart",
 *    because a fast lane cannot carry a multi-constraint build.
 *
 * Every decision is emitted as a `router_think` trace event with its
 * signals and rationale, so the dashboard shows WHY a turn got its
 * effort and lane instead of an unexplained payload difference.
 */
import type { TaskContext } from "../learning/context.ts";
import type { RoutingMode } from "../types.ts";

export type ThinkTier = "trivial" | "light" | "moderate" | "heavy";

export interface ThinkInput {
  taskCtx: TaskContext;
  /** Lane after classifyPromptIntent, before the nudge. */
  mode: RoutingMode;
  /** True only for `free:auto`/`auto` lane requests: an explicit lane the
   *  caller chose (e.g. `free:fast`) is never nudged. */
  autoLane: boolean;
  planeActive: boolean;
  builder: boolean;
  stallArtifact: boolean;
  hasVerifier: boolean;
  testChecks: number;
  /** Build gate will run this turn (same condition as gateMax > 0). */
  gateOn: boolean;
  agentRounds: number;
  historyTokens: number;
  historyMessages: number;
  /** Caller-provided reasoning_effort, when set. */
  callerEffort?: string;
}

export interface ThinkPlan {
  /** 0..1 difficulty estimate. */
  complexity: number;
  tier: ThinkTier;
  /** "high" only when thinking should be escalated above provider default. */
  escalateEffort: "high" | null;
  /** True when the auto lane should move fast → smart. */
  modeNudge: boolean;
  rationale: string;
}

/** Baseline difficulty by task class (learning/context.ts). */
const CLASS_BASE: Record<string, number> = {
  code: 0.4,
  reasoning: 0.42,
  tool: 0.34,
  math: 0.32,
  longform: 0.26,
  json: 0.25,
  qa: 0.18,
  summarize: 0.16,
  multilingual: 0.14,
  vision: 0.12,
  creative: 0.1,
  chat: 0.06,
};

export const THINK_COMPUTE_THRESHOLD = 0.55;
export const THINK_NUDGE_THRESHOLD = 0.5;

/** Complexity estimate in [0, 1]: class prior + structural signals. */
export function thinkComplexity(input: ThinkInput): number {
  const f = input.taskCtx.features;
  let c = CLASS_BASE[input.taskCtx.taskClass] ?? 0.1;
  if (f.codeFence) c += 0.08;
  if (f.codeTokens >= 5) c += 0.06;
  if (f.reasoningTokens >= 2) c += 0.08;
  if (f.chars > 4000) c += 0.05;
  if (input.planeActive) c += 0.12;
  if (input.gateOn) c += 0.08;
  if (input.hasVerifier) c += 0.06;
  if (input.testChecks > 0) c += 0.06;
  if (input.agentRounds >= 8) c += 0.05;
  // Long transcripts mean multi-step state to reconcile — harder turns.
  c += Math.min(0.12, (input.historyTokens / 40000) * 0.12);
  return Math.round(Math.max(0, Math.min(1, c)) * 1000) / 1000;
}

export function thinkTier(complexity: number): ThinkTier {
  return complexity >= 0.65 ? "heavy" : complexity >= 0.45 ? "moderate" : complexity >= 0.25 ? "light" : "trivial";
}

/** The deliberation: what to think about, and how much. */
export function thinkRoute(input: ThinkInput): ThinkPlan {
  const complexity = thinkComplexity(input);
  const tier = thinkTier(complexity);
  const escalateEffort =
    !input.callerEffort && !input.builder && !input.stallArtifact && complexity >= THINK_COMPUTE_THRESHOLD
      ? "high"
      : null;
  const modeNudge = input.autoLane && input.mode === "fast" && complexity >= THINK_NUDGE_THRESHOLD;
  const rationale =
    `${tier} difficulty (${complexity.toFixed(3)}) from ${input.taskCtx.taskClass}` +
    `${input.planeActive ? " + tool plane" : ""}${input.gateOn ? " + build gate" : ""}` +
    `${input.hasVerifier ? " + verifier" : ""}${input.testChecks > 0 ? ` + ${input.testChecks} checks` : ""}` +
    `; thinking=${escalateEffort ? `escalate to ${escalateEffort}` : input.callerEffort ? `caller ${input.callerEffort}` : "provider default"}` +
    `; lane=${modeNudge ? "fast→smart" : input.mode}`;
  return { complexity, tier, escalateEffort, modeNudge, rationale };
}
