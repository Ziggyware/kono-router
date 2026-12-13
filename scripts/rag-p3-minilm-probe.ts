// Probe: can this sandbox load MiniLM (neuralEmbed) at all, and what are
// the measured dense cosines? Run once; never part of the suite.
import { neuralEmbed } from "../toolbox/neural-embed.ts";
import { embedTexts } from "../toolbox/vector.ts";

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

const t0 = Date.now();
const neural = await neuralEmbed([
  "the tool call timed out after five seconds",
  "the tool call ran out of time and failed",
  "quantum banana orbital mechanics",
  "how to bake sourdough bread",
]);
console.log(`neuralEmbed: ${neural ? `OK model=${neural.model} dims=${neural.vectors[0].length}` : "NULL (unavailable)"} in ${Date.now() - t0}ms`);
if (neural) {
  const [a, b, c, d] = neural.vectors;
  console.log(`paraphrase cosine (timeout pair): ${cosine(a, b).toFixed(4)}`);
  console.log(`unrelated cosine (timeout vs banana): ${cosine(a, c).toFixed(4)}`);
  console.log(`unrelated cosine (timeout vs bread): ${cosine(a, d).toFixed(4)}`);
  console.log(`unrelated cosine (banana vs bread): ${cosine(c, d).toFixed(4)}`);
}
const t1 = Date.now();
const chain = await embedTexts(["the tool call timed out after five seconds"]);
console.log(`embedTexts chain: model=${chain.model} dims=${chain.vectors[0].length} in ${Date.now() - t1}ms`);
