const assert = (c: unknown, m = "assert") => { if (!c) throw new Error(m); };
const assertEquals = (a: unknown, b: unknown) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} != ${JSON.stringify(b)}`);
};
import {
  analogyVec, aspectCover, bridgeItems, budgetPack, calibrateThreshold,
  changePoints, clusterRepresentatives, cohesionStats, contradictionPairs,
  densityMap, EMBED_USE_MODES, embedUseTools, hubScores, isolationScores,
  knnVote, labelAudit, medoidSummary, multiAspectRank, noveltyScores,
  paraphrasePairs, queryExpansion, segmentBoundaries, semanticCacheMatch,
} from "../toolbox/embed-uses.ts";

const a = [1, 0], b = [0.99, 0.01], c = [0, 1], d = [0.01, 0.99];

Deno.test("embed uses: analogy, medoid, segment, change points", () => {
  // king - man + woman style: [1,0]-[0,1]+[0,1] = [1,0]
  assertEquals(analogyVec(a, c, c, [c, b])[0].index, 1);
  assertEquals(medoidSummary([a, b, c], 1)[0].index, 1);
  assertEquals(segmentBoundaries([a, b, c, d], 0.35).map((x) => x.after), [1]);
  assert(changePoints([a, b, a, c, d, c], 2)[0].shift > 0.5);
});

Deno.test("embed uses: knn vote, contradiction, paraphrase", () => {
  const vote = knnVote([a], [b, c, d], ["x", "y", "y"], 2);
  assertEquals(vote[0].label, "x");
  const contra = contradictionPairs(["feature enabled", "feature not enabled", "other"], [a, b, c], 0.9);
  assertEquals(contra.length, 1);
  assert(paraphrasePairs([a, [0.8, 0.6], c], 0.7, 0.97).length >= 1);
});

Deno.test("embed uses: bridges, hubs, isolation, density, cohesion", () => {
  const vs = [a, b, c, d, [0.707, 0.707]];
  assert(bridgeItems(vs, 0.9).length === 5);
  assert(hubScores(vs)[0].count >= 1);
  assertEquals(isolationScores([a, b, c])[0].index, 2);
  assertEquals(densityMap([a, b, c], 0.9)[0].neighbors, 1);
  const stats = cohesionStats([a, b, c]);
  assertEquals(stats.pairs, 3);
  assert((stats.max ?? 0) > 0.99);
});

Deno.test("embed uses: expansion, multi-aspect, cover, budget", () => {
  assertEquals(queryExpansion(a, [a, [0.8, 0.6], c], 2)[0].index, 1);
  assertEquals(multiAspectRank([a, c], [[0.707, 0.707], a])[0].index, 0);
  const cover = aspectCover([a, c], [a, c, [0.707, 0.707]], 2);
  assertEquals(cover.picked.length, 2);
  const pack = budgetPack(a, [b, c], [10, 10], 10);
  assertEquals(pack.picked.map((x) => x.index), [0]);
  assert(pack.usedChars <= 10);
});

Deno.test("embed uses: representatives, label audit, novelty, calibrate, cache", () => {
  const reps = clusterRepresentatives([a, b, c, d], 0.9);
  assertEquals(reps.map((x) => x.size), [2, 2]);
  const suspects = labelAudit([a, b, c], ["x", "x", "x"]);
  assert(Array.isArray(suspects));
  assertEquals(labelAudit([a, b, c, d], ["x", "x", "y", "x"]).map((x) => x.index), [3]);
  assertEquals(noveltyScores([a, c], [b])[0].index, 1);
  const cal = calibrateThreshold([a, b, c, d]);
  assert(cal.threshold !== null && cal.gap > 0.5);
  assert(semanticCacheMatch(a, [c, b], 0.95).hit);
  assert(!semanticCacheMatch(a, [c], 0.95).hit);
});

Deno.test("embeddings_uses tool shape: 21 modes", () => {
  assertEquals(embedUseTools[0].name, "embeddings_uses");
  assertEquals(EMBED_USE_MODES.length, 21);
  assertEquals(new Set(EMBED_USE_MODES).size, 21);
});
