/** Gitignored .code-index/ cache: index.json + Int8 vectors.bin + BM25 postings; auto-rebuilds when stale. */
import { join } from "node:path";
import { CACHE_DIR, computeFingerprint, sourceMapFromCollected, type BuildOutput } from "./build.ts";
import { assembleIncremental } from "./incremental.ts";
import { collectRepo } from "./collect.ts";
import { buildEmbeddings, dequantizeVectors, DIM, quantizeVectors, type EmbeddingsIndex } from "./embeddings.ts";
import type { CodeIndexData, EmbeddingMeta } from "./types.ts";

export { CACHE_DIR };

interface CachePayload {
  index: CodeIndexData;
  embeddings: EmbeddingMeta;
  postings: Array<[string, number[]]>;
  vectorsHash: string;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const input = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(input).set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function saveCache(root: string, build: BuildOutput, emb: EmbeddingsIndex): Promise<void> {
  const dir = join(root, CACHE_DIR);
  await Deno.mkdir(dir, { recursive: true });
  const vectors = quantizeVectors(emb.vectors);
  const payload: CachePayload = {
    index: build.data,
    embeddings: emb.meta,
    postings: [...emb.postings.entries()],
    vectorsHash: await sha256Hex(vectors),
  };
  // Write data first and its manifest last; readers reject torn or interleaved generations by hash.
  await Deno.writeFile(join(dir, "vectors.bin"), vectors);
  await Deno.writeTextFile(join(dir, "index.json"), JSON.stringify(payload));
}

export async function tryLoadCache(root: string, fingerprint: string, sources: BuildOutput["sources"]): Promise<EmbeddingsIndex | null> {
  try {
    const dir = join(root, CACHE_DIR);
    const [json, bin] = await Promise.all([
      Deno.readTextFile(join(dir, "index.json")),
      Deno.readFile(join(dir, "vectors.bin")),
    ]);
    const parsed = JSON.parse(json) as CachePayload;
    if (!parsed || !parsed.index || parsed.index.version !== 1 || parsed.index.fingerprint !== fingerprint) return null;
    const meta = parsed.embeddings;
    if (!meta || meta.dim !== DIM || !Array.isArray(meta.docs) ||
      !Array.isArray(meta.docLengths) || meta.docLengths.length !== meta.docs.length ||
      !meta.docs.every((doc) => typeof doc === "string") ||
      !meta.docLengths.every((length) => Number.isFinite(length) && length >= 0) ||
      !Number.isSafeInteger(meta.totalDocs) || meta.totalDocs !== meta.docs.length ||
      !Number.isFinite(meta.avgDocLength) || !meta.df || typeof meta.df !== "object" ||
      !Object.values(meta.df).every((count) => Number.isSafeInteger(count) && count >= 0 && count <= meta.totalDocs) ||
      !Array.isArray(parsed.postings) || !parsed.postings.every((entry) => Array.isArray(entry) && typeof entry[0] === "string" &&
        Array.isArray(entry[1]) && entry[1].every((id) => Number.isSafeInteger(id) && id >= 0 && id < meta.totalDocs)) ||
      !/^[a-f0-9]{64}$/.test(parsed.vectorsHash ?? "") ||
      await sha256Hex(bin) !== parsed.vectorsHash) return null;
    const vectorLength = meta.docs.length * meta.dim;
    if (!Number.isSafeInteger(vectorLength)) return null;
    const vectors = dequantizeVectors(bin);
    if (vectors.length !== vectorLength) return null;
    return {
      meta: parsed.embeddings,
      vectors,
      idf: new Map(Object.entries(parsed.embeddings.df).map(([k, n]) => [k, Math.log(1 + (parsed.embeddings.totalDocs - n + 0.5) / (n + 0.5))])),
      postings: new Map(parsed.postings),
      data: parsed.index,
      sources,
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

const lastEngineByRoot = new Map<string, { engine: LoadedEngine; cacheStamp: string }>();
const engineLoadsInFlight = new Map<string, Promise<LoadedEngine>>();

async function cacheStamp(root: string): Promise<string | null> {
  try {
    const dir = join(root, CACHE_DIR);
    const [index, vectors] = await Promise.all([
      Deno.stat(join(dir, "index.json")),
      Deno.stat(join(dir, "vectors.bin")),
    ]);
    return `${index.mtime?.getTime() ?? 0}:${index.size}:${vectors.mtime?.getTime() ?? 0}:${vectors.size}`;
  } catch {
    return null;
  }
}

export function loadEngine(
  root: string,
  opts: { rebuild?: boolean; persist?: boolean } = {},
): Promise<LoadedEngine> {
  const flightKey = `${root}\0${opts.rebuild ? "rebuild" : "cached"}\0${opts.persist === false ? "readonly" : "persist"}`;
  const inFlight = engineLoadsInFlight.get(flightKey);
  if (inFlight) return inFlight;
  const load = loadEngineOnce(root, opts).finally(() => {
    if (engineLoadsInFlight.get(flightKey) === load) {
      engineLoadsInFlight.delete(flightKey);
    }
  });
  engineLoadsInFlight.set(flightKey, load);
  return load;
}

async function loadEngineOnce(
  root: string,
  opts: { rebuild?: boolean; persist?: boolean },
): Promise<LoadedEngine> {
  // Hash current source bytes first: a fresh cache avoids TypeScript AST parsing and embedding work.
  const collected = await collectRepo(root);
  const fingerprint = computeFingerprint(collected.files, collected.uiLoadOrder, collected.openapiHash);
  const sources = sourceMapFromCollected(collected.files);
  if (!opts.rebuild) {
    const last = lastEngineByRoot.get(root);
    // Stale-while-revalidate (user Dec 14: code_overview took 40s after
    // a deploy): a fingerprint change never blocks the caller on a
    // full AST rebuild — serve the last engine, rebuild in background.
    if (last && last.engine.data.fingerprint !== fingerprint) {
      void loadEngine(root, { rebuild: true }).catch(() => undefined);
      return { ...last.engine, sources, fromCache: true };
    }
    if (last?.engine.data.fingerprint === fingerprint && await cacheStamp(root) === last.cacheStamp) {
      last.engine.data.commit = collected.commit;
      return { ...last.engine, sources, fromCache: true };
    }
    const cached = await tryLoadCache(root, fingerprint, sources);
    if (cached) {
      cached.data.commit = collected.commit;
      const engine = { data: cached.data, emb: cached, sources, fromCache: true };
      const stamp = await cacheStamp(root);
      if (stamp) lastEngineByRoot.set(root, { engine, cacheStamp: stamp });
      return engine;
    }
  }
  // Incremental: unchanged files reuse cached ASTs (byte-identical output).
  const { build } = await assembleIncremental(root, collected, {
    persist: opts.persist !== false,
  });
  const emb = buildEmbeddings(build.data, sources);
  // A read-only deployment can still serve a correct live build; persistence is only an optimization.
  if (opts.persist !== false) {
    await saveCache(root, build, emb).catch(() => undefined);
  }
  const engine = { data: build.data, emb, sources, fromCache: false };
  const stamp = opts.persist === false ? null : await cacheStamp(root);
  if (stamp) lastEngineByRoot.set(root, { engine, cacheStamp: stamp });
  return engine;
}
