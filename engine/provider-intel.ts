/**
 * Dynamic provider intelligence (user directive 2026-12-14): "the
 * provider intelligence test needs to be much more dynamic or use the
 * arena.ai sort order" + "quickly locate a working provider that is
 * returning the right type of data".
 *
 * A continuous per-endpoint+model scoreboard fed by REAL traffic —
 * every success, failure, shape verdict and hedge loss updates the
 * tuple record (persisted in KV by engine/learning.ts recordTuple*).
 * Candidate ordering blends:
 *   live score  — success posterior, first-token latency EWMA, shape
 *                 correctness, tool-call reliability, decayed recent
 *                 failure classes;
 *   arena prior — arena.ai leaderboard quality (engine/arena-prior.ts),
 *                 weighted heavily only while live samples are thin;
 *                 live evidence dominates as samples grow.
 * Ordering only ever REORDERS the exhaustive candidate list — the
 * try-ALL-providers guarantee (engine/dispatch/exhaustion.ts) is
 * untouched: a low score means "try later", never "never try".
 *
 * Pure module (no KV / no fetch): scoring, ordering, probe gating and
 * hedge width are unit-testable without a host.
 */
import type { MeshModelRecord, ScoredCandidate } from "../types.ts";
import type { ResponseShape } from "./dispatch/shape.ts";

export interface IntelObservation {
  ok: boolean;
  shape?: ResponseShape | string;
  failureKind?: string;
  /** Hedge race loser: aborted because another candidate produced a
   *  correct-shape first token sooner. Scored as latency evidence,
   *  never as a failure. */
  hedgeLoss?: boolean;
}

const FAILURE_HALF_LIFE_MS = 6 * 3600_000;

function decayedCounts(
  counts: Record<string, number> | undefined,
  fromMs: number | undefined,
  now: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  const dt = Math.max(0, now - (fromMs ?? now));
  const factor = Math.pow(0.5, dt / FAILURE_HALF_LIFE_MS);
  for (const [k, v] of Object.entries(counts ?? {})) {
    const d = v * factor;
    if (d >= 0.01) out[k] = Number(d.toFixed(3));
  }
  return out;
}

/** Fold one observation into a tuple record's intel fields. Returns the
 *  partial record to merge; the caller persists it with the rest of the
 *  success/failure update in one atomic KV write. */
export function applyIntelObservation(
  r: MeshModelRecord,
  obs: IntelObservation,
  now = Date.now(),
): Partial<MeshModelRecord> {
  const counts = decayedCounts(r.failure_class_counts, r.intel_updated_at, now);
  const shapeBad = obs.shape !== undefined && !["json_completion", "sse_stream", "plain_text", "tool_call"].includes(obs.shape);
  if (!obs.ok && !obs.hedgeLoss && obs.failureKind) {
    counts[obs.failureKind] = Number(((counts[obs.failureKind] ?? 0) + 1).toFixed(3));
  }
  return {
    intel_samples: (r.intel_samples ?? r.success_count ?? 0) + (obs.hedgeLoss ? 0 : 1),
    shape_ok_count: (r.shape_ok_count ?? 0) + (obs.shape && !shapeBad ? 1 : 0),
    shape_bad_count: (r.shape_bad_count ?? 0) + (shapeBad ? 1 : 0),
    ...(obs.shape ? { last_shape: obs.shape, last_shape_at: now } : {}),
    ...(!obs.ok && !obs.hedgeLoss && obs.failureKind
      ? { last_failure_kind: obs.failureKind, last_failure_at: now }
      : {}),
    failure_class_counts: counts,
    hedge_losses: (r.hedge_losses ?? 0) + (obs.hedgeLoss ? 1 : 0),
    intel_updated_at: now,
  };
}

export interface ArenaEntry {
  model: string;
  rank: number;
  rating: number;
}

/** Arena rating -> 0..1 quality prior. Ratings cluster ~1100-1550;
 *  sigmoid centred at 1350 keeps the head separated without letting a
 *  famous name steamroll live reliability evidence. */
export function arenaQuality(rating: number): number {
  return 1 / (1 + Math.exp(-(rating - 1350) / 70));
}

export interface IntelScore {
  /** 0..1 live score (arena-blended when samples are thin). */
  score: number;
  liveScore: number;
  samples: number;
  successRate: number;
  shapeRate: number;
  toolRate: number | null;
  latencyScore: number;
  recentFailureLoad: number;
  arenaRank?: number;
  arenaRating?: number;
  /** Additive smartScore delta used for ordering. */
  orderDelta: number;
}

