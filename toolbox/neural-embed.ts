// Real neural embeddings executed locally at runtime: a small ONNX
// sentence-transformer (default Xenova/all-MiniLM-L6-v2, 384 dims,
// ~23 MB quantized) downloaded once from the Hugging Face hub into a
// filesystem cache and run in-process via @huggingface/transformers
// (ONNX Runtime WASM under Deno). Loaded lazily on first use; any
// failure (offline, read-only FS, unsupported runtime) degrades to
// null so callers fall back to the keyless hash-384 embedder.
//
// Env knobs (read per call so runtime settings can adjust them):
//   KONO_EMBED_LOCAL=0            disable the local neural embedder
//   KONO_EMBED_LOCAL_MODEL        HF feature-extraction model id
//                                 (default Xenova/all-MiniLM-L6-v2)
//   KONO_EMBED_CACHE_DIR          model cache directory
//                                 (default <repo>/.cache/transformers)
//   KONO_EMBED_LOCAL_TIMEOUT_MS   first-load budget (default 60000)
import { fileURLToPath } from "node:url";

type Extractor = (texts: string[], opts: { pooling: string; normalize: boolean }) => Promise<{ data: Float32Array; dims: number[] }>;

let extractorPromise: Promise<Extractor | null> | null = null;
let extractorKey = "";
let warned = false;

export function neuralEmbedEnabled(): boolean {
  return Deno.env.get("KONO_EMBED_LOCAL") !== "0";
}

export function neuralEmbedModelId(): string {
  return Deno.env.get("KONO_EMBED_LOCAL_MODEL")?.trim() || "Xenova/all-MiniLM-L6-v2";
}

export function neuralEmbedCacheDir(): string {
  const fromEnv = Deno.env.get("KONO_EMBED_CACHE_DIR")?.trim();
  if (fromEnv) return fromEnv;
  return fileURLToPath(new URL("../../../.cache/transformers/", import.meta.url));
}

async function loadExtractor(model: string, dir: string): Promise<Extractor | null> {
  const timeoutMs = Math.max(1000, Number(Deno.env.get("KONO_EMBED_LOCAL_TIMEOUT_MS")) || 60_000);
  const work = (async () => {
    const mod = await import("@huggingface/transformers");
    const env = (mod as unknown as { env: Record<string, unknown> }).env;
    // Deno's Cache Storage integration in transformers.js is broken
    // (cache.match throws on stored entries); the filesystem cache
    // path is reliable and persists the ~23 MB model between runs.
    env.useBrowserCache = false;
    env.useFSCache = true;
    env.allowLocalModels = false;
    env.cacheDir = dir;
    const pipeline = (mod as unknown as {
      pipeline: (task: string, model: string, opts: Record<string, unknown>) => Promise<Extractor>;
    }).pipeline;
    return await pipeline("feature-extraction", model, { dtype: "q8" });
  })();
  return await Promise.race([
    work,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
  ]);
}

function getExtractor(): Promise<Extractor | null> {
  const model = neuralEmbedModelId();
  const dir = neuralEmbedCacheDir();
  const key = `${model}\0${dir}`;
  if (!extractorPromise || extractorKey !== key) {
    extractorKey = key;
    extractorPromise = loadExtractor(model, dir).catch((e) => {
      if (!warned) {
        warned = true;
        console.warn(`neural embedder unavailable (${String((e as Error)?.message ?? e).split("\n")[0]}); falling back to hash-384`);
      }
      return null;
    });
  }
  return extractorPromise;
}

/** Embed texts with the local neural model, or null when disabled,
 *  unavailable, or the first load exceeded its budget. A failed load
 *  is memoised for that model/cache configuration (one warning, no
 *  retry loop); changing either setting loads the new configuration. */
/** Boot prewarm (60-second rule): start the model download/load in the
 *  background at process start so the first RAG request never eats the
 *  first-load budget. Fire-and-forget; failure memoises to hash-384. */
export function prewarmNeuralEmbed(): void {
  if (!neuralEmbedEnabled()) return;
  void getExtractor().catch(() => null);
}

export async function neuralEmbed(texts: string[]): Promise<{ vectors: Float32Array[]; model: string } | null> {
  if (!neuralEmbedEnabled() || texts.length === 0) return null;
  const extractor = await getExtractor();
  if (!extractor) return null;
  try {
    const out = await extractor(texts, { pooling: "mean", normalize: true });
    const dims = out.dims[1] ?? 0;
    if (!dims || out.data.length !== texts.length * dims) return null;
    const vectors: Float32Array[] = [];
    for (let i = 0; i < texts.length; i++) vectors.push(out.data.slice(i * dims, (i + 1) * dims));
    return { vectors, model: neuralEmbedModelId() };
  } catch (e) {
    if (!warned) {
      warned = true;
      console.warn(`neural embed failed (${String((e as Error)?.message ?? e).split("\n")[0]}); falling back to hash-384`);
    }
    extractorPromise = Promise.resolve(null);
    return null;
  }
}
