/** Tool speciation (variants, gauntlet, operators, selection, evolution cycle) — see engine/speciation/*.ts. */

// Public barrel for engine/speciation.ts — split along functional seams. Import surface is unchanged.
export type { EvolutionReport, ProbeCase, ToolLineage, ToolVariantDef, VariantOperator, VariantStatus } from "./speciation/types.ts";
export { EVOLUTION_PREFIX, TOOL_LINEAGE_PREFIX, TOOL_VARIANT_PREFIX, VARIANT_SKILL_PREFIX, cleanupLineage, ensureLineage, getLineage, getVariant, hydrateSpeciation, recordManualVariant, speciationConfig, speciationEnabled } from "./speciation/store.ts";
export type { SpeciationConfig } from "./speciation/store.ts";
export { pickVariant, recordVariantObservation, runVariantExecution, sampleArgPattern, variantSkillSummary } from "./speciation/dispatch.ts";
export { admitVariant, runGauntlet } from "./speciation/gauntlet.ts";
export type { GauntletResult } from "./speciation/gauntlet.ts";
export { hardenVariant, paramVariant, rewriteVariant, specializeShape, specializeVariant } from "./speciation/operators.ts";
export { evaluateLineage, promoteVariantManual, promotionDecision, retireVariantById, setPin } from "./speciation/select.ts";
export { lineageView, runEvolutionCycle, speciationOverview } from "./speciation/views.ts";
