import { clamp, discountedPosterior, normalQuantile, sampleBeta, stalenessHours, wilsonLowerBound } from "../math.ts";
import { normalizeToolName } from "./registry.ts";

// ---------------------------------------------------------------------------
// 6. SKILL MEMORY — the compounding part
// ---------------------------------------------------------------------------

// The kernel's Kalman filter clamps its mean to a TTFT-shaped range
// (50ms–300s) because network latency never legitimately lands below it. Tool
// executions do: a pure computation finishes in tens of microseconds. The
// plane therefore runs the same Bayesian update with tool-scale bounds.
export const TOOL_KALMAN_Q = 0.05;


export const TOOL_KALMAN_R = 0.15;


const TOOL_LOG_MIN = Math.log(0.02);


const TOOL_LOG_MAX = Math.log(120_000);



interface LatencyState {
  mu: number;
  variance: number;
  updatedAtMs: number;
}



function observeToolLatency(state: LatencyState, ms: number, nowMs: number): LatencyState {
  const y = clamp(Math.log(Math.max(1e-3, ms)), TOOL_LOG_MIN, TOOL_LOG_MAX);
  const stale = stalenessHours(state, nowMs);
  const predicted = clamp(state.variance + TOOL_KALMAN_Q * (1 + stale), 0.01, 2.5);
  const gain = predicted / (predicted + TOOL_KALMAN_R);
  return {
    mu: clamp(state.mu + gain * (y - state.mu), TOOL_LOG_MIN, TOOL_LOG_MAX),
    variance: clamp((1 - gain) * predicted, 0.01, 2.5),
    updatedAtMs: nowMs,
  };
}



function toolPredictiveSigma(state: LatencyState, nowMs: number): number {
  const stale = stalenessHours(state, nowMs);
  return clamp(Math.sqrt(state.variance + TOOL_KALMAN_R + TOOL_KALMAN_Q * (1 + stale)), 0.1, 1.5);
}



function toolQuantileMs(mu: number, sigma: number, p: number): number {
  return Math.exp(clamp(mu + sigma * normalQuantile(p), TOOL_LOG_MIN, TOOL_LOG_MAX));
}



/** Round a sub-millisecond latency without flattening it to zero. */
function roundMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return ms >= 10 ? Math.round(ms) : Number(ms.toFixed(2));
}



export interface ToolSkillRecord {
  tool: string;
  calls: number;
  errors: number;
  repairs: number;
  /** Beta-Bernoulli success posterior, discounted toward uniform over 6 h. */
  alpha: number;
  beta: number;
  /** Kalman posterior over ln(execution ms). */
  mu_log_ms: number;
  var_log_ms: number;
  updated_at: number;
  last_ok_at: number;
  last_error: string | null;
  /** Per-error-code counters: the plane learns *how* a tool fails. */
  error_codes: Record<string, number>;
}



export function emptyToolSkill(tool: string, now: number): ToolSkillRecord {
  return {
    tool: normalizeToolName(tool),
    calls: 0,
    errors: 0,
    repairs: 0,
    alpha: 1,
    beta: 1,
    mu_log_ms: Math.log(2),
    var_log_ms: 0.9,
    updated_at: now,
    last_ok_at: 0,
    last_error: null,
    error_codes: {},
  };
}



export interface ToolObservation {
  ok: boolean;
  ms: number;
  repaired?: boolean;
  error?: string | null;
  code?: string | null;
}



/** One Bayesian update of a tool's skill record (Kalman + discounted Beta). */
export function observeToolSkill(record: ToolSkillRecord, obs: ToolObservation, now: number): ToolSkillRecord {
  const posterior = observeToolLatency(
    { mu: record.mu_log_ms, variance: clamp(record.var_log_ms, 0.01, 2.5), updatedAtMs: record.updated_at },
    Math.max(1e-3, obs.ms),
    now,
  );
  const codes = { ...record.error_codes };
  if (!obs.ok && obs.code) codes[obs.code] = Math.min(1_000_000, (codes[obs.code] ?? 0) + 1);
  return {
    ...record,
    calls: Math.min(10_000_000, record.calls + 1),
    errors: Math.min(10_000_000, record.errors + (obs.ok ? 0 : 1)),
    repairs: Math.min(10_000_000, record.repairs + (obs.repaired ? 1 : 0)),
    // Successes are worth slightly less than failures: a tool that starts
    // breaking must fall out of rotation faster than it climbs back in.
    alpha: clamp(obs.ok ? record.alpha * 0.98 + 1 : record.alpha * 0.9, 1, 60),
    beta: clamp(obs.ok ? record.beta * 0.9 : record.beta + 1.4, 1, 60),
    mu_log_ms: posterior.mu,
    var_log_ms: posterior.variance,
    updated_at: now,
    last_ok_at: obs.ok ? now : record.last_ok_at,
    last_error: obs.ok ? null : (obs.error ?? record.last_error)?.slice(0, 200) ?? null,
    error_codes: codes,
  };
}



