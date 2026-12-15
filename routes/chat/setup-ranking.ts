import { modelSimilarity } from "../../math.ts";
import type { ScoredCandidate } from "../../types.ts";

/**
 * Put exact model-name matches first, then near matches, then the rest.
 *
 * Provider-qualified ids (for example, company/model-name) are aliases for
 * their model name in the chat picker. Keeping every exact-name endpoint
 * first lets a failed request fall through to another provider serving the
 * same model before trying a merely similar model.
 */
export function reorderRankedCandidates(
  ranked: ScoredCandidate[],
  reqModelLower: string,
  keyAccess: Set<string> = new Set(),
): { ranked: ScoredCandidate[]; nearMatches: number } {
  const isVirtualModel = reqModelLower.startsWith("free:") || reqModelLower.startsWith("kono-image");
  let nearMatches = 0;
  if (!isVirtualModel && ranked.length > 1) {
    const modelName = (id: string) => id.toLowerCase().split("/").filter(Boolean).at(-1) ?? id.toLowerCase();
    const requestedName = modelName(reqModelLower);
    const scored = ranked.map((cand, i) => ({
      cand,
      i,
      exactName: modelName(cand.modelId) === requestedName,
      sim: Math.max(
        modelSimilarity(reqModelLower, cand.modelId.toLowerCase()),
        modelSimilarity(reqModelLower, cand.tupleId.toLowerCase()),
        modelSimilarity(requestedName, modelName(cand.modelId)),
      ),
    }));
    // Paid/key-access endpoints lead within each match tier.
    const keyTier = (x: { cand: ScoredCandidate }) => keyAccess.has(x.cand.providerId) ? 0 : 1;
    const exact = scored.filter((x) => x.exactName)
      .sort((a, b) => keyTier(a) - keyTier(b) || a.i - b.i).map((x) => x.cand);
    const near = scored.filter((x) => !x.exactName && x.sim >= 0.30)
      .sort((a, b) => keyTier(a) - keyTier(b) || b.sim - a.sim || a.i - b.i)
      .map((x) => x.cand);
    const rest = scored.filter((x) => !x.exactName && x.sim < 0.30).map((x) => x.cand);
    nearMatches = exact.length + near.length;
    ranked = [...exact, ...near, ...rest];
  }
  return { ranked, nearMatches };
}
