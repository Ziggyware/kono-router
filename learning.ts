/** ASCK-L learning kernel public API — split into learning/*.ts by stage. */

// Public barrel for learning.ts — split along functional seams. Import surface is unchanged.
export { mulberry32, rngBeta } from "./learning/rng.ts";
export type { Rng } from "./learning/rng.ts";
export { LESSON_CORRECTIONS, TASK_CLASSES, VERIFIER_KINDS, classifyTask, correctionFor, detectLanguage, failureSignature, nearestCentroid } from "./learning/context.ts";
export type { TaskClass, TaskContext, TaskFeatures } from "./learning/context.ts";
export { gradeReward } from "./learning/reward.ts";
export type { GradedReward, RewardSignal } from "./learning/reward.ts";
export { betaMean, betaVariance, discountCell, effectivePosterior, emptyCell, estimateShrinkageKappa, observeCell, posteriorLowerBound } from "./learning/posterior.ts";
export type { BetaCell } from "./learning/posterior.ts";
export { DEFAULT_STRATEGY_ARMS, PROMPT_VARIANTS, armsForClass, chooseThompson, thompsonPropensity } from "./learning/thompson.ts";
export type { BanditCandidate, BanditChoice, ComputeMode, PromptVariant, StrategyArm } from "./learning/thompson.ts";
export { decideCompute } from "./learning/compute.ts";
export type { ComputeDecision } from "./learning/compute.ts";
export { drEstimate, evaluateArmPolicies, ipsEstimate, lessonMean, rankLessons, shouldPruneLesson } from "./learning/lessons.ts";
export type { DecisionLog, Lesson } from "./learning/lessons.ts";
export { calibrationBuckets, fitRegretExponent, pruneCells, regretCurve, rewardPerExtraToken } from "./learning/reporting.ts";
export type { DecisionRecord } from "./learning/reporting.ts";
