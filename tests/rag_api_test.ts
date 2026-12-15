import { app } from "../main.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
const session = () => `rag-api-${crypto.randomUUID()}`;
// Authenticate like a real client when a router key is configured, so
// repeated local runs do not exhaust the unauthenticated free tier.
const authHeaders = (): Record<string, string> => {
  const key = Deno.env.get("ROUTER_API_KEY");
  return key ? { authorization: `Bearer ${key}` } : {};
};
async function post(path: string, body: unknown, ns: string) {
  const res = await app.fetch(new Request(`http://router.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-kono-session": ns, ...authHeaders() },
    body: JSON.stringify(body),
  }));
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json: json as Record<string, any> };
}
async function get(path: string, ns: string) {
  const res = await app.fetch(new Request(`http://router.test${path}`, {
    headers: { "x-kono-session": ns, ...authHeaders() },
  }));
  return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
}

Deno.test("POST /v1/embeddings returns OpenAI-shaped vectors (local hash-384 default)", async () => {
  const ns = session();
  const one = await post("/v1/embeddings", { input: "hello quantum widgets" }, ns);
  assert(one.status === 200, JSON.stringify(one.json));
  assert(one.json.object === "list" && typeof one.json.model === "string" && (one.json.model === "hash-384" || one.json.model.includes("MiniLM")), `model: ${one.json.model}`);
  assert(Array.isArray(one.json.data) && one.json.data.length === 1);
  assert(one.json.data[0].object === "embedding" && one.json.data[0].index === 0);
  assert(Array.isArray(one.json.data[0].embedding) && one.json.data[0].embedding.length === 384, "hash-384 dims");
  assert(one.json.usage?.prompt_tokens > 0 && one.json.usage?.total_tokens === one.json.usage?.prompt_tokens);

  const many = await post("/v1/embeddings", { input: ["alpha beta", "gamma delta"] }, ns);
  assert(many.status === 200 && many.json.data.length === 2 && many.json.data[1].index === 1);

  assert((await post("/v1/embeddings", { input: "" }, ns)).status === 400, "empty input rejected");
  assert((await post("/v1/embeddings", {}, ns)).status === 400, "missing input rejected");
  assert((await post("/v1/embeddings", { input: "x", encoding_format: "base64" }, ns)).status === 400, "base64 rejected");
  assert((await post("/v1/embeddings", { input: Array(65).fill("x") }, ns)).status === 400, ">64 inputs rejected");
});

Deno.test("RAG REST roundtrip: index, search, list, delete", async () => {
  const ns = session();
  const indexed = await post("/v1/rag/index", {
    collection: "widgets",
    docs: [
      { id: "w1", text: "Quantum widgets use entangled photonics to calibrate flux capacitors.".repeat(4), source: "manual/widget.txt" },
      { id: "w2", text: "Sourdough starter care: feed daily with flour and water at room temperature." },
    ],
  }, ns);
  assert(indexed.status === 200, JSON.stringify(indexed.json));
  assert(indexed.json.collection === "widgets" && indexed.json.chunks_added > 0);
  assert(typeof indexed.json.embed_model === "string" && indexed.json.embed_model.length > 0, `local model recorded: ${indexed.json.embed_model}`);

  const found = await post("/v1/rag/search", { collection: "widgets", query: "quantum widgets flux capacitors" }, ns);
  assert(found.status === 200, JSON.stringify(found.json));
  assert(found.json.embed_model === indexed.json.embed_model, "search uses the same embedder as indexing");
  assert(found.json.hits?.length >= 1 && found.json.hits[0].source === "manual/widget.txt", JSON.stringify(found.json.hits));
  assert(found.json.citations?.length >= 1);

  const list = await get("/v1/rag/collections", ns);
  assert(list.status === 200 && list.json.collections?.some((c: any) => c.name === "widgets"));
  const one = await get("/v1/rag/collections?collection=widgets", ns);
  assert(one.json.collection === "widgets" && one.json.documents?.length === 2);

  // Collection delete is admin-guarded and fail-closed: pin a test
  // secret when the ambient environment has none.
  let adminSecret = Deno.env.get("ADMIN_SECRET");
  if (!adminSecret?.trim()) {
    adminSecret = "rag-api-test-admin";
    Deno.env.set("ADMIN_SECRET", adminSecret);
  }
  const del = await app.fetch(new Request("http://router.test/v1/rag/collections/widgets", {
    method: "DELETE",
    headers: { "x-kono-session": ns, ...authHeaders(), "x-admin-secret": adminSecret },
  }));
  const delJson = await del.json() as Record<string, any>;
  assert(del.status === 200 && delJson.ok === true && delJson.deleted_chunks > 0, JSON.stringify(delJson));

  const gone = await post("/v1/rag/search", { collection: "widgets", query: "quantum widgets flux" }, ns);
  assert(gone.status === 200 && gone.json.count === 0, "collection purged");
});

