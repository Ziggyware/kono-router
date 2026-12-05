/** Anti-pause / stall detection public API — see engine/stall/*.ts. */

// Public barrel for engine/stall.ts — split along functional seams. Import surface is unchanged.
export { lastCodeBlock, wantsArtifactRequest } from "./stall/signals.ts";
export type { StallKind, StallOptions, StallState, StallTurn, StallTurnOptions, StallVerdict } from "./stall/signals.ts";
export { detectStall } from "./stall/detect.ts";
export { artifactOutputTokens, maxStallContinuations, nextStallTurn, stallNudge, stallSummary } from "./stall/turns.ts";
