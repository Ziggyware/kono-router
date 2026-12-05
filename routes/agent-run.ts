/** Multi-agent plan/worker/synthesize runner — see routes/agent-run/*.ts. */

// Public barrel for routes/agent-run.ts — split along functional seams. Import surface is unchanged.
export { DegradedError } from "./agent-run/internal.ts";
export { registerAgentRun } from "./agent-run/route.ts";