Deno.test("remote embedding endpoint upgrades RAG indexing and search; dimension mismatch degrades to lexical", async () => {
  const ns = session();
  const originalFetch = globalThis.fetch;
  const embedUrl = Deno.env.get("KONO_EMBED_SERVICE_URL");
  const embedModel = Deno.env.get("KONO_EMBED_MODEL");
  const vec = (seed: number) => [seed / 10, 0.2, 0.3, 0.4];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("embed.invalid")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const inputs = body.input ?? [];
      return new Response(JSON.stringify({
        data: inputs.map((t, i) => ({ embedding: vec((t.length + i) % 7 + 1) })),
      }), { headers: { "content-type": "application/json" } });
    }
    return originalFetch(url as never, init);
  }) as typeof fetch;
  try {
    Deno.env.set("KONO_EMBED_SERVICE_URL", "https://embed.invalid/v1/embeddings");
    Deno.env.set("KONO_EMBED_MODEL", "mock-embed-1");
    const emb = await post("/v1/embeddings", { input: "hello widgets" }, ns);
    assert(emb.status === 200 && emb.json.model === "mock-embed-1" && emb.json.data[0].embedding.length === 4, JSON.stringify(emb.json));

    const indexed = await post("/v1/rag/index", {
      collection: "remote1",
      docs: [{ id: "r1", text: "Remote embedding powered quantum widget indexing works well.", source: "remote.txt" }],
    }, ns);
    assert(indexed.status === 200 && indexed.json.embed_model === "mock-embed-1", JSON.stringify(indexed.json));

    const found = await post("/v1/rag/search", { collection: "remote1", query: "quantum widget indexing" }, ns);
    assert(found.status === 200 && found.json.embed_model === "mock-embed-1" && found.json.hits?.length >= 1, JSON.stringify(found.json));

    // Index locally, then search remotely: dims mismatch must not break
    // lexical retrieval (dense scores zero out for mismatched chunks).
    Deno.env.delete("KONO_EMBED_SERVICE_URL");
    const local = await post("/v1/rag/index", {
      collection: "mixed1",
      docs: [{ id: "m1", text: "Plasma conduits stabilize warp coil output during surge loads.", source: "local.txt" }],
    }, ns);
    assert(local.json.embed_model !== "mock-embed-1", "local embedder used when remote unset");
    Deno.env.set("KONO_EMBED_SERVICE_URL", "https://embed.invalid/v1/embeddings");
    const lexical = await post("/v1/rag/search", { collection: "mixed1", query: "plasma conduits warp coil" }, ns);
    assert(lexical.status === 200 && lexical.json.hits?.length >= 1, `lexical fallback: ${JSON.stringify(lexical.json)}`);
  } finally {
    globalThis.fetch = originalFetch;
    if (embedUrl === undefined) Deno.env.delete("KONO_EMBED_SERVICE_URL"); else Deno.env.set("KONO_EMBED_SERVICE_URL", embedUrl);
    if (embedModel === undefined) Deno.env.delete("KONO_EMBED_MODEL"); else Deno.env.set("KONO_EMBED_MODEL", embedModel);
  }
});

