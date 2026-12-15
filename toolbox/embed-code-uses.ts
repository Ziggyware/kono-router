// Embedding uses for code editing/generation research workflows: clone and
// refactor candidates, test selection, bug localization, comment/code
// mismatch, schema mapping, dead-code and stale-doc candidates, reviewer and
// ownership inference, security-pattern matching, completion context packing.
// Pure vector math; the tool embeds via the shared chain. Heuristic signals
// for a model/human to verify, never proof on their own.
import { clusterVecs, cosine, type Vec } from "./embed-integrations.ts";
import { budgetPack, isolationScores, paraphrasePairs } from "./embed-uses.ts";
import { embedTexts } from "./vector.ts";
import type { Json, ToolSpec } from "./types.ts";

const r4 = (n: number) => +n.toFixed(4);

// Rank candidates for a query, keeping only plausible matches.
export function rankThreshold(query: Vec, vs: Vec[], threshold = 0.3, k = 20) {
  return vs.map((v, index) => ({ index, score: r4(cosine(query, v)) }))
    .filter((x) => x.score >= threshold).sort((x, y) => y.score - x.score).slice(0, k);
}
// Best target per source with margin over runner-up (schema/migration maps).
export function bestMatchMap(sources: Vec[], targets: Vec[]) {
  return sources.map((s, index) => {
    const ranked = targets.map((t, j) => ({ target: j, score: cosine(s, t) }))
      .sort((x, y) => y.score - x.score);
    const best = ranked[0], second = ranked[1];
    return {
      index, target: best?.target ?? null, score: r4(best?.score ?? -1),
      margin: r4((best?.score ?? 0) - (second?.score ?? 0)),
      confident: !!best && best.score >= 0.5 && (best.score - (second?.score ?? 0)) >= 0.05,
    };
  });
}
// Items with no good counterpart in another set (dead code, stale docs, gaps).
export function lowMatch(vs: Vec[], others: Vec[], threshold = 0.35) {
  return vs.map((v, index) => {
    const best = others.length ? Math.max(...others.map((u) => cosine(v, u))) : -1;
    return { index, best: r4(best), orphan: best < threshold };
  }).sort((x, y) => x.best - y.best);
}
// Aligned pairs that disagree (comment vs code, name vs body, doc vs impl).
export function alignedMismatch(a: Vec[], b: Vec[], threshold = 0.35) {
  return a.map((v, index) => ({ index, score: r4(cosine(v, b[index] ?? [])), mismatch: cosine(v, b[index] ?? []) < threshold }))
    .sort((x, y) => x.score - y.score);
}
// Refactor groups: clusters worth extracting/generalizing together.
export function refactorGroups(vs: Vec[], threshold = 0.75) {
  return clusterVecs(vs, threshold).filter((c) => c.length > 1)
    .map((members) => ({ size: members.length, members }))
    .sort((x, y) => y.size - x.size);
}

export const EMBED_CODE_MODES = [
  "clone_candidates", "refactor_groups", "test_select", "bug_localize",
  "comment_mismatch", "dead_code_candidates", "stale_docs", "doc_gaps",
  "schema_map", "rename_suggest", "import_suggest", "type_match",
  "security_pattern", "reviewer_suggest", "ownership_infer",
  "completion_context", "naming_outliers", "todo_prioritize",
] as const;

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v == null ? [] : [v]).map(String).filter((s) => s.trim()).slice(0, 128);

export const embedCodeUseTools: ToolSpec[] = [{
  name: "embeddings_code_uses", parallelizable: true, kind: "rag",
  aliases: ["code_embeddings", "semantic_code"],
  description:
    "Embedding uses for code editing/generation: clone_candidates/refactor_groups/naming_outliers over texts; test_select/bug_localize/import_suggest/type_match/security_pattern/reviewer_suggest/ownership_infer/todo_prioritize rank texts for query; comment_mismatch compares texts[i] vs other[i]; dead_code_candidates/stale_docs/doc_gaps find texts with no match in other; schema_map/rename_suggest map texts to best other with margin/confidence; completion_context budget-packs texts for query (limit=char budget). Heuristic signals, verify before editing.",
  parameters: {
    type: "object",
    properties: {
      mode: { type: "string", enum: [...EMBED_CODE_MODES], default: "clone_candidates" },
      texts: { type: "array", items: { type: "string" } },
      other: { type: "array", items: { type: "string" } },
      query: { type: "string" },
      threshold: { type: "number", minimum: -1, maximum: 1 },
      limit: { type: "integer", minimum: 1, maximum: 100000, default: 20 },
    },
    required: ["texts"], additionalProperties: false,
  },
  run: async (args) => {
    const texts = list(args.texts), other = list(args.other);
    const query = typeof args.query === "string" && args.query.trim() ? [args.query] : [];
    if (!texts.length) throw new Error("texts is empty (empty documents are not embedded)");
    const { vectors, model } = await embedTexts([...texts, ...other, ...query]);
    const T = vectors.slice(0, texts.length);
    const O = vectors.slice(texts.length, texts.length + other.length);
    const Q = vectors[vectors.length - 1];
    const mode = String(args.mode ?? "clone_candidates");
    const thr = typeof args.threshold === "number" ? args.threshold : undefined;
    const limit = Math.min(100000, Math.max(1, Number(args.limit ?? 20)));
    const top = Math.min(128, limit);
    const needQuery = () => { if (!query.length) throw new Error(`${mode} needs query`); };
    const needOther = () => { if (!other.length) throw new Error(`${mode} needs other`); };
    let result: unknown;
    switch (mode) {
      case "clone_candidates": result = paraphrasePairs(T, thr ?? 0.85, 1.01).slice(0, top); break;
      case "refactor_groups": result = refactorGroups(T, thr); break;
      case "naming_outliers": result = isolationScores(T).slice(0, top); break;
      case "test_select": case "bug_localize": case "import_suggest": case "type_match":
      case "security_pattern": case "reviewer_suggest": case "ownership_infer": case "todo_prioritize":
        needQuery(); result = rankThreshold(Q, T, thr, top); break;
      case "comment_mismatch":
        needOther();
        if (other.length !== texts.length) throw new Error("comment_mismatch needs other aligned to texts");
        result = alignedMismatch(T, O, thr); break;
      case "dead_code_candidates": case "stale_docs": case "doc_gaps":
        needOther(); result = lowMatch(T, O, thr).slice(0, top); break;
      case "schema_map": case "rename_suggest":
        needOther(); result = bestMatchMap(T, O); break;
      case "completion_context":
        needQuery(); result = budgetPack(Q, T, texts.map((t) => t.length), limit); break;
      default: throw new Error(`unknown mode ${mode}`);
    }
    return { mode, model, dims: vectors[0]?.length ?? 0, count: texts.length, result } as unknown as Json;
  },
}];
