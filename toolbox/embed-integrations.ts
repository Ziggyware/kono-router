// Highest-value embedding integrations beyond search: classify/route,
// cluster, dedupe, outliers, drift, coverage, rank, diverse (MMR) packing.
// Pure math over vectors so it is unit-testable without an embedder; the
// tool embeds via the shared chain (remote -> local neural -> hash-384).
// Full catalogue: docs/embeddings-100-integrations.md
import { embedTexts } from "./vector.ts";
import type { Json, ToolSpec } from "./types.ts";

export type Vec = ArrayLike<number>;
export function cosine(a: Vec, b: Vec): number {
  if (a.length !== b.length || a.length === 0) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}
const centroid = (vs: Vec[]): number[] => {
  const d = vs[0]?.length ?? 0, out = new Array(d).fill(0);
  for (const v of vs) for (let i = 0; i < d; i++) out[i] += v[i] / vs.length;
  return out;
};
export function classifyVec(v: Vec, labels: { label: string; vec: Vec }[]) {
  return labels.map((l) => ({ label: l.label, score: +cosine(v, l.vec).toFixed(4) }))
    .sort((a, b) => b.score - a.score);
}
export function clusterVecs(vs: Vec[], threshold = 0.7): number[][] {
  const used = new Set<number>(), clusters: number[][] = [];
  for (let i = 0; i < vs.length; i++) {
    if (used.has(i)) continue;
    const c = [i]; used.add(i);
    for (let j = i + 1; j < vs.length; j++) {
      if (!used.has(j) && cosine(vs[i], vs[j]) >= threshold) { c.push(j); used.add(j); }
    }
    clusters.push(c);
  }
  return clusters;
}
export function dedupeVecs(vs: Vec[], threshold = 0.92) {
  const keep: number[] = [], dupes: { index: number; of: number; score: number }[] = [];
  vs.forEach((v, i) => {
    const hit = keep.find((k) => cosine(v, vs[k]) >= threshold);
    if (hit === undefined) keep.push(i);
    else dupes.push({ index: i, of: hit, score: +cosine(v, vs[hit]).toFixed(4) });
  });
  return { keep, dupes };
}
export function outlierScores(vs: Vec[]) {
  if (vs.length < 2) return vs.map((_, i) => ({ index: i, score: 0 }));
  const c = centroid(vs);
  return vs.map((v, i) => ({ index: i, score: +(1 - cosine(v, c)).toFixed(4) }))
    .sort((a, b) => b.score - a.score);
}
export const driftScore = (a: Vec[], b: Vec[]) =>
  a.length && b.length ? +(1 - cosine(centroid(a), centroid(b))).toFixed(4) : null;
export function coverageScores(reqs: Vec[], docs: Vec[]) {
  return reqs.map((r, i) => ({
    index: i,
    best: docs.length ? +Math.max(...docs.map((d) => cosine(r, d))).toFixed(4) : -1,
  }));
}
export function mmrSelect(query: Vec, vs: Vec[], k: number, lambda = 0.7): number[] {
  const picked: number[] = [], rest = new Set(vs.map((_, i) => i));
  while (picked.length < Math.min(k, vs.length)) {
    let best = -1, bestScore = -Infinity;
    for (const i of rest) {
      const rel = cosine(query, vs[i]);
      const red = picked.length ? Math.max(...picked.map((p) => cosine(vs[i], vs[p]))) : 0;
      const s = lambda * rel - (1 - lambda) * red;
      if (s > bestScore) { bestScore = s; best = i; }
    }
    picked.push(best); rest.delete(best);
  }
  return picked;
}

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v == null ? [] : [v]).map(String).filter((s) => s.trim()).slice(0, 128);

export const embedIntegrationTools: ToolSpec[] = [{
  name: "embeddings_insights", parallelizable: true, kind: "rag",
  aliases: ["semantic_insights", "embedding_insights"],
  description:
    "Use embeddings beyond search: classify/route text against labels, cluster, dedupe near-duplicates, find outliers, measure drift between two sets, check requirement coverage against docs, rank candidates for a query, or diverse-pack context (MMR). Bounded, empty texts skipped, model reported; thresholds are embedder-dependent.",
  parameters: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["classify", "cluster", "dedupe", "outliers", "drift", "coverage", "rank", "diverse"], default: "cluster" },
      texts: { type: "array", items: { type: "string" } },
      labels: { type: "array", items: { type: "string" }, description: "classify: label descriptions." },
      other: { type: "array", items: { type: "string" }, description: "drift: second set; coverage: documents." },
      query: { type: "string", description: "rank/diverse query." },
      threshold: { type: "number", minimum: -1, maximum: 1 },
      limit: { type: "integer", minimum: 1, maximum: 128, default: 20 },
    },
    required: ["texts"], additionalProperties: false,
  },
  run: async (args) => {
    const texts = list(args.texts), labels = list(args.labels), other = list(args.other);
    const query = typeof args.query === "string" && args.query.trim() ? [args.query] : [];
    if (!texts.length) throw new Error("texts is empty (empty documents are not embedded)");
    const all = [...texts, ...labels, ...other, ...query];
    const { vectors, model } = await embedTexts(all);
    const T = vectors.slice(0, texts.length);
    const L = vectors.slice(texts.length, texts.length + labels.length);
    const O = vectors.slice(texts.length + labels.length, texts.length + labels.length + other.length);
    const Q = vectors[all.length - 1];
    const mode = String(args.mode ?? "cluster");
    const thr = typeof args.threshold === "number" ? args.threshold : undefined;
    const limit = Math.min(128, Math.max(1, Number(args.limit ?? 20)));
    let result: unknown;
    if (mode === "classify") {
      if (!labels.length) throw new Error("classify needs labels");
      result = texts.map((t, i) => ({ index: i, text: t.slice(0, 120), labels: classifyVec(T[i], labels.map((label, j) => ({ label, vec: L[j] }))) }));
    } else if (mode === "cluster") result = clusterVecs(T, thr ?? 0.7).map((c) => ({ size: c.length, indexes: c }));
    else if (mode === "dedupe") result = dedupeVecs(T, thr ?? 0.92);
    else if (mode === "outliers") result = outlierScores(T).slice(0, limit);
    else if (mode === "drift") result = { drift: driftScore(T, O), a: texts.length, b: other.length };
    else if (mode === "coverage") result = coverageScores(T, O);
    else if (mode === "rank" || mode === "diverse") {
      if (!query.length) throw new Error(`${mode} needs query`);
      result = mode === "rank"
        ? T.map((v, i) => ({ index: i, score: +cosine(Q, v).toFixed(4) })).sort((a, b) => b.score - a.score).slice(0, limit)
        : mmrSelect(Q, T, limit).map((index) => ({ index, score: +cosine(Q, T[index]).toFixed(4) }));
    } else throw new Error(`unknown mode ${mode}`);
    return { mode, model, dims: vectors[0]?.length ?? 0, count: texts.length, result } as unknown as Json;
  },
}];
