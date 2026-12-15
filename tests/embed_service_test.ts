// Standalone embedding service (embed-service/main.ts): health,
// discovery document + HMAC proof, bearer auth, OpenAI-shaped
// embeddings with hash-384 degrade (KONO_EMBED_LOCAL=0 in the suite).
import { embedServiceFetch } from "../embed-service/main.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const KEYS = ["KONO_EMBED_KEY", "EMBED_API_KEY", "NOKEY_EMBED_KEY", "KONO_EMBED_LOCAL", "KONO_EMBED_SERVICE_ALLOW_HASH"];
async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const prev = new Map(KEYS.map((k) => [k, Deno.env.get(k)]));
  try {
    for (const k of KEYS) Deno.env.delete(k);
    for (const [k, v] of Object.entries(vars)) if (v !== undefined) Deno.env.set(k, v);
    await fn();
  } finally {
    for (const k of KEYS) {
      const v = prev.get(k);
      if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
    }
  }
}
const req = (path: string, init?: RequestInit) => embedServiceFetch(new Request(`http://embed.test${path}`, init));

Deno.test("embed service: health + discovery document, proof only with key+challenge", async () => {
  await withEnv({ KONO_EMBED_LOCAL: "0" }, async () => {
    const health = await (await req("/health")).json();
    assert(health.ok === true && health.service === "kono-embeddings", "health identifies service");
    assert(health.dims === 384 && health.auth_required === false, "health dims/auth");
    const doc = await (await req("/.well-known/kono-embeddings", {
      headers: { "x-kono-discovery-challenge": "abc" },
    })).json();
    assert(doc.service === "kono-embeddings" && doc.endpoints.embeddings === "/v1/embeddings", "discovery doc");
    assert(doc.proof === undefined, "no key -> no proof");
  });
  await withEnv({ KONO_EMBED_LOCAL: "0", KONO_EMBED_KEY: "test-shared-key" }, async () => {
    const doc = await (await req("/.well-known/kono-embeddings", {
      headers: { "x-kono-discovery-challenge": "challenge-1" },
    })).json();
    assert(typeof doc.proof === "string" && /^[0-9a-f]{64}$/.test(doc.proof), "HMAC proof present");
    assert(!JSON.stringify(doc).includes("test-shared-key"), "discovery never leaks the key");
    const doc2 = await (await req("/.well-known/kono-embeddings", {
      headers: { "x-kono-discovery-challenge": "challenge-2" },
    })).json();
    assert(doc2.proof !== doc.proof, "proof is bound to the challenge");
  });
});

Deno.test("embed service: bearer auth gates /v1/*, embeddings are OpenAI-shaped", async () => {
  await withEnv({ KONO_EMBED_LOCAL: "0", KONO_EMBED_KEY: "test-shared-key" }, async () => {
    const post = (headers: Record<string, string>) => req("/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model: "whatever-the-client-asked", input: ["hello world", "second text"] }),
    });
    assert((await post({})).status === 401, "no key -> 401");
    assert((await post({ authorization: "Bearer wrong-key-value" })).status === 401, "wrong key -> 401");
    const ok = await post({ authorization: "Bearer test-shared-key" });
    assert(ok.status === 200, "right key -> 200");
    const body = await ok.json();
    assert(body.object === "list" && body.data.length === 2, "two vectors");
    assert(body.data[0].index === 0 && body.data[0].embedding.length === 384, "384 dims, indexed");
    assert(body.model === "hash-384", "reports the model that actually produced vectors");
    const models = await (await req("/v1/models", { headers: { authorization: "Bearer test-shared-key" } })).json();
    assert(models.data[0].id === "hash-384", "models list");
    // Health stays public for platform health checks.
    assert((await req("/health")).status === 200, "health public");
  });
});

Deno.test("embed service: input validation + hash-degrade can be disabled", async () => {
  await withEnv({ KONO_EMBED_LOCAL: "0" }, async () => {
    const bad = await req("/v1/embeddings", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: [42] }),
    });
    assert(bad.status === 400, "non-string input -> 400");
    const single = await req("/v1/embeddings", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "one string" }),
    });
    assert(single.status === 200 && (await single.json()).data.length === 1, "single string input");
    assert((await req("/nope")).status === 404, "unknown route -> 404");
  });
  await withEnv({ KONO_EMBED_LOCAL: "0", KONO_EMBED_SERVICE_ALLOW_HASH: "0" }, async () => {
    const res = await req("/v1/embeddings", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: ["x"] }),
    });
    assert(res.status === 503, "hash disabled + no neural -> 503");
  });
});

