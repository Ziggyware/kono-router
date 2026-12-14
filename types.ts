// types.ts — extracted from main.ts to keep shared state/hydration acyclic.
import type { BetaCell, ComputeMode, DecisionRecord, TaskClass } from "./learning.ts";

export interface MeshModelRecord {
  tuple_id: string;
  provider_id: string;
  model_id: string;
  iq_prior: number;
  iq_verified: number;
  supports_reasoning: boolean;
  supports_vision: boolean;
  is_coding_specialist: boolean;
  context_window: number;
  ewma_ttft_ms: number;
  ewma_tps: number;
  // EW mean/variance of ln(TTFT); absent on older records (derived from ewma_ttft_ms).
  ewma_log_ttft?: number;
  ewmv_log_ttft?: number;
  // Kalman posterior timestamp (epoch ms) and last real success, used for
  // staleness inflation and discounted Thompson sampling respectively.
  log_ttft_updated_at?: number;
  last_success_at?: number;
  alpha_success: number;
  beta_failure: number;
  success_count: number;
  failure_streak: number;
  cooldown_until: number;
  last_probed: number;
  last_error: string | null;
  // --- Tool Plane competence (ASCK-T) -------------------------------------
  // Beta-Bernoulli posterior over "this tuple emitted a well-formed,
  // schema-valid tool call". Optional so pre-tool-plane KV records keep
  // loading unchanged: absent simply means "no evidence yet", which scores 0
  // and leaves exploration to the existing UCB term.
  tool_alpha?: number;
  tool_beta?: number;
  tool_pulls?: number;
  tool_repairs?: number;
  tool_last_at?: number;
  // --- Provider intelligence scoreboard (2026-12-14) ------------------
  // Continuous per-endpoint+model evidence from real traffic, persisted
  // on the tuple record itself (KV via atomicUpdateModel). Optional so
  // pre-intel records load unchanged; absent = no samples yet.
  intel_samples?: number;
  shape_ok_count?: number;
  shape_bad_count?: number;
  /** Last response-shape verdict: json_completion|sse_stream|plain_text|tool_call|html|empty|malformed_stream|... */
  last_shape?: string;
  last_shape_at?: number;
  last_failure_kind?: string;
  last_failure_at?: number;
  /** Decayed failure-class counts (6h half-life, decayed on write). */
  failure_class_counts?: Record<string, number>;
  hedge_losses?: number;
  intel_updated_at?: number;
}

export interface LearningCellRecord extends BetaCell {
  scope: string;
  tuple_id: string;
  task_class: TaskClass;
}

export interface ArmCellRecord extends BetaCell {
  arm_id: string;
  task_class: TaskClass;
}

export interface StoredDecision extends Omit<DecisionRecord, "reward"> {
  reward: number | null;
  armPropensity: number;
  tuplePropensity: number;
  tenant: string;
  feedbackApplied?: boolean;
}

export interface PendingDecision {
  traceId: string;
  ts: number;
  taskClass: TaskClass;
  tupleId: string;
  armId: string;
  tenant: string;
  armPropensity: number;
  tuplePropensity: number;
  tokens: number;
  extraTokens: number;
  expectedReward: number;
  computeMode: ComputeMode;
  lessonIds: string[];
}

export interface ForgedToolDef {
  name: string;
  description: string;
  parameters: Json;
  kind: string;
  code: string;
  deterministic?: boolean;
  admin?: boolean;
  timeout_ms?: number;
  /** Forging namespace. Absent (or "shared") = the shared fallback: the
   *  def lives under the legacy global key and is visible to every
   *  namespace. A namespaced def lives under its own key and is visible
   *  only there. The namespace is self-asserted (session header), not
   *  authenticated identity — see docs/request-policy.md. */
  namespace?: string;
  created_at: number;
  updated_at: number;
}

export type RoutingMode = "fast" | "smart" | "code" | "reasoning";

