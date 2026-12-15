// Remote catch-up: existing hash/local chunks get re-embedded on the
// remote model (the "only 2 requests" fix); already-remote chunks and
// no-remote case generate zero calls.
import { runRemoteCatchup, __resetCatchupForTest } from "../toolbox/rag-remote-catchup.ts";
import { store } from "../toolbox/store.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
const ns = () => `catchup-${crypto.randomUUID()}`;
const endpoint = {
  baseUrl: "https://embed.example", embeddingsUrl: "https://embed.example/v1/embeddings",
  source: "sibling" as const, model: "Xenova/all-MiniLM-L6-v2", dims: 384, discoveredAt: Date.now(),
};

Deno.test("catchup re-embeds stale chunks only, in batches", async () => {
  __resetCatchupForTest();
  const namespace = ns();
  const s = store({ namespace });
  for (let i = 0; i < 40; i++) {
    await s.put(["rag", "d", "rag-chat", `c${i}`], {
      id: `c${i}`, text: `message ${i}`, embed_model: "hash-384", dims: 384,
      scope: { namespace },
    });
  }
  await s.put(["rag", "d", "rag-chat", "fresh"], {
    id: "fresh", text: "already remote", embed_model: endpoint.model, dims: 384,
    scope: { namespace },
  });
  let calls = 0, inputs = 0;
  const embed = async (texts: string[]) => {
    calls++; inputs += texts.length;
    return {
      vectors: texts.map(() => { const v = new Float32Array(384); v[0] = 1; return v; }),
      model: endpoint.model, endpoint,
    };
  };
  const stats = await runRemoteCatchup({ namespace }, {
    embed, discover: async () => endpoint, paceMs: 0,
  });
  assert(stats.reembedded === 40, `reembedded ${stats.reembedded}`);
  assert(inputs === 40 && calls === 2, `calls=${calls} inputs=${inputs}`);
  const row = await s.get<{ embed_model: string }>(["rag", "d", "rag-chat", "c0"]);
  assert(row?.embed_model === endpoint.model);
  // Second pass: nothing stale, zero remote calls.
  calls = 0; inputs = 0;
  const again = await runRemoteCatchup({ namespace }, {
    embed, discover: async () => endpoint, paceMs: 0,
  });
  assert(again.reembedded === 0 && calls === 0, `again calls=${calls}`);
});

Deno.test("catchup with no remote endpoint does nothing", async () => {
  __resetCatchupForTest();
  const namespace = ns();
  const s = store({ namespace });
  await s.put(["rag", "d", "rag-code", "x"], {
    id: "x", text: "code", embed_model: "hash-384", scope: { namespace },
  });
  const stats = await runRemoteCatchup({ namespace }, {
    discover: async () => null, paceMs: 0,
  });
  assert(stats.reembedded === 0 && stats.model === null);
  const row = await s.get<{ embed_model: string }>(["rag", "d", "rag-code", "x"]);
  assert(row?.embed_model === "hash-384");
});
