/** Host plan execution & ref substitution — see host/execute/*.ts. */

// Public barrel for host/execute.ts — split along functional seams. Import surface is unchanged.
export { substituteRefs } from "./execute/refs.ts";
export type { ExecuteOptions, ExecuteOutcome } from "./execute/refs.ts";
export { executePlan } from "./execute/plan.ts";