export interface ToolSkillSummary {
  tool: string;
  calls: number;
  errors: number;
  success_rate: number;
  /** Wilson lower bound: the honest, evidence-weighted reliability floor. */
  competence: number;
  /** Thompson draw — what the router actually samples when ranking. */
  competence_draw: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  repair_rate: number;
  stale_hours: number;
  top_errors: Array<{ code: string; count: number }>;
  last_error: string | null;
}



export function skillSummary(record: ToolSkillRecord, now: number, deterministic = false): ToolSkillSummary {
  const post = discountedPosterior(record.alpha, record.beta, record.updated_at, now);
  const trials = Math.max(0, post.alpha + post.beta - 2);
  const successes = Math.max(0, post.alpha - 1);
  const state = { mu: record.mu_log_ms, variance: clamp(record.var_log_ms, 0.01, 2.5), updatedAtMs: record.updated_at };
  const sigma = toolPredictiveSigma(state, now);
  return {
    tool: record.tool,
    calls: record.calls,
    errors: record.errors,
    success_rate: record.calls > 0 ? Number(clamp((record.calls - record.errors) / record.calls, 0, 1).toFixed(4)) : 0,
    competence: Number(wilsonLowerBound(successes, Math.max(1, trials)).toFixed(4)),
    competence_draw: Number((deterministic ? wilsonLowerBound(successes, Math.max(1, trials)) : sampleBeta(post.alpha, post.beta)).toFixed(4)),
    p50_ms: roundMs(toolQuantileMs(record.mu_log_ms, sigma, 0.5)),
    p95_ms: roundMs(toolQuantileMs(record.mu_log_ms, sigma, 0.95)),
    p99_ms: roundMs(toolQuantileMs(record.mu_log_ms, sigma, 0.99)),
    repair_rate: record.calls > 0 ? Number(clamp(record.repairs / record.calls, 0, 1).toFixed(4)) : 0,
    stale_hours: Number(((now - (record.updated_at || now)) / 3_600_000).toFixed(2)),
    top_errors: Object.entries(record.error_codes)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([code, count]) => ({ code, count })),
    last_error: record.last_error,
  };
}



// --- per-(provider, model) tool competence ---------------------------------
// Kept as a plain struct so it can live inside the existing MeshModelRecord
// without a KV migration: absent fields simply read as "no evidence yet".

export interface TupleToolStats {
  tool_alpha?: number;
  tool_beta?: number;
  tool_pulls?: number;
  tool_repairs?: number;
  tool_last_at?: number;
}



export interface TupleToolObservation {
  /** The tuple produced a well-formed, schema-valid tool call. */
  valid: boolean;
  /** Arguments only parsed after the repair ladder intervened. */
  repaired?: boolean;
}



export function observeTupleToolStats(record: TupleToolStats, obs: TupleToolObservation, now: number): Required<Pick<TupleToolStats, "tool_alpha" | "tool_beta" | "tool_pulls" | "tool_repairs" | "tool_last_at">> {
  const alpha = record.tool_alpha ?? 1;
  const beta = record.tool_beta ?? 1;
  return {
    // A repaired-but-valid call is a half success: the intent was right, the
    // wire format was not. That is exactly the signal worth compounding.
    tool_alpha: clamp(obs.valid ? alpha * 0.97 + (obs.repaired ? 0.6 : 1) : alpha * 0.92, 1, 40),
    tool_beta: clamp(obs.valid ? beta * 0.92 : beta + (obs.repaired ? 0.8 : 1.4), 1, 40),
    tool_pulls: Math.min(1_000_000, (record.tool_pulls ?? 0) + 1),
    tool_repairs: Math.min(1_000_000, (record.tool_repairs ?? 0) + (obs.repaired ? 1 : 0)),
    tool_last_at: now,
  };
}



/** Score contribution for tool-bearing requests. 0 without evidence, so the
 *  generic UCB term still drives exploration of unproven tuples. */
export function toolRoutingBonus(
  stats: TupleToolStats,
  options: { deterministic?: boolean; now: number; weight?: number } = { now: Date.now() },
): number {
  const pulls = stats.tool_pulls ?? 0;
  if (pulls <= 0) return 0;
  const weight = options.weight ?? 0.14;
  const post = discountedPosterior(stats.tool_alpha ?? 1, stats.tool_beta ?? 1, stats.tool_last_at ?? options.now, options.now);
  const draw = options.deterministic
    ? wilsonLowerBound(Math.max(0, post.alpha - 1), Math.max(1, post.alpha + post.beta - 2))
    : sampleBeta(post.alpha, post.beta);
  return Number(((draw - 0.5) * weight).toFixed(5));
}



/** Learned reliability of a tuple specifically at emitting valid tool calls. */
export function tupleToolCompetence(stats: TupleToolStats, now: number): number {
  const pulls = stats.tool_pulls ?? 0;
  if (pulls <= 0) return 0;
  const post = discountedPosterior(stats.tool_alpha ?? 1, stats.tool_beta ?? 1, stats.tool_last_at ?? now, now);
  return Number(wilsonLowerBound(Math.max(0, post.alpha - 1), Math.max(1, post.alpha + post.beta - 2)).toFixed(4));
}
