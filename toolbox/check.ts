/** Workspace static checks — see toolbox/check/*.ts. */

// Public barrel for toolbox/check.ts — split along functional seams. Import surface is unchanged.
export { JS_RE, RUN_RE, cssCheck, detectEntry, exportsOf, findFile, importsOf, jsonCheck, position, resolvePath, stripComments, syntaxCheck } from "./check/syntax.ts";
export type { Diagnostic, ImportRef, ModuleShape } from "./check/syntax.ts";
export { checkProject, excerpt } from "./check/project.ts";
export type { CheckResult } from "./check/project.ts";
export { SHADER_RE, combineShaderParts, embeddedShaderChecks, shaderCheck, shaderLang, splitShaderParts } from "./check/shader.ts";
export type { ShaderPart } from "./check/shader.ts";
