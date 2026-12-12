import { clamp as clampNum } from "../../math.ts";
import { optionalSamplingNumber } from "../../engine/sampling.ts";
import type { CompletionOptions, Json } from "../../types.ts";

// Sampling bounds live in the single policy module (engine/sampling.ts);
// this file only applies them. The logit_bias per-entry clamp (-100..100)
// stays here: it is a per-token validation rule, not a scalar sampling bound.

export { optionalSamplingNumber } from "../../engine/sampling.ts";

export function normalizeStopSequences(raw: unknown): string[] | undefined {
  const values = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  const clean = values.filter((value): value is string => typeof value === "string")
    .map((value) => value.trim().slice(0, 256)).filter(Boolean).slice(0, 4);
  return clean.length ? clean : undefined;
}

export function normalizeReasoningConfig(raw: unknown): Json | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const text = JSON.stringify(raw);
  if (text.length > 4096) return undefined;
  return raw as Json;
}

export function normalizeLogitBias(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [tokenId, value] of Object.entries(raw).slice(0, 256)) {
    if (!/^[0-9]+$/.test(tokenId) || typeof value !== "number" || !Number.isFinite(value)) continue;
    out[tokenId] = clampNum(value, -100, 100);
  }
  return Object.keys(out).length ? out : undefined;
}

export function buildCompletionOptions(
  body: Json,
  artifactBudget: number | undefined,
  hasTools: boolean,
  declaredTools: unknown[],
): CompletionOptions {
  const requestedMaxTokens = typeof body.max_tokens === "number" ? body.max_tokens : body.max_completion_tokens;
  return {
    temperature: optionalSamplingNumber(body, "temperature"),
    max_tokens: typeof requestedMaxTokens === "number"
      ? optionalSamplingNumber({ max_tokens: requestedMaxTokens }, "max_tokens")
      : artifactBudget,
    top_p: optionalSamplingNumber(body, "top_p"),
    top_k: optionalSamplingNumber(body, "top_k"),
    top_a: optionalSamplingNumber(body, "top_a"),
    min_p: optionalSamplingNumber(body, "min_p"),
    frequency_penalty: optionalSamplingNumber(body, "frequency_penalty"),
    presence_penalty: optionalSamplingNumber(body, "presence_penalty"),
    repetition_penalty: optionalSamplingNumber(body, "repetition_penalty"),
    seed: optionalSamplingNumber(body, "seed"),
    stop: normalizeStopSequences(body.stop),
    logit_bias: normalizeLogitBias(body.logit_bias),
    reasoning_effort: typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined,
    tools: hasTools ? declaredTools : undefined,
    tool_choice: body.tool_choice,
    parallel_tool_calls: typeof body.parallel_tool_calls === "boolean" ? body.parallel_tool_calls : undefined,
    reasoning: normalizeReasoningConfig(body.reasoning),
    response_format: body.response_format,
  };
}
