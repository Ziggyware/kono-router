/** Chat hedged dispatch, tool-call guard/grading and degraded responses — see routes/dispatch/*.ts. */

// Public barrel for routes/chat-dispatch.ts — split along functional seams. Import surface is unchanged.
export { ESCALATION_POLICY, HEDGE, SWEEP_POLICY, WIDE_POLICY, combineSignals, hedgedDispatch } from "./dispatch/hedge.ts";
export type { Dispatched, HedgePolicy } from "./dispatch/hedge.ts";
export { declaredToolSchema, executeOwnedToolCalls } from "./dispatch/guard.ts";
export type { ToolRoundOutcome } from "./dispatch/guard.ts";
export { gradeToolCalls, learnToolVerdict, toolVerdictLessons } from "./dispatch/verdict.ts";
export type { ToolCallVerdict } from "./dispatch/verdict.ts";
export { degradationMessage, degradedCompletion, degradedMeta, degradedSse } from "./dispatch/degraded.ts";
export type { DegradedOpts } from "./dispatch/degraded.ts";
