// Hybrid fusion retrieval: BM25 + dense cosine fused by reciprocal rank
// fusion (k=60), re-ranked by score + recency + usage, behind a REAL
// relevance threshold calibrated PER EMBEDDER (RAG_CHANGE_MAP D4).
//
// Why the threshold is per embedder, not one number: hash-384 cosines are
// near-zero by nature. Measured in this repo (toolbox/vec.ts embed):
//   unrelated queries peak at ~0.03 cosine, real paraphrases at 0.35-0.59.
// A gate tuned on MiniLM scores (paraphrase ~0.3+, unrelated ~0.0-0.2)
// would starve exactly the paraphrase queries the 4d92d47 zero-signal fix
// saved. So each embedder gets its own dense floor, sitting between its
// measured noise and its measured signal:
//   hash-384  floor 0.10  (noise <= 0.03, signal >= 0.35)
//   MiniLM / remote neural  floor 0.20  (unrelated <= ~0.2, paraphrase >= ~0.3)
// Lexical evidence (BM25 > 0, i.e. at least one query term present) always
// passes: a term match is real evidence regardless of embedder.
// Dimension mismatch (dense = -1) is explicit: no dense evidence, never a
// bogus cosine, never silently zeroed into a pass.
//
// Order of operations: gate FIRST on absolute evidence, then fuse + rank
// the survivors. The RRF score is max-normalised (the top survivor always
// scores 1.0), so a threshold on the fused score could never gate anything
// — the gate must live on the raw lexical/dense evidence, not on the
// normalised fusion output.

import {
  hybridRelevance,
  mmrOrder,
  rankOf,
  rrf,
} from "./vec.ts";

export type RetrievalMode = "hybrid" | "bm25" | "vector";

/** Dense-cosine floors, calibrated per embedder (see header). */
export const HASH_384_DENSE_FLOOR = 0.10;
export const NEURAL_DENSE_FLOOR = 0.20;

/** The dense floor for an embedder model name. Unknown models default to
 *  the neural floor — never the hash-loose one, so a future embedder is
 *  gated strictly rather than flooded. */
export function denseFloorFor(model: string): number {
  const m = (model ?? "").toLowerCase();
  if (m.includes("hash")) return HASH_384_DENSE_FLOOR;
  return NEURAL_DENSE_FLOOR;
}

export interface GateEvidence {
  /** Raw BM25 score; > 0 means at least one query term matched. */
  lexical: number;
  /** Raw dense cosine; -1 marks a dimension mismatch (no dense signal). */
  dense: number;
}

/** Does one candidate carry enough absolute evidence to be returned?
 *  Lexical evidence always passes; otherwise the dense cosine must clear
 *  the embedder's floor (or an explicit override). The gate respects the
 *  retrieval mode: bm25 mode passes on lexical evidence only, vector mode
 *  on dense evidence only — a mode that ignores a signal must not be
 *  rescued by it. */
export function passesGate(
  evidence: GateEvidence,
  model: string,
  floorOverride?: number,
  mode: RetrievalMode = "hybrid",
): boolean {
  if (mode === "bm25") return evidence.lexical > 0;
  if (mode === "vector") {
    const dense = evidence.dense;
    if (!(dense >= 0)) return false;
    return dense >= (floorOverride ?? denseFloorFor(model));
  }
  if (evidence.lexical > 0) return true;
  const dense = evidence.dense;
  if (!(dense >= 0)) return false; // -1 mismatch, NaN, or negative: no signal
  const floor = floorOverride ?? denseFloorFor(model);
  return dense >= floor;
}

/** Normalise to [0,1] by the max (0 when everything is 0). */
function normalize(values: number[]): number[] {
  const max = Math.max(...values, 1e-9);
  return values.map((v) => Math.max(0, v) / max);
}

/** Fused relevance in [0,1] for every candidate, by mode. Hybrid is RRF
 *  over the positive lexical + dense ranks (vec.ts hybridRelevance,
 *  k=60); bm25/vector normalise the single signal. A fused score is
 *  relative — it ranks survivors, it never gates them. */
export function fusedScores(
  lexical: number[],
  dense: number[],
  mode: RetrievalMode,
): number[] {
  if (mode === "bm25") return normalize(lexical);
  if (mode === "vector") {
    return normalize(dense.map((d) => Math.max(0, d)));
  }
  return hybridRelevance(lexical, dense);
}