Deno.test(".env.example exists and contains no secret values", async () => {
  const text = await Deno.readTextFile(new URL("../.env.example", import.meta.url));
  assert(text.includes("KONO_EMBED_SERVICE_URL"), "documents embed service settings");
  const secretNames = new Set([
    "ROUTER_API_KEY", "ADMIN_SECRET", "TURSO_AUTH_TOKEN", "KONO_TURSO_TOKEN",
    "OPENROUTER_API_KEY", "OPENROUTER_API_KEYS", "KONO_EMBED_KEY", "NOKEY_EMBED_KEY",
    "EMBED_API_KEY",
  ]);
  for (const line of text.split("\n")) {
    const m = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (m && secretNames.has(m[1])) {
      assert(m[2].trim() === "", `secret value in .env.example: ${m[1]}`);
    }
  }
  // One NAME=value per line, defaults filled.
  assert(/^KONO_EMBED_DISCOVERY=1$/m.test(text), "defaults are NAME=value lines");
  assert((text.match(/^[A-Z][A-Z0-9_]*=/gm) ?? []).length > 300, "all settings listed");
});

Deno.test("embed service boot: inherited KONO_EMBED_LOCAL=0 (app/test env) is overridden", async () => {
  const { prepareEmbedServiceEnv } = await import("../embed-service/main.ts");
  const keys = ["KONO_EMBED_LOCAL", "KONO_EMBED_IDLE_UNLOAD_MS", "KONO_EMBED_PREWARM", "KONO_MEM_WARN_MB", "KONO_MEM_SHED_MB", "KONO_MEM_CRITICAL_MB"];
  const prev = new Map(keys.map((k) => [k, Deno.env.get(k)]));
  try {
    Deno.env.set("KONO_EMBED_LOCAL", "0");
    for (const k of keys.slice(1)) Deno.env.delete(k);
    prepareEmbedServiceEnv();
    assert(Deno.env.get("KONO_EMBED_LOCAL") === "1", "dedicated instance forces neural on");
    assert(Deno.env.get("KONO_EMBED_IDLE_UNLOAD_MS") === "0", "model stays resident");
    assert(Deno.env.get("KONO_MEM_CRITICAL_MB") === "475", "governor thresholds raised for dedicated host");
  } finally {
    for (const k of keys) {
      const v = prev.get(k);
      if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
    }
  }
});

Deno.test("neural cache dir stays inside the repo (not /.cache in container)", async () => {
  const { neuralEmbedCacheDir } = await import("../toolbox/neural-embed.ts");
  const prev = Deno.env.get("KONO_EMBED_CACHE_DIR");
  try {
    Deno.env.delete("KONO_EMBED_CACHE_DIR");
    const dir = neuralEmbedCacheDir();
    assert(dir.endsWith(".cache/transformers") || dir.endsWith(".cache/transformers/") || dir === "/tmp/kono-transformers", `cache dir ${dir}`);
    assert(!dir.startsWith("/.cache"), "cache dir must not escape to filesystem root");
  } finally {
    if (prev === undefined) Deno.env.delete("KONO_EMBED_CACHE_DIR"); else Deno.env.set("KONO_EMBED_CACHE_DIR", prev);
  }
});

Deno.test("embed service: HTML dashboard at root, rich JSON at /health", async () => {
  await withEnv({ KONO_EMBED_LOCAL: "0", KONO_EMBED_KEY: "test-shared-key" }, async () => {
    const root = await req("/");
    assert(root.status === 200, "root 200");
    assert((root.headers.get("content-type") ?? "").includes("text/html"), "root is HTML");
    const html = await root.text();
    assert(html.includes("kono-embeddings") && html.includes("/health"), "dashboard names service + JSON link");
    assert(!html.includes("test-shared-key"), "dashboard never leaks the key");
    // Serve one embed, then metrics must reflect it.
    const emb = await req("/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-shared-key" },
      body: JSON.stringify({ input: ["alpha", "beta gamma"] }),
    });
    assert(emb.status === 200, "embed ok");
    await emb.json();
    const h = await (await req("/health")).json();
    assert(h.ok === true && h.status, "health ok/status");
    assert(h.engine.served_model === "hash-384" && h.engine.dims === 384, "engine block");
    assert(h.memory.rss_mb > 0 && h.memory.governor_level, "memory block");
    assert(h.embeddings.inputs >= 2 && h.embeddings.hash_inputs >= 2, "embedding counters");
    assert(h.traffic.requests >= 1 && h.traffic.per_minute.length === 60, "traffic + 60m buckets");
    assert(h.latency_ms.samples >= 1 && h.latency_ms.p95 >= 0, "latency percentiles");
    assert(h.limits.max_inputs === 256 && h.endpoints.dashboard === "/", "limits/endpoints");
    assert(!JSON.stringify(h).includes("test-shared-key"), "health never leaks the key");
    const rootJson = await (await req("/?format=json")).json();
    assert(rootJson.service === "kono-embeddings", "root ?format=json");
  });
});