export interface CompletionResult {
  content: string;
  reasoningContent: string | null;
  toolCalls?: ToolCallDelta[];
  ttftMs: number;
  totalMs: number;
  estTokens: number;
  /** Provider-reported usage when an upstream chunk carried it; absent
   *  when no chunk did (the common case — most providers only send it
   *  when asked). routes/chat/usage.ts falls back to char estimates. */
  providerUsage?: { prompt_tokens?: number; completion_tokens?: number };
}

export interface CompletionOptions {
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  top_k?: number;
  top_a?: number;
  min_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  repetition_penalty?: number;
  seed?: number;
  stop?: string | string[];
  logit_bias?: Record<string, number>;
  reasoning_effort?: string;
  tools?: unknown[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  reasoning?: unknown;
  response_format?: unknown;
}

export interface ToolCallDelta {
  index: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

export interface Delta {
  content?: string;
  reasoning?: string;
  toolCalls?: ToolCallDelta[];
  finish?: string;
  /** Provider-reported token usage when an upstream chunk carries it
   *  (OpenAI `usage` object, snake_case or camelCase). Absent on most
   *  chunks: providers only send it when asked or on the final chunk. */
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export interface UpstreamStream {
  readStatus?: () => { budget_ms: number; remaining_ms: number | null; bytes: number };
  t0: number;
  ttftMs: number;
  head: Delta[];
  tail: AsyncGenerator<Delta>;
}

export interface ProviderSpec {
  id: string;
  name: string;
  /** Chat completions URL, exposed for coverage reporting. */
  chatUrl?: string;
  /** OpenAI-standard images URL and headers, when the endpoint follows the /v1 layout. */
  imagesUrl?: string;
  imageHeaders?: Record<string, string>;
  isConfigured: () => boolean;
  discoverModels: (signal: AbortSignal) => Promise<Array<{ id: string, context?: number; }>>;
  executeCompletion: (
    modelId: string,
    messages: Array<{ role: string; content: unknown }>,
    signal: AbortSignal,
    options?: CompletionOptions,
  ) => Promise<UpstreamStream>;
}

export type Json = Record<string, unknown>;

export interface ServiceJsonEndpoint {
  id: number;
  name: string;
  category: string;
  baseUrl: string;
  url: string;
  modelsUrl: string | null;
  defaultModel: string;
  authRequired: boolean;
  authMode: string | null;
  authHeader: string | null;
  notes: string | null;
  telemetry: unknown;
}

export interface ServiceJsonRegistry {
  registryName: string;
  asOfDate: string;
  totalEndpoints: number;
  endpoints: ServiceJsonEndpoint[];
}

export interface ScoredCandidate {
  tupleId: string;
  providerId: string;
  modelId: string;
  iqEffective: number;
  supportsReasoning: boolean;
  supportsVision: boolean;
  isCodingSpecialist: boolean;
  contextWindow: number;
  reliabilityDraw: number;
  ewmaTtftMs: number;
  ewmaTps: number;
  logTtftMu: number;
  logTtftSigma: number;
  expectedFastMs: number;
  smartScore: number;
  /** Wilson floor on this tuple's learned ability to emit valid tool calls.
   *  0 while unproven — no evidence is not evidence of incompetence. */
  toolCompetence: number;
  toolPulls: number;
  /** ASCK-L contextual posterior mean for this request's task class. */
  learningMean?: number;
  learningPulls?: number;
  /** Provider-intelligence live score 0..1 (success/latency/shape/tool). */
  intelScore?: number;
  intelSamples?: number;
  shapeVerdict?: string;
  lastFailureKind?: string;
  /** arena.ai leaderboard rank for this model, when matched. */
  arenaRank?: number;
  arenaRating?: number;
}

export interface RankOptions {
  includeCoolingDown?: boolean;
  verifiedOnly?: boolean;
  /** ASCK-L: rank with the contextual (tuple, task class) posterior. */
  taskClass?: TaskClass;
  tenant?: string;
  /** Exhaustive mode: ignore breaker, tuple cooldown, vision and IQ gates. */
  unrestricted?: boolean;
  /** Tool-bearing request: fold each tuple's learned tool competence into the
   *  score and rank on it even in the latency-ordered `fast` lane, because a
   *  malformed tool call costs a whole extra round-trip. */
  toolAware?: boolean;
}
