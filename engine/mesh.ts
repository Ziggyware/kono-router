/** Mesh tools, forged tools, subagents and health/model projections — see engine/mesh/*.ts. */

// Public barrel for engine/mesh.ts — split along functional seams. Import surface is unchanged.
export { FORGED_CODE_MAX, FORGED_TOOL_PREFIX, FORGED_TTL_MS, compileForgedRun, forgeTool, forgedNamespace, getForgedDef, registerForgedTool, retireForgedTool, validateForgedDef } from "./mesh/forged.ts";
export { runSubagent } from "./mesh/subagent.ts";
export { runSpecialist } from "./mesh/specialist.ts";
export { registerMeshTools } from "./mesh/tools.ts";
export { buildHealthLite, buildHealthPayload, buildModelList, openAIImageBackends } from "./mesh/status.ts";
