// Baseline memory (Dec 13 OOM restarts): embedder idle-unload lifecycle
// and response-cache byte cap.
function assert(cond: unknown, msg = "assert"): asserts cond { if (!cond) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown): void { if (a !== b) throw new Error(`${a} !== ${b}`); }
import {
  neuralEmbedLoaded,
  neuralEmbedUnloadCount,
  prewarmNeuralEmbed,
  unloadNeuralEmbed,
} from "../toolbox/neural-embed.ts";
import { responseCacheBytes } from "../engine/response-cache.ts";
import { buildHealthLite } from "../engine/mesh/status.ts";

Deno.test("prewarm is opt-in: no load without KONO_EMBED_PREWARM=1", () => {
  const prev = Deno.env.get("KONO_EMBED_PREWARM");
  Deno.env.delete("KONO_EMBED_PREWARM");
  try {
    unloadNeuralEmbed();
    prewarmNeuralEmbed();
    assertEquals(neuralEmbedLoaded(), false);
  } finally {
    if (prev !== undefined) Deno.env.set("KONO_EMBED_PREWARM", prev);
  }
});

Deno.test("unload is idempotent and counted once per load", () => {
  unloadNeuralEmbed();
  const before = neuralEmbedUnloadCount();
  unloadNeuralEmbed();
  assertEquals(neuralEmbedUnloadCount(), before);
  assertEquals(neuralEmbedLoaded(), false);
});

Deno.test("response cache byte accounting starts bounded", () => {
  assert(responseCacheBytes() >= 0);
  assert(responseCacheBytes() <= 8 * 1024 * 1024);
});

Deno.test("health lite carries memory_mb", async () => {
  const lite = await buildHealthLite() as Record<string, unknown>;
  assert(typeof lite.memory_mb === "number" && (lite.memory_mb as number) > 0);
});