Deno.test("below-threshold queries return no hits (relevance gate replaces best-effort)", async () => {
  // REWRITTEN (Packet 2) from the old no-gate contract, quoted here so the
  // change is explicit, not a silent deletion. Old test name:
  //   "zero lexical+dense overlap still returns best-effort hits (no relevance gate)"
  // Old unit assertions (retired — they asserted the no-gate behavior):
  //   const rel = hybridRelevance([0, 0, 0], [0.02, 0.41, -0.3]);
  //   assert(rel[1] > rel[0] && rel[0] > rel[2], `fallback ranks by dense: ${rel.join(",")}`);
  //   const order = mmrOrder(rel, [new Int8Array(4), new Int8Array(4), new Int8Array(4)], 2, 0.7);
  //   assert(order[0] === 1, `mmr picks densest first: ${order.join(",")}`);
  //   const empty = mmrOrder([0, 0], [new Int8Array(2), new Int8Array(2)], 2, 0.7);
  //   assert(empty.length === 2, "all-zero relevance still returns candidates");
  // Old HTTP assertion (retired):
  //   assert(found.json.hits?.length >= 1, "paraphrase query must return best-effort hits, not empty");
  // New contract: the fusion gate (toolbox/rag-fusion.ts) returns only
  // above-threshold hits. The 0.41 dense paraphrase still survives the
  // hash-384 floor (0.10); 0.02 noise and all-zero evidence return nothing.
  // Monotonic dense ordering is preserved among the survivors.
  const { fuseAndRank } = await import("../toolbox/rag-fusion.ts");
  const ranked = fuseAndRank({
    lexical: [0, 0, 0],
    dense: [0.02, 0.41, -0.3],
    at: [1000, 1000, 1000],
    model: "hash-384",
    mode: "hybrid",
  });
  assert(ranked.length === 1 && ranked[0].index === 1, `only the above-floor paraphrase survives: ${JSON.stringify(ranked)}`);
  const ordered = fuseAndRank({
    lexical: [0, 0, 0],
    dense: [0.5, 0.3, 0.15],
    at: [1000, 1000, 1000],
    model: "hash-384",
    mode: "hybrid",
  });
  assert(ordered.map((h) => h.index).join(",") === "0,1,2", `dense order preserved among survivors: ${ordered.map((h) => h.index)}`);
  const empty = fuseAndRank({
    lexical: [0, 0],
    dense: [0, 0],
    at: [1000, 1000],
    model: "hash-384",
    mode: "hybrid",
  });
  assert(empty.length === 0, "all-zero relevance returns zero hits under the gate");

  const prevLocal = Deno.env.get("KONO_EMBED_LOCAL");
  const prevUrl = Deno.env.get("KONO_EMBED_SERVICE_URL");
  try {
    Deno.env.set("KONO_EMBED_LOCAL", "0");
    Deno.env.delete("KONO_EMBED_SERVICE_URL");
    const key = Deno.env.get("ROUTER_API_KEY");
    const previous = globalThis.fetch;
    void previous; void key;
    const ns = session();
    const indexed = await post("/v1/rag/index", {
      collection: "notes",
      docs: [
        { id: "n1", text: "Notes on the famous iron landmark beside the Seine in the French capital, visited in spring with Marta.", source: "my-notes" },
        { id: "n2", text: "Quantum widget calibration procedures and flux capacitor maintenance logs.", source: "lab" },
        { id: "n3", text: "Sourdough starter care: feed daily with flour and water at room temperature.", source: "kitchen" },
      ],
    }, ns);
    assert(indexed.status === 200, JSON.stringify(indexed.json));
    // Zero-overlap paraphrase under hash-384: max cosine ~0.0, below the
    // 0.10 floor — gated to zero hits (was: best-effort hits, not empty).
    const found = await post("/v1/rag/search", { collection: "notes", query: "Eiffel Tower Paris" }, ns);
    assert(found.status === 200, JSON.stringify(found.json));
    assert(found.json.hits?.length === 0, `below-threshold paraphrase returns no hits: ${JSON.stringify(found.json.hits)}`);
    assert(found.json.gated === true, "response is marked gated");
    assert(typeof found.json.threshold?.dense_floor === "number", "threshold calibration reported");
    // Control: a query with real lexical signal still returns hits — the
    // gate starves noise, not matches.
    const control = await post("/v1/rag/search", { collection: "notes", query: "quantum widget calibration flux capacitor" }, ns);
    assert(control.status === 200 && control.json.hits?.length >= 1, `real match still returned: ${JSON.stringify(control.json.hits)}`);
    // New Packet 2 params: kind selection runs the multi-kind orchestrator
    // (rag-chat is empty in this namespace, so no hits — but the gated
    // shape and the kind echo prove the branch ran).
    const kinds = await post("/v1/rag/search", { collection: "notes", query: "quantum widget", kinds: ["chat"], mode: "hybrid" }, ns);
    assert(kinds.status === 200, JSON.stringify(kinds.json));
    assert(kinds.json.gated === true && kinds.json.hits?.length === 0, `kind search is gated: ${JSON.stringify(kinds.json).slice(0, 300)}`);
    assert(Array.isArray(kinds.json.kinds) && kinds.json.kinds.includes("chat"), "kinds echoed");
    // Invalid params are rejected, not silently ignored.
    assert((await post("/v1/rag/search", { query: "x", kinds: ["nope"] }, ns)).status === 400, "unknown kind rejected");
    assert((await post("/v1/rag/search", { query: "x", filters: { bogus: 1 } }, ns)).status === 400, "unknown filter rejected");
    assert((await post("/v1/rag/search", { query: "x", threshold: 2 }, ns)).status === 400, "out-of-range threshold rejected");
  } finally {
    if (prevLocal === undefined) Deno.env.delete("KONO_EMBED_LOCAL"); else Deno.env.set("KONO_EMBED_LOCAL", prevLocal);
    if (prevUrl === undefined) Deno.env.delete("KONO_EMBED_SERVICE_URL"); else Deno.env.set("KONO_EMBED_SERVICE_URL", prevUrl);
  }
});

