/** Tool plane public API — see tool-plane/*.ts for implementation modules. */

// Public barrel for tools.ts — split along functional seams. Import surface is unchanged.
export { repairJsonText, TEXT_CALL_OPENERS, parseTextToolCalls } from "./tools-text.ts";
export type { DetailedTextToolCall, Json, TextDialect, TextToolCall } from "./tools-text.ts";
export { canonicalArgumentsText, mergeToolCalls, parseStructuredToolCall, parseStructuredToolCalls, parseTextToolCallsCanonical, parseToolCalls, synthesizeCallId, toolCallView, toOpenAiToolCall, wireToolCall } from "./tool-plane/call-parser.ts";
export type { CallArgumentKey, CallNameKey, CanonicalToolCall, ParseStructuredOptions, ParsedToolCalls, ToolCallDialect } from "./tool-plane/call-parser.ts";
export { cloneJson, utf8Bytes, validateJson } from "./tools-schema.ts";
export type { JsonValue, SchemaIssue, ValidateOptions, ValidationResult } from "./tools-schema.ts";
export type { ToolCaps, ToolContext, ToolKind, ToolSpec } from "./toolbox/types.ts";
export { extractJsonCandidate, parseToolArguments } from "./tool-plane/args.ts";
export type { ParseArgsResult, ParseStrategy } from "./tool-plane/args.ts";
export { defineTool, getTool, listTools, normalizeToolName, registerTool, registerTools, resolveTool, unregisterTool } from "./tool-plane/registry.ts";
export type { ToolExecution, ToolExecutionErr, ToolExecutionOk } from "./tool-plane/registry.ts";
export { ENGINEERING_STANDARDS, NO_NARRATION, TEAM_DISCIPLINE, WEBGL_PRACTICE, WORKSPACE_DISCIPLINE, toStrictSchema, toToolSpecs, toolPreamble } from "./tool-plane/projections.ts";
export type { ToolFlavor, ToolProjectionOptions } from "./tool-plane/projections.ts";
export { DEFAULT_MAX_RESULT_BYTES, DEFAULT_TOOL_TIMEOUT_MS, MAX_PARALLEL_TOOL_CALLS, MAX_TOOL_CALLS_PER_BATCH, executeTool, executeToolCalls, isMutatingTool, isParallelizableTool, isStatefulTool, safeStringify, toolResultContent } from "./tool-plane/execute.ts";
export type { ExecuteOptions, ToolBatchMeta, ToolCallResult } from "./tool-plane/execute.ts";
export { TOOL_KALMAN_Q, TOOL_KALMAN_R, emptyToolSkill, observeToolSkill, observeTupleToolStats, skillSummary, toolRoutingBonus, tupleToolCompetence } from "./tool-plane/skills.ts";
export type { ToolObservation, ToolSkillRecord, ToolSkillSummary, TupleToolObservation, TupleToolStats } from "./tool-plane/skills.ts";
export { DEFAULT_AUTO_TOOLS, autoToolsForClass, defaultAutoToolNames, mergeToolDeclarations, normalizeToolCalls, partitionToolCalls, resolveAutoToolNames } from "./tool-plane/partition.ts";
export type { NormalizedToolCall, PartitionOptions, ToolCallPartition } from "./tool-plane/partition.ts";
