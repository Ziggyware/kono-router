/** Workspace test runner & build gate — see toolbox/testing/*.ts. */

// Public barrel for toolbox/testing.ts — split along functional seams. Import surface is unchanged.
export { UI_TEST, UNIT_TEST, latestTests, parseUiFile, runnerAlive } from "./testing/cases.ts";
export type { TestCase, TestJob, TestSummary, UiCase, UnitCase } from "./testing/cases.ts";
export { testingTools } from "./testing/tools.ts";
export { buildGate } from "./testing/gate.ts";
export { modernAudit, modernGateMessage } from "./testing/modern.ts";
export { fileSections, sectionReviewMessage } from "./testing/review.ts";
export type { ModernAudit, ModernFinding } from "./testing/modern.ts";
export type { GateVerdict } from "./testing/gate.ts";
