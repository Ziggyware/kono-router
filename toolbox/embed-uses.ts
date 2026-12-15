// Twenty additional embedding uses beyond search and embeddings_insights.
// Pure vector math (unit-testable without an embedder); the tool embeds via
// the shared chain (remote -> local neural -> hash-384). Catalogue entries
// 101-120 in docs/embeddings-100-integrations.md.
import { clusterVecs, cosine, type Vec } from "./embed-integrations.ts";
import { embedTexts } from "./vector.ts";
import type { Json, ToolSpec } from "./types.ts";

const r4 = (n: number) => +n.toFixed(4);
const centroid = (vs: Vec[]): number[] => {
  const d = vs[0]?.length ?? 0, out = new Array(d).fill(0);
  for (const v of vs) for (let i = 0; i < d; i++) out[i] += v[i] / vs.length;
  return out;
};
const pairs = (vs: Vec[]) => {
  const out: { a: number; b: number; score: number }[] = [];
  for (let i = 0; i < vs.length; i++)
    for (let j = i + 1; j < vs.length; j++) out.push({ a: i, b: j, score: r4(cosine(vs[i], vs[j])) });
  return out.sort((x, y) => y.score - x.score);
};

// 101. Analogy: a - b + c, nearest candidate wins (king-man+woman style).
export function analogyVec(a: Vec, b: Vec, c: Vec, candidates: Vec[]) {
  const target = Array.from(a, (x, i) => x - b[i] + c[i]);
  return candidates.map((v, index) => ({ index, score: r4(cosine(target, v)) }))
    .sort((x, y) => y.score - x.score);
}
// 102. Medoid summary: items closest to the set centroid (extractive summary).
export function medoidSummary(vs: Vec[], k: number) {
  if (!vs.length) return [];
  const c = centroid(vs);
  return vs.map((v, index) => ({ index, score: r4(cosine(v, c)) }))
    .sort((x, y) => y.score - x.score).slice(0, Math.max(1, k));
}
// 103. Topic segmentation: boundaries where adjacent similarity drops.
export function segmentBoundaries(vs: Vec[], threshold = 0.35) {
  const out: { after: number; score: number }[] = [];
  for (let i = 0; i + 1 < vs.length; i++) {
    const score = cosine(vs[i], vs[i + 1]);
    if (score < threshold) out.push({ after: i, score: r4(score) });
  }
  return out;
}
// 104. Change points: window-centroid shift along an ordered sequence.
export function changePoints(vs: Vec[], window = 3) {
  const w = Math.max(1, Math.min(window, Math.floor(vs.length / 2) || 1)), out = [];
  for (let i = w; i + w <= vs.length; i++) {
    const before = centroid(vs.slice(i - w, i)), after = centroid(vs.slice(i, i + w));
    out.push({ at: i, shift: r4(1 - cosine(before, after)) });
  }
  return out.sort((x, y) => y.shift - x.shift);
}
// 105. kNN vote: classify items by similarity-weighted labeled examples.
export function knnVote(items: Vec[], examples: Vec[], labels: string[], k = 5) {
  return items.map((v, index) => {
    const near = examples.map((e, j) => ({ label: labels[j] ?? "?", score: cosine(v, e) }))
      .sort((x, y) => y.score - x.score).slice(0, Math.max(1, k));
    const votes = new Map<string, number>();
    for (const n of near) votes.set(n.label, (votes.get(n.label) ?? 0) + Math.max(0, n.score));
    const ranked = [...votes].map(([label, score]) => ({ label, score: r4(score) }))
      .sort((x, y) => y.score - x.score);
    return { index, label: ranked[0]?.label ?? null, votes: ranked, neighbors: near.map((n) => ({ ...n, score: r4(n.score) })) };
  });
}
// 106. Contradiction candidates: very similar texts, opposing polarity words.
const NEG = /\b(not|no|never|none|without|fail|fails|failed|error|broken|disable[ds]?|remove[ds]?|false|invalid|reject)/i;
export function contradictionPairs(texts: string[], vs: Vec[], threshold = 0.75) {
  return pairs(vs).filter((p) => p.score >= threshold && NEG.test(texts[p.a]) !== NEG.test(texts[p.b]));
}
// 107. Paraphrase pairs: similar but not near-duplicate band.
export function paraphrasePairs(vs: Vec[], low = 0.7, high = 0.97) {
  return pairs(vs).filter((p) => p.score >= low && p.score < high);
}
// 108. Bridge items: close to two different clusters at once.
export function bridgeItems(vs: Vec[], threshold = 0.7) {
  const clusters = clusterVecs(vs, threshold).filter((c) => c.length > 1);
  if (clusters.length < 2) return [];
  const cents = clusters.map((c) => centroid(c.map((i) => vs[i])));
  return vs.map((v, index) => {
    const sims = cents.map((c) => cosine(v, c)).sort((x, y) => y - x);
    return { index, bridge: r4(Math.min(sims[0], sims[1])), best: r4(sims[0]), second: r4(sims[1]) };
  }).sort((x, y) => y.bridge - x.bridge);
}
// 109. Hubs: items appearing in many other items' top-k neighbor lists.
export function hubScores(vs: Vec[], k = 3) {
  const hits = new Array(vs.length).fill(0);
  vs.forEach((v, i) => {
    vs.map((u, j) => ({ j, s: cosine(v, u) })).filter((x) => x.j !== i)
      .sort((x, y) => y.s - x.s).slice(0, k).forEach((x) => hits[x.j]++);
  });
  return hits.map((count, index) => ({ index, count })).sort((x, y) => y.count - x.count);
}
// 110. Isolation: mean distance to k nearest neighbors (sparse regions).
export function isolationScores(vs: Vec[], k = 3) {
  return vs.map((v, index) => {
    const near = vs.filter((_, j) => j !== index).map((u) => cosine(v, u))
      .sort((x, y) => y - x).slice(0, Math.max(1, k));
    const mean = near.length ? near.reduce((s, x) => s + x, 0) / near.length : 0;
    return { index, isolation: r4(1 - mean), nearest: r4(near[0] ?? -1) };
  }).sort((x, y) => y.isolation - x.isolation);
}
// 111. Density map: neighbors within a radius, per item.
export function densityMap(vs: Vec[], radius = 0.7) {
  return vs.map((v, index) => ({
    index,
    neighbors: vs.filter((u, j) => j !== index && cosine(v, u) >= radius).length,
  })).sort((x, y) => y.neighbors - x.neighbors);
}
// 112. Cohesion stats: pairwise similarity distribution of a set.
export function cohesionStats(vs: Vec[]) {
  const s = pairs(vs).map((p) => p.score).sort((x, y) => x - y);
  if (!s.length) return { pairs: 0, mean: null, min: null, p25: null, median: null, p75: null, max: null };
  const q = (f: number) => s[Math.min(s.length - 1, Math.floor(f * s.length))];
  return {
    pairs: s.length, mean: r4(s.reduce((a, b) => a + b, 0) / s.length),
    min: s[0], p25: q(0.25), median: q(0.5), p75: q(0.75), max: s[s.length - 1],
  };
}
// 113. Query expansion: nearest candidate terms/items to expand a query with.
export function queryExpansion(query: Vec, candidates: Vec[], k = 10, ceiling = 0.98) {
  return candidates.map((v, index) => ({ index, score: r4(cosine(query, v)) }))
    .filter((x) => x.score < ceiling).sort((x, y) => y.score - x.score).slice(0, k);
}
// 114. Multi-aspect rank: must satisfy every aspect (min) and overall (mean).
export function multiAspectRank(aspects: Vec[], vs: Vec[]) {
  return vs.map((v, index) => {
    const sims = aspects.map((a) => cosine(a, v));
    return {
      index, min: r4(Math.min(...sims)),
      mean: r4(sims.reduce((s, x) => s + x, 0) / Math.max(1, sims.length)),
      aspects: sims.map(r4),
    };
  }).sort((x, y) => y.min - x.min || y.mean - x.mean);
}
// 115. Aspect cover: greedy set-cover of aspects by candidate items.
export function aspectCover(aspects: Vec[], vs: Vec[], k: number) {
  const covered = aspects.map(() => -1), picked: { index: number; gain: number }[] = [];
  const rest = new Set(vs.map((_, i) => i));
  while (picked.length < Math.min(k, vs.length) && rest.size) {
    let best = -1, bestGain = -Infinity;
    for (const i of rest) {
      let gain = 0;
      aspects.forEach((a, ai) => { gain += Math.max(0, cosine(a, vs[i]) - covered[ai]); });
      if (gain > bestGain) { bestGain = gain; best = i; }
    }
    if (best < 0 || bestGain <= 0) break;
    aspects.forEach((a, ai) => { covered[ai] = Math.max(covered[ai], cosine(a, vs[best])); });
    picked.push({ index: best, gain: r4(bestGain) }); rest.delete(best);
  }
  return { picked, aspectBest: covered.map(r4) };
}
// 116. Budget pack: relevance-per-char greedy packing under a char budget.
export function budgetPack(query: Vec, vs: Vec[], lengths: number[], budget: number) {
  const ranked = vs.map((v, index) => ({ index, score: cosine(query, v), chars: Math.max(1, lengths[index] ?? 1) }))
    .sort((x, y) => y.score / y.chars - x.score / x.chars);
  const picked = [], used = { chars: 0 };
  for (const item of ranked) {
    if (item.score <= 0 || used.chars + item.chars > budget) continue;
    picked.push({ index: item.index, score: r4(item.score), chars: item.chars });
    used.chars += item.chars;
  }
  return { picked, usedChars: used.chars, budget };
}
// 117. Cluster representatives: one medoid per cluster, with cluster size.
export function clusterRepresentatives(vs: Vec[], threshold = 0.7) {
  return clusterVecs(vs, threshold).map((members) => {
    const c = centroid(members.map((i) => vs[i]));
    const rep = members.map((i) => ({ index: i, score: cosine(vs[i], c) }))
      .sort((x, y) => y.score - x.score)[0];
    return { representative: rep.index, size: members.length, members, cohesion: r4(rep.score) };
  }).sort((x, y) => y.size - x.size);
}
// 118. Label audit: items closer to another label's centroid than their own.
export function labelAudit(vs: Vec[], labels: string[]) {
  const groups = new Map<string, number[]>();
  labels.forEach((label, i) => groups.set(label, [...(groups.get(label) ?? []), i]));
  const cents = [...groups].map(([label, idx]) => ({ label, vec: centroid(idx.map((i) => vs[i])) }));
  return vs.map((v, index) => {
    const ranked = cents.map((c) => ({ label: c.label, score: r4(cosine(v, c.vec)) }))
      .sort((x, y) => y.score - x.score);
    return { index, label: labels[index], nearest: ranked[0]?.label, suspect: ranked[0]?.label !== labels[index], ranked };
  }).filter((x) => x.suspect);
}
// 119. Novelty: distance from a known set (new-topic / unseen-input score).
export function noveltyScores(vs: Vec[], known: Vec[]) {
  return vs.map((v, index) => {
    const best = known.length ? Math.max(...known.map((u) => cosine(v, u))) : -1;
    return { index, novelty: r4(1 - best), nearestKnown: r4(best) };
  }).sort((x, y) => y.novelty - x.novelty);
}
// 120. Threshold calibration: largest gap in sorted pair scores suggests a cut.
export function calibrateThreshold(vs: Vec[]) {
  const s = pairs(vs).map((p) => p.score).sort((x, y) => x - y);
  if (s.length < 2) return { threshold: null, gap: 0, pairs: s.length };
  let at = 0, gap = -1;
  for (let i = 0; i + 1 < s.length; i++) if (s[i + 1] - s[i] > gap) { gap = s[i + 1] - s[i]; at = i; }
  return { threshold: r4((s[at] + s[at + 1]) / 2), gap: r4(gap), below: at + 1, above: s.length - at - 1, pairs: s.length };
}