Deno.test("workspace RAG: paraphrase query retrieves file via hybrid fallback + cache", async () => {
  const { executeTool } = await import("../tools.ts");
  const ns = session();
  const prevLocal = Deno.env.get("KONO_EMBED_LOCAL");
  const prevUrl = Deno.env.get("KONO_EMBED_SERVICE_URL");
  try {
    Deno.env.set("KONO_EMBED_LOCAL", "0"); // hash path: the reported failure mode
    Deno.env.delete("KONO_EMBED_SERVICE_URL");
    const w = await executeTool("fs_write", { path: "notes/paris.md", content: "Notes on the famous iron landmark beside the Seine in the French capital, visited in spring with Marta." }, { caps: { namespace: ns } });
    assert(w.ok, JSON.stringify(w));
    const found = await executeTool("workspace_rag_search", { query: "Eiffel Tower Paris", k: 8 }, { caps: { namespace: ns } });
    assert(found.ok, JSON.stringify(found));
    const result = (found as any).result;
    assert(result.hits?.length >= 1, `paraphrase query must return hits: ${JSON.stringify(result).slice(0, 300)}`);
    assert(typeof result.embed_model === "string" && result.embed_model.length > 0, "embed model reported");
    // Second call hits the sig+model chunk cache and agrees.
    const again = await executeTool("workspace_rag_search", { query: "Eiffel Tower Paris", k: 8 }, { caps: { namespace: ns } });
    assert(again.ok);
    assert((again as any).result.hits?.length >= 1, "cached retrieval still returns hits");
  } finally {
    if (prevLocal === undefined) Deno.env.delete("KONO_EMBED_LOCAL"); else Deno.env.set("KONO_EMBED_LOCAL", prevLocal);
    if (prevUrl === undefined) Deno.env.delete("KONO_EMBED_SERVICE_URL"); else Deno.env.set("KONO_EMBED_SERVICE_URL", prevUrl);
    await executeTool("fs_delete", { path: "notes/paris.md" }, { caps: { namespace: ns } }).catch(() => {});
  }
});
