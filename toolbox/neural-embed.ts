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
//   KONO_EMBED_IDLE_UNLOAD_MS     unload after idle (default 60000;
//                                 0 = never). Measured Dec 13: the
//                                 transformers/ONNX runtime + model
//                                 adds ~190-260 MB RSS — on a 512 MB
//                                 host it must not stay resident idle.
//   KONO_EMBED_PREWARM=1          load at boot (default: lazy)
//   KONO_EMBED_INFER_TIMEOUT_MS   per-batch inference budget (default
//                                 30000). Inference had NO timeout: a
//                                 hung ONNX call was only abandoned by
//                                 callers' races while the zombie
//                                 session poisoned every later batch
//                                 (Dec 13 backfill hang). On timeout
//                                 the session is disposed and the next
//                                 call recreates it fresh.
import { fileURLToPath } from "node:url";
import { embedderLoadAllowed, memoryLevel } from "../engine/memory-governor.ts";

type Extractor = (texts: string[], opts: { pooling: string; normalize: boolean }) => Promise<{ data: Float32Array; dims: number[] }>;

let extractorPromise: Promise<Extractor | null> | null = null;
let extractorKey = "";
let warned = false;
let lastUsedAt = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let unloadCount = 0;
let testExtractor: Extractor | null | undefined;

export function neuralEmbedLoaded(): boolean {
  return extractorPromise !== null;
}
export function neuralEmbedUnloadCount(): number {
  return unloadCount;
}
function idleUnloadMs(): number {
  const v = Number(Deno.env.get("KONO_EMBED_IDLE_UNLOAD_MS"));
  return Number.isFinite(v) && v >= 0 ? v : 15_000; // 512MB host: ONNX resident is the elephant, unload fast
}
/** Drop the extractor so the ONNX runtime/model memory can be
 *  reclaimed. Next embed lazily reloads (model file is FS-cached). */
export function unloadNeuralEmbed(): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (testExtractor !== undefined) {
    testExtractor = undefined;
    unloadCount++;
    return;
  }
  if (!extractorPromise) return;
  const p = extractorPromise;
  extractorPromise = null;
  extractorKey = "";
  unloadCount++;
  void p.then((ex) => {
    const d = (ex as unknown as { dispose?: () => Promise<void> } | null)?.dispose;
    if (d) return d.call(ex).catch(() => {});
  }).catch(() => {});
}
function armIdleUnload(): void {
  const ms = idleUnloadMs();
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  if (ms <= 0) return;
  idleTimer = setTimeout(() => {
    if (Date.now() - lastUsedAt >= ms) unloadNeuralEmbed();
    else armIdleUnload();
  }, ms);
  // Never keep the process alive for the unload timer.
  (idleTimer as unknown as { unref?: () => void }).unref?.();
}

export function neuralEmbedEnabled(): boolean {
  return Deno.env.get("KONO_EMBED_LOCAL") !== "0";
}

export function neuralEmbedInferTimeoutMs(): number {
  const v = Number(Deno.env.get("KONO_EMBED_INFER_TIMEOUT_MS"));
  return Number.isFinite(v) && v >= 10 ? Math.floor(v) : 30_000;
}

/** Test seam: inject a fake extractor (hanging, failing, working)
 *  without downloading a model. Pass null to restore real loading. */
export function __setNeuralExtractorForTest(
  extractor: Extractor | null,
): void {
  testExtractor = extractor ?? undefined;
  extractorPromise = null;
  extractorKey = "";
}

export function neuralEmbedModelId(): string {
  return Deno.env.get("KONO_EMBED_LOCAL_MODEL")?.trim() || "Xenova/all-MiniLM-L6-v2";
}

export function neuralEmbedCacheDir(): string {
  const fromEnv = Deno.env.get("KONO_EMBED_CACHE_DIR")?.trim();
  if (fromEnv) return fromEnv;
  // toolbox/ -> repo root is ../.. from this file; ../../../ escaped
  // the repo (/.cache in the container, unwritable -> model load
  // failed -> hash degrade / re-download every idle-unload cycle).
  const dir = fileURLToPath(new URL("../../.cache/transformers/", import.meta.url));
  try {
    Deno.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return "/tmp/kono-transformers";
  }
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
  const loaded = await Promise.race([
    work,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
  ]);
  if (loaded === null) {
    // Load budget exceeded: do not memoise the timeout as a permanent
    // failure — clear the cached promise so the next call retries the
    // (FS-cached) load under a fresh budget instead of hash-384 forever.
    if (extractorKey === `${model}\0${dir}`) {
      extractorPromise = null;
      extractorKey = "";
    }
    void work.catch(() => {});
  }
  return loaded;
}

function getExtractor(): Promise<Extractor | null> {
  if (testExtractor !== undefined) return Promise.resolve(testExtractor);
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
  // Lazy by default: boot prewarm held ~190-260 MB resident on a
  // 512 MB host and OOM-restarted it (Dec 13). Opt in explicitly.
  if (!neuralEmbedEnabled()) return;
  if (Deno.env.get("KONO_EMBED_PREWARM") !== "1") return;
  void getExtractor().catch(() => null);
}

export async function neuralEmbed(texts: string[]): Promise<{ vectors: Float32Array[]; model: string } | null> {
  if (!neuralEmbedEnabled() || texts.length === 0) return null;
  // Pressure gate: never load 190-260 MB of ONNX into a hot process,
  // and drop a resident session once pressure is critical. Callers
  // fall back to hash-384 for this batch; RAG stays up, degraded.
  if (!extractorPromise && testExtractor === undefined && !embedderLoadAllowed()) return null;
  if (extractorPromise && memoryLevel() === "critical") { unloadNeuralEmbed(); return null; }
  lastUsedAt = Date.now();
  const extractor = await getExtractor();
  lastUsedAt = Date.now();
  armIdleUnload();
  if (!extractor) return null;
  try {
    const inferMs = neuralEmbedInferTimeoutMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Chunked inference: one giant batch allocates activations for
    // every text at once; 16 at a time bounds the transient spike.
    const runChunked = async () => {
      const parts: Float32Array[] = [];
      let dims = 0;
      for (let i = 0; i < texts.length; i += 16) {
        const o = await extractor(texts.slice(i, i + 16), { pooling: "mean", normalize: true });
        dims = o.dims[1] ?? 0;
        parts.push(o.data);
      }
      const data = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
      let off = 0;
      for (const p of parts) { data.set(p, off); off += p.length; }
      return { data, dims: [texts.length, dims] };
    };
    const out = await Promise.race([
      runChunked(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`neural embed inference timed out after ${inferMs}ms`)),
          inferMs,
        );
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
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
    // Dispose the session either way: after an inference timeout the
    // zombie call may still churn in WASM, and reusing that session
    // queues every later batch behind it. Next embed recreates fresh
    // from the FS-cached model; this batch falls back to hash-384.
    unloadNeuralEmbed();
    return null;
  }
}