// 121. Semantic cache: reuse a cached answer when a past query is near-identical.
export function semanticCacheMatch(query: Vec, cached: Vec[], threshold = 0.95) {
  const ranked = cached.map((v, index) => ({ index, score: r4(cosine(query, v)) }))
    .sort((x, y) => y.score - x.score);
  const best = ranked[0] ?? null;
  return { hit: !!best && best.score >= threshold, threshold, best, ranked: ranked.slice(0, 5) };
}

export const EMBED_USE_MODES = [
  "analogy", "medoid_summary", "segment", "change_points", "knn_vote",
  "contradiction", "paraphrase_pairs", "bridges", "hubs", "isolation",
  "density", "cohesion", "query_expansion", "multi_aspect", "aspect_cover",
  "budget_pack", "cluster_representatives", "label_audit", "novelty",
  "calibrate_threshold", "semantic_cache",
] as const;

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v == null ? [] : [v]).map(String).filter((s) => s.trim()).slice(0, 128);

export const embedUseTools: ToolSpec[] = [{
  name: "embeddings_uses", parallelizable: true, kind: "rag",
  aliases: ["embedding_uses", "semantic_uses"],
  description:
    "Twenty-one more embedding uses (researched modern patterns incl. semantic caching, kNN classification, novelty/anomaly): analogy (a-b+c over texts[0..2] vs other), medoid_summary, segment/change_points over ordered texts, knn_vote (other=examples, labels aligned to other), contradiction/paraphrase_pairs, bridges/hubs/isolation/density/cohesion, query_expansion, multi_aspect/aspect_cover (other=aspects), budget_pack (limit=char budget), cluster_representatives, label_audit (labels aligned to texts), novelty vs other, calibrate_threshold. Bounded, empty texts skipped, model reported.",
  parameters: {
    type: "object",
    properties: {
      mode: { type: "string", enum: [...EMBED_USE_MODES], default: "medoid_summary" },
      texts: { type: "array", items: { type: "string" } },
      other: { type: "array", items: { type: "string" }, description: "Candidates/examples/aspects/known set, per mode." },
      labels: { type: "array", items: { type: "string" }, description: "knn_vote: aligned to other. label_audit: aligned to texts." },
      query: { type: "string", description: "query_expansion/budget_pack query." },
      threshold: { type: "number", minimum: -1, maximum: 1 },
      limit: { type: "integer", minimum: 1, maximum: 100000, default: 20 },
    },
    required: ["texts"], additionalProperties: false,
  },
  run: async (args) => {
    const texts = list(args.texts), other = list(args.other), labels = list(args.labels);
    const query = typeof args.query === "string" && args.query.trim() ? [args.query] : [];
    if (!texts.length) throw new Error("texts is empty (empty documents are not embedded)");
    const { vectors, model } = await embedTexts([...texts, ...other, ...query]);
    const T = vectors.slice(0, texts.length);
    const O = vectors.slice(texts.length, texts.length + other.length);
    const Q = vectors[vectors.length - 1];
    const mode = String(args.mode ?? "medoid_summary");
    const thr = typeof args.threshold === "number" ? args.threshold : undefined;
    const limit = Math.min(100000, Math.max(1, Number(args.limit ?? 20)));
    const top = Math.min(128, limit);
    let result: unknown;
    switch (mode) {
      case "analogy":
        if (texts.length < 3 || !other.length) throw new Error("analogy needs texts=[a,b,c] and other=candidates");
        result = analogyVec(T[0], T[1], T[2], O).slice(0, top); break;
      case "medoid_summary": result = medoidSummary(T, top); break;
      case "segment": result = segmentBoundaries(T, thr); break;
      case "change_points": result = changePoints(T, Math.min(10, top)).slice(0, top); break;
      case "knn_vote":
        if (!other.length || labels.length !== other.length) throw new Error("knn_vote needs other=examples and labels aligned to other");
        result = knnVote(T, O, labels, Math.min(20, top)); break;
      case "contradiction": result = contradictionPairs(texts, T, thr).slice(0, top); break;
      case "paraphrase_pairs": result = paraphrasePairs(T, thr).slice(0, top); break;
      case "bridges": result = bridgeItems(T, thr).slice(0, top); break;
      case "hubs": result = hubScores(T).slice(0, top); break;
      case "isolation": result = isolationScores(T).slice(0, top); break;
      case "density": result = densityMap(T, thr).slice(0, top); break;
      case "cohesion": result = cohesionStats(T); break;
      case "query_expansion":
        if (!query.length) throw new Error("query_expansion needs query");
        result = queryExpansion(Q, T, top); break;
      case "multi_aspect":
        if (!other.length) throw new Error("multi_aspect needs other=aspects");
        result = multiAspectRank(O, T).slice(0, top); break;
      case "aspect_cover":
        if (!other.length) throw new Error("aspect_cover needs other=aspects");
        result = aspectCover(O, T, top); break;
      case "budget_pack":
        if (!query.length) throw new Error("budget_pack needs query");
        result = budgetPack(Q, T, texts.map((t) => t.length), limit); break;
      case "cluster_representatives": result = clusterRepresentatives(T, thr).slice(0, top); break;
      case "label_audit":
        if (labels.length !== texts.length) throw new Error("label_audit needs labels aligned to texts");
        result = labelAudit(T, labels); break;
      case "novelty":
        if (!other.length) throw new Error("novelty needs other=known set");
        result = noveltyScores(T, O).slice(0, top); break;
      case "calibrate_threshold": result = calibrateThreshold(T); break;
      case "semantic_cache":
        if (!query.length) throw new Error("semantic_cache needs query");
        result = semanticCacheMatch(Q, T, thr ?? 0.95); break;
      default: throw new Error(`unknown mode ${mode}`);
    }
    return { mode, model, dims: vectors[0]?.length ?? 0, count: texts.length, result } as unknown as Json;
  },
}];
