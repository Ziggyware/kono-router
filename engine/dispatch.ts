/** Upstream dispatch, wire hygiene and SSE parsing — see engine/dispatch/*.ts. */

// Public barrel for engine/dispatch.ts — split along functional seams. Import surface is unchanged.
export { TOOL_SKILL_PREFIX, atomicUpdateToolSkill, getToolSkillRecord, recordToolExecution, toolSkillKey, toolSkillKvKey, toolSkillRecordsFor } from "./dispatch/skills.ts";
export { POISON_REGEX, computeShannonEntropy, detectWireBlob, sanitizeUpstreamError, verifyCleanText } from "./dispatch/wire.ts";
export type { WireBlobKind } from "./dispatch/wire.ts";
export { THINK_CLOSE, THINK_OPEN, extractJsonDelta, firstString, liftTextToolCalls, parseDeltas, partialTagSuffix, refineDeltas, sseLineDelta } from "./dispatch/sse.ts";
export { COMMIT_CHARS, collectUpstream, isNegotiableFailure, openUpstream, openUpstreamAdaptive, readBoundedErrorBody } from "./dispatch/upstream.ts";
export { isAdminContext, normalizeMessages, runTracedTool, toolCaps } from "./dispatch/normalize.ts";
export {
  UpstreamFailureError,
  classifyFailure,
  classifyUpstreamHttpError,
  clearKeyBenchesForTest,
  failureAdvice,
  isNegotiableClassified,
  keyDigest,
  noteBearerKeyFailure,
  parseRetryAfterSec,
  preferFailure,
  selectHealthyKey,
  unwrapUpstreamErrorBody,
} from "./dispatch/failure.ts";
export type { ClassifiedUpstreamFailure, UpstreamFailureKind } from "./dispatch/failure.ts";
export { classifyResponseShape, shapeForFailureKind, shapeFromDeltas } from "./dispatch/shape.ts";
export type { ResponseShape, ShapeVerdict } from "./dispatch/shape.ts";
