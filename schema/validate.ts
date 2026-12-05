import { isPlainObject } from "../tools-text.ts";
import { MAX_DEPTH, cloneJson } from "./helpers.ts";
import type { JsonValue } from "./helpers.ts";
import { checkValue } from "./repair.ts";
import type { SchemaCtx, ValidateOptions, ValidationResult } from "./repair.ts";

/** Validate (and optionally repair) a payload against a JSON Schema subset. */
export function validateJson(input: unknown, schema: unknown, options: ValidateOptions = {}): ValidationResult {
  const coerce = options.coerce ?? false;
  const ctx: SchemaCtx = {
    root: isPlainObject(schema) ? schema : {},
    coerce,
    defaults: options.applyDefaults ?? coerce,
    maxDepth: options.maxDepth ?? MAX_DEPTH,
    nodes: 0,
    limitHit: false,
    issues: [],
    repairs: 0,
    damaged: 0,
  };
  const work = coerce ? cloneJson(input) : input;
  const value = checkValue(work, schema, "", ctx, 0, new Set<string>());
  const errors = ctx.issues.filter((i) => i.severity === "error");
  return { ok: errors.length === 0, value: value as JsonValue, issues: ctx.issues, repaired: ctx.damaged > 0, repairs: ctx.repairs };
}