/** Re-rank weights: relevance dominates; recency breaks near-ties toward
 *  fresh material; usage is a small nudge for repeatedly useful chunks. */
export const RERANK_WEIGHTS = {
  relevance: 0.8,
  recency: 0.15,
  usage: 0.05,
} as const;

/** One re-ranked score in [0,1]. Recency decays with a 7-day half-life
 *  (1 at `now`, 0.5 at 7 days, ~0.19 at 30 days); usage saturates at 10. */
export function rerankScore(
  fused: number,
  at: number,
  now: number,
  usageCount = 0,
): number {
  const ageMs = Math.max(0, now - at);
  const recency = 1 / (1 + ageMs / (7 * 24 * 3600 * 1000));
  const usage = Math.min(1, Math.max(0, usageCount) / 10);
  return RERANK_WEIGHTS.relevance * fused +
    RERANK_WEIGHTS.recency * recency +
    RERANK_WEIGHTS.usage * usage;
}

export interface FusedHit {
  index: number;
  /** Fused relevance in [0,1] (RRF / normalised single signal). */
  fused: number;
  /** Final re-ranked score in [0,1] — the number shown on the hit. */
  score: number;
  lexical: number;
  dense: number;
}

export interface FuseInput {
  lexical: number[];
  dense: number[];
  /** Chunk timestamps (ms) for the recency term, one per candidate. */
  at: number[];
  /** Usage counts, one per candidate (default all 0). */
  usage?: number[];
  /** Query embedder model name — selects the dense floor. */
  model: string;
  mode?: RetrievalMode;
  k?: number;
  now?: number;
  /** Explicit dense floor, overriding the per-model calibration. */
  floorOverride?: number;
  /** MMR-diversify the survivors (needs `vectors`). Default false. */
  diversify?: boolean;
  /** Chunk vectors (dequantised) for MMR, one per candidate. */
  vectors?: Int8Array[];
}

/** Gate, fuse, re-rank, and (optionally) diversify one candidate set.
 *  Returns the survivors best-first, at most `k`. Below-threshold
 *  candidates are dropped entirely — never returned best-effort. */
export function fuseAndRank(input: FuseInput): FusedHit[] {
  const n = Math.max(input.lexical.length, input.dense.length, 0);
  const mode = input.mode ?? "hybrid";
  const now = input.now ?? Date.now();
  const k = Math.max(1, Math.min(30, input.k ?? 8));
  const lexical = Array.from(
    { length: n },
    (_, i) => input.lexical[i] ?? 0,
  );
  const dense = Array.from({ length: n }, (_, i) => input.dense[i] ?? -1);
  const at = Array.from({ length: n }, (_, i) => input.at[i] ?? 0);
  const usage = Array.from(
    { length: n },
    (_, i) => input.usage?.[i] ?? 0,
  );
  const fused = fusedScores(lexical, dense, mode);
  const survivors: FusedHit[] = [];
  for (let i = 0; i < n; i++) {
    if (
      !passesGate(
        { lexical: lexical[i], dense: dense[i] },
        input.model,
        input.floorOverride,
        mode,
      )
    ) continue;
    survivors.push({
      index: i,
      fused: fused[i] ?? 0,
      score: rerankScore(fused[i] ?? 0, at[i], now, usage[i]),
      lexical: lexical[i],
      dense: dense[i],
    });
  }
  survivors.sort((a, b) => b.score - a.score);
  if (input.diversify && input.vectors && survivors.length > 1) {
    const order = mmrOrder(
      survivors.map((s) => s.score),
      survivors.map((s) => input.vectors![s.index] ?? new Int8Array(0)),
      Math.min(k, survivors.length),
      0.7,
    );
    return order.map((o) => survivors[o]);
  }
  return survivors.slice(0, k);
}

/** Dedup scored hits by content id, keeping the better score. Used when
 *  the same chunk is reachable through more than one mode or collection. */
export function dedupScored<T extends { id: string; score: number }>(
  hits: T[],
): T[] {
  const best = new Map<string, T>();
  for (const hit of hits) {
    const prev = best.get(hit.id);
    if (!prev || hit.score > prev.score) best.set(hit.id, hit);
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}

// Re-exported for callers that fuse raw rankings themselves.
export { rankOf, rrf };
