/** Gitignored .code-index/ cache: index.json + Int8 vectors.bin + BM25 postings; auto-rebuilds when stale. */
import { join } from "node:path";
import { buildIndexFromDisk, type BuildOutput } from "./build.ts";
import { buildEmbeddings, dequantizeVectors, quantizeVectors, type EmbeddingsIndex } from "./embeddings.ts";
import type { CodeIndexData, EmbeddingMeta } from "./types.ts";

export const CACHE_DIR = ".code-index";

interface CachePayload {
  index: CodeIndexData;
  embeddings: EmbeddingMeta;
  postings: Array<[string, number[]]>;
}

export async function saveCache(root: string, build: BuildOutput, emb: EmbeddingsIndex): Promise<void> {
  const dir = join(root, CACHE_DIR);
  await Deno.mkdir(dir, { recursive: true });
  const payload: CachePayload = {
    index: build.data,
    embeddings: emb.meta,
    postings: [...emb.postings.entries()],
  };
  await Promise.all([
    Deno.writeTextFile(join(dir, "index.json"), JSON.stringify(payload)),
    Deno.writeFile(join(dir, "vectors.bin"), quantizeVectors(emb.vectors)),
  ]);
}

export async function tryLoadCache(root: string, fingerprint: string, build: BuildOutput): Promise<EmbeddingsIndex | null> {
  try {
    const dir = join(root, CACHE_DIR);
    const [json, bin] = await Promise.all([
      Deno.readTextFile(join(dir, "index.json")),
      Deno.readFile(join(dir, "vectors.bin")),
    ]);
    const parsed = JSON.parse(json) as CachePayload;
    if (parsed.index.fingerprint !== fingerprint) return null;
    const vectors = dequantizeVectors(bin);
    if (vectors.length !== parsed.embeddings.docs.length * parsed.embeddings.dim) return null;
    return {
      meta: parsed.embeddings,
      vectors,
      idf: new Map(Object.entries(parsed.embeddings.df).map(([k, n]) => [k, Math.log(1 + (parsed.embeddings.totalDocs - n + 0.5) / (n + 0.5))])),
      postings: new Map(parsed.postings),
      data: parsed.index,
      sources: build.sources,
    };
  } catch {
    return null;
  }
}

export interface LoadedEngine {
  data: CodeIndexData;
  emb: EmbeddingsIndex;
  sources: BuildOutput["sources"];
  fromCache: boolean;
}

export async function loadEngine(root: string, opts: { rebuild?: boolean } = {}): Promise<LoadedEngine> {
  const build = await buildIndexFromDisk(root);
  if (!opts.rebuild) {
    const cached = await tryLoadCache(root, build.data.fingerprint, build);
    if (cached) return { data: cached.data, emb: cached, sources: build.sources, fromCache: true };
  }
  const emb = buildEmbeddings(build.data, build.sources);
  await saveCache(root, build, emb);
  return { data: build.data, emb, sources: build.sources, fromCache: false };
}
