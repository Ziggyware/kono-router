const assert=(c:unknown,m="assert")=>{if(!c)throw new Error(m)};
const assertEquals=(a:unknown,b:unknown)=>{if(JSON.stringify(a)!==JSON.stringify(b))throw new Error(`${JSON.stringify(a)} != ${JSON.stringify(b)}`)};
import {
  classifyVec, clusterVecs, cosine, coverageScores, dedupeVecs, driftScore,
  embedIntegrationTools, mmrSelect, outlierScores,
} from "../toolbox/embed-integrations.ts";

Deno.test("embed integrations math", () => {
  const a = [1, 0], b = [0.99, 0.01], c = [0, 1];
  assert(cosine(a, b) > 0.99);
  assertEquals(classifyVec(a, [{ label: "x", vec: c }, { label: "y", vec: b }])[0].label, "y");
  assertEquals(clusterVecs([a, b, c], 0.9), [[0, 1], [2]]);
  assertEquals(dedupeVecs([a, b, c], 0.9).keep, [0, 2]);
  assertEquals(outlierScores([a, b, c])[0].index, 2);
  assert((driftScore([a], [c]) ?? 0) > 0.9);
  assert(coverageScores([a], [c, b])[0].best > 0.99);
  assertEquals(mmrSelect(a, [b, a, c], 2)[0], 1);
});

Deno.test("embeddings_insights tool registered shape", () => {
  assertEquals(embedIntegrationTools[0].name, "embeddings_insights");
});
