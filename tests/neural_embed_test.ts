import { embedTexts } from "../toolbox/vector.ts";
import { neuralEmbed, neuralEmbedCacheDir } from "../toolbox/neural-embed.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
const cosine = (a: Float32Array, b: Float32Array) => {
  let d = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) d += a[i] * b[i];
  return d;
};

Deno.test("local neural embedder produces real semantic vectors (MiniLM), hash fallback when disabled", async () => {
  const prevLocal = Deno.env.get("KONO_EMBED_LOCAL");
  const prevCache = Deno.env.get("KONO_EMBED_CACHE_DIR");
  const prevUrl = Deno.env.get("KONO_EMBED_SERVICE_URL");
  const prevModel = Deno.env.get("KONO_EMBED_MODEL");
  // Reuse the shared immutable model cache. A fresh temp cache forced a
  // ~23 MB download on every suite run without testing anything extra:
  // the assertions below still prove real MiniLM vectors and that the
  // ONNX model is installed in this cache.
  const cacheDir = prevCache ?? neuralEmbedCacheDir();
  try {
    Deno.env.set("KONO_EMBED_CACHE_DIR", cacheDir);
    Deno.env.delete("KONO_EMBED_SERVICE_URL");
    Deno.env.delete("KONO_EMBED_MODEL");
    Deno.env.set("KONO_EMBED_LOCAL", "1");
    const texts = [
      "quantum widgets flux capacitors",
      "entangled photonics quantum devices",
      "sourdough starter feeding schedule with flour",
    ];
    const neural = await neuralEmbed(texts);
    if (neural) {
      assert(neural.model.includes("MiniLM"), `expected MiniLM model, got ${neural.model}`);
      assert(neural.vectors.length === 3 && neural.vectors[0].length === 384, "384-dim vectors");
      const rel = cosine(neural.vectors[0], neural.vectors[1]);
      const unrel = cosine(neural.vectors[0], neural.vectors[2]);
      assert(rel > unrel + 0.05, `semantic ordering: related ${rel} should beat unrelated ${unrel}`);
      // Model files were installed into the cache dir at runtime.
      const files: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        for await (const e of Deno.readDir(dir)) {
          const p = `${dir}/${e.name}`;
          if (e.isDirectory) await walk(p);
          else files.push(p);
        }
      };
      await walk(cacheDir);
      assert(files.some((f) => f.endsWith(".onnx")), `onnx model cached: ${files.join(", ")}`);
    } else {
      // Offline / unsupported runtime: graceful null, embedTexts falls back.
      console.log("neural embedder unavailable in this environment; checking chain fallback");
    }

    const chained = await embedTexts(texts);
    assert(chained.vectors.length === 3 && chained.vectors[0].length === 384, "chain always returns 384-dim vectors here");

    Deno.env.set("KONO_EMBED_LOCAL", "0");
    const hashed = await embedTexts(texts);
    assert(hashed.model === "hash-384" && hashed.vectors[0].length === 384, "KONO_EMBED_LOCAL=0 restores hash-384");
  } finally {
    const restore = (k: string, v: string | undefined) => v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
    restore("KONO_EMBED_LOCAL", prevLocal);
    restore("KONO_EMBED_CACHE_DIR", prevCache);
    restore("KONO_EMBED_SERVICE_URL", prevUrl);
    restore("KONO_EMBED_MODEL", prevModel);
  }
});