export function intelScore(
  r: MeshModelRecord,
  now = Date.now(),
  arena?: ArenaEntry,
): IntelScore {
  const samples = r.intel_samples ?? r.success_count ?? 0;
  const alpha = Math.max(0.01, r.alpha_success || 2);
  const beta = Math.max(0.01, r.beta_failure || 1);
  const successRate = alpha / (alpha + beta);
  const shapeOk = r.shape_ok_count ?? 0;
  const shapeBad = r.shape_bad_count ?? 0;
  // Neutral-ish prior (2 ok / 1 bad) until shape evidence accumulates;
  // a tuple currently returning HTML is actively distrusted.
  let shapeRate = (shapeOk + 2) / (shapeOk + shapeBad + 3);
  const lastShapeBad = r.last_shape !== undefined &&
    !["json_completion", "sse_stream", "plain_text", "tool_call"].includes(r.last_shape);
  if (lastShapeBad && now - (r.last_shape_at ?? 0) < 3600_000) shapeRate *= 0.45;
  const toolPulls = r.tool_pulls ?? 0;
  const toolRate = toolPulls > 0
    ? (r.tool_alpha ?? 1) / Math.max(0.01, (r.tool_alpha ?? 1) + (r.tool_beta ?? 1))
    : null;
  const latencyScore = 1 / (1 + Math.max(1, r.ewma_ttft_ms || 2500) / 4000);
  const counts = decayedCounts(r.failure_class_counts, r.intel_updated_at, now);
  const recentFailureLoad = Object.values(counts).reduce((a, b) => a + b, 0);
  const failurePenalty = Math.min(0.25, recentFailureLoad * 0.04);
  const liveScore = clamp01(
    0.42 * successRate + 0.20 * shapeRate + 0.20 * latencyScore +
      0.18 * (toolRate ?? 0.6) - failurePenalty,
  );
  // Arena prior blend: weight on live evidence grows with samples
  // (10 samples = half), so a thin-data tuple is ordered mostly by
  // arena quality and a proven tuple barely feels the prior.
  const wLive = samples / (samples + 10);
  const score = arena
    ? clamp01(wLive * liveScore + (1 - wLive) * (0.55 * arenaQuality(arena.rating) + 0.45 * liveScore))
    : liveScore;
  return {
    score: round4(score),
    liveScore: round4(liveScore),
    samples,
    successRate: round4(successRate),
    shapeRate: round4(shapeRate),
    toolRate: toolRate === null ? null : round4(toolRate),
    latencyScore: round4(latencyScore),
    recentFailureLoad: round4(recentFailureLoad),
    ...(arena ? { arenaRank: arena.rank, arenaRating: arena.rating } : {}),
    orderDelta: round4((score - 0.55) * 0.30),
  };
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}
function round4(n: number): number {
  return Number(n.toFixed(4));
}

/**
 * Reorder scored candidates by live intel (+arena prior). Annotates
 * each candidate with its intel fields for the scoreboard/trace.
 * `fast` lane orders by intel-adjusted expected latency; other lanes
 * by smartScore + orderDelta. Never drops a candidate.
 */
export function orderByIntel(
  candidates: ScoredCandidate[],
  records: Map<string, MeshModelRecord>,
  opts: { fast?: boolean; now?: number; arenaFor?: (modelId: string) => ArenaEntry | undefined } = {},
): ScoredCandidate[] {
  const now = opts.now ?? Date.now();
  const annotated = candidates.map((c) => {
    const r = records.get(c.tupleId);
    if (!r) return c;
    const s = intelScore(r, now, opts.arenaFor?.(c.modelId));
    return {
      ...c,
      intelScore: s.score,
      intelSamples: s.samples,
      ...(r.last_shape ? { shapeVerdict: r.last_shape } : {}),
      ...(r.last_failure_kind ? { lastFailureKind: r.last_failure_kind } : {}),
      ...(s.arenaRank !== undefined ? { arenaRank: s.arenaRank, arenaRating: s.arenaRating } : {}),
      smartScore: round4(c.smartScore + s.orderDelta),
      expectedFastMs: Math.round(c.expectedFastMs / (0.45 + s.score)),
    };
  });
  return annotated.sort((a, b) =>
    opts.fast ? a.expectedFastMs - b.expectedFastMs : b.smartScore - a.smartScore
  );
}

/** Hedged first-token race width: top-K scored candidates launched in
 *  parallel for interactive chat. Env KONO_HEDGE_TOP_K, default 2
 *  (was 3: narrower initial fan-out, fewer provider 429s; later
 *  staggered waves still try every candidate). */
export function hedgeTopK(readEnv: (n: string) => string | undefined = (n) => Deno.env.get(n)): number {
  const n = Number(readEnv("KONO_HEDGE_TOP_K"));
  return Number.isFinite(n) && n >= 1 ? Math.min(16, Math.floor(n)) : 2;
}

/**
 * Synthetic-probe gate: probes only for stale/no-data endpoints, only
 * within budget, and never while chat is active (or just ended) —
 * probes yield to chat exactly like the RAG backfill does.
 */
export function probeGate(input: {
  activeChatRuns: number;
  lastChatEndedAt: number;
  now: number;
  idleTailMs?: number;
}): { allowed: boolean; reason: string } {
  if (input.activeChatRuns > 0) return { allowed: false, reason: "chat active" };
  const tail = input.idleTailMs ?? 30_000;
  if (input.lastChatEndedAt > 0 && input.now - input.lastChatEndedAt < tail) {
    return { allowed: false, reason: "chat just ended (idle tail)" };
  }
  return { allowed: true, reason: "idle" };
}

export function probeBudget(readEnv: (n: string) => string | undefined = (n) => Deno.env.get(n)): number {
  const n = Number(readEnv("KONO_PROBE_BUDGET_PER_RUN"));
  return Number.isFinite(n) && n >= 0 ? Math.min(32, Math.floor(n)) : 6;
}

export function probeStaleMs(readEnv: (n: string) => string | undefined = (n) => Deno.env.get(n)): number {
  const h = Number(readEnv("KONO_PROBE_STALE_HOURS"));
  return (Number.isFinite(h) && h > 0 ? Math.min(720, h) : 24) * 3600_000;
}
