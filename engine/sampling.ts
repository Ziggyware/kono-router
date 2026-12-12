/** Single sampling policy: every max_tokens, temperature and sampling
 *  clamp in the chat path is computed here and only here.
 *
 *  Sampling bounds used to live in two places, which is exactly why the
 *  slice broke the dispatch test: routes/chat/sampling.ts clamped
 *  max_tokens to 1..32768 while routes/chat/checkpoint.ts clamped it to
 *  the per-turn budget, and the resume path in routes/chat/runs.ts clamped
 *  it a third way. One module owns the bounds table, the turn budget, and
 *  the resolve rule; routes/chat.ts, routes/chat/sampling.ts,
 *  routes/chat/checkpoint.ts and routes/chat/runs.ts all read it.
 *
 *  The 79b7d04 contract, pinned by tests/sampling_policy_test.ts: an
 *  explicit max_tokens reaches upstream verbatim up to 32768 (50000 clamps
 *  to 32768); the per-turn budget (8192 default) applies ONLY when the
 *  caller did not request max_tokens. A "length" finish checkpoints and
 *  continues as a NEW turn under the same run id; it never extends one
 *  response, so the budget is a per-turn default, not a ceiling on what
 *  the caller asked for.
 *
 *  Deliberately NOT here: the logit_bias per-entry clamp (-100..100 in
 *  routes/chat/sampling.ts) is a per-token validation rule, not a scalar
 *  sampling bound; the host pipeline's own 32000 clamp (host/intake.ts)
 *  and the specialist's 8192 cap (engine/mesh/specialist.ts) are separate
 *  subsystems with their own budgets, flagged as known divergent clamps. */
import { clamp as clampNum } from "../math.ts";
import type { Json } from "../types.ts";

/** Absolute ceiling for any max_tokens value the router sends upstream. */
export const MAX_TOKENS_CEILING = 32_768;
/** Per-turn output budget (tokens) when the caller did not request max_tokens. */
export const DEFAULT_TURN_BUDGET_TOKENS = 8_192;

/** Per-turn output budget (tokens). KONO_TURN_OUTPUT_BUDGET_TOKENS,
 *  default 8192, clamped to 1..32768 (the max_tokens ceiling). */
export function turnOutputBudget(): number {
  const raw = Deno.env.get("KONO_TURN_OUTPUT_BUDGET_TOKENS");
  const n = raw?.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_TURN_BUDGET_TOKENS;
  return Math.max(1, Math.min(MAX_TOKENS_CEILING, Math.round(n)));
}

/** Resolve a requested max_tokens against a fallback budget.
 *  Explicit request: bounded ONLY by the 32768 ceiling, otherwise verbatim.
 *  Absent request: the fallback (usually the turn budget). */
export function resolveMaxTokens(requested: number | undefined, fallback: number): number;
export function resolveMaxTokens(requested: number | undefined, fallback?: number): number | undefined;
export function resolveMaxTokens(requested: number | undefined, fallback?: number): number | undefined {
  if (requested === undefined || !Number.isFinite(requested)) return fallback;
  return Math.max(1, Math.min(MAX_TOKENS_CEILING, Math.round(requested)));
}

export type SamplingKey =
  | "temperature" | "max_tokens" | "top_p" | "top_k" | "top_a" | "min_p"
  | "frequency_penalty" | "presence_penalty" | "repetition_penalty" | "seed";

/** The one bounds table. A bound changes here and nowhere else. */
export const SAMPLING_BOUNDS: Record<SamplingKey, { min: number; max: number; integer?: boolean }> = {
  temperature: { min: 0, max: 2 },
  max_tokens: { min: 1, max: MAX_TOKENS_CEILING, integer: true },
  top_p: { min: 0, max: 1 },
  top_k: { min: 1, max: 500, integer: true },
  top_a: { min: 0, max: 1 },
  min_p: { min: 0, max: 1 },
  frequency_penalty: { min: -2, max: 2 },
  presence_penalty: { min: -2, max: 2 },
  repetition_penalty: { min: 0, max: 2 },
  seed: { min: 0, max: 2_147_483_647, integer: true },
};

export function clampSampling(key: SamplingKey, value: number): number {
  const b = SAMPLING_BOUNDS[key];
  return clampNum(b.integer ? Math.round(value) : value, b.min, b.max);
}

export function clampTemperature(value: number): number {
  return clampSampling("temperature", value);
}

/** Read an optional sampling number from a request body, clamped to the
 *  policy bounds. Non-numeric or non-finite input is absent, not zero. */
export function optionalSamplingNumber(body: Json, key: SamplingKey): number | undefined {
  const raw = body[key];
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  return clampSampling(key, raw);
}

/**
 * Output budget for a request that asks for an artifact. Most free relays
 * default to a few hundred output tokens, which is why a 900-line HTML demo
 * arrives as a 20-line fragment: the request never asked for more. This is the
 * default `max_tokens` the router sends when the caller sent none.
 * KONO_MAX_OUTPUT_TOKENS (default 16384, clamped to 64..65536; 0 disables the
 * floor and lets the provider default through).
 */
export function artifactOutputTokens(): number {
  const raw = Deno.env.get("KONO_MAX_OUTPUT_TOKENS") ?? Deno.env.get("NOKEY_MAX_OUTPUT_TOKENS");
  const n = raw?.trim() ? Number(raw) : NaN;
  const want = Number.isFinite(n) ? n : 16_384;
  const clamped = Math.max(0, Math.min(65_536, Math.round(want)));
  return clamped === 0 ? 0 : Math.max(64, clamped);
}
