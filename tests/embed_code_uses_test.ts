const assert = (c: unknown, m = "assert") => { if (!c) throw new Error(m); };
const assertEquals = (a: unknown, b: unknown) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} != ${JSON.stringify(b)}`);
};
import {
  alignedMismatch, bestMatchMap, EMBED_CODE_MODES, embedCodeUseTools,
  lowMatch, rankThreshold, refactorGroups,
} from "../toolbox/embed-code-uses.ts";

const a = [1, 0], b = [0.99, 0.01], c = [0, 1], d = [0.01, 0.99];

Deno.test("code uses: rank, map, orphans, mismatch, groups", () => {
  assertEquals(rankThreshold(a, [c, b], 0.3)[0].index, 1);
  assertEquals(rankThreshold(a, [c], 0.3).length, 0);
  const map = bestMatchMap([a, c], [b, d]);
  assertEquals(map.map((x) => x.target), [0, 1]);
  assert(map[0].confident);
  assertEquals(lowMatch([a, c], [b], 0.35)[0].index, 1);
  assert(lowMatch([c], [b], 0.35)[0].orphan);
  const mm = alignedMismatch([a, c], [b, b], 0.35);
  assertEquals(mm[0].index, 1);
  assert(mm[0].mismatch && !mm[1].mismatch);
  assertEquals(refactorGroups([a, b, c, d], 0.9).map((g) => g.size), [2, 2]);
});

Deno.test("embeddings_code_uses tool shape: 18 modes", () => {
  assertEquals(embedCodeUseTools[0].name, "embeddings_code_uses");
  assertEquals(EMBED_CODE_MODES.length, 18);
  assertEquals(new Set(EMBED_CODE_MODES).size, 18);
});
