// App-side embedding discovery (toolbox/embed-client.ts): candidate
// order, discovery-document validation, sibling hostname derivation
// with shared-key HMAC proof, explicit-endpoint trust, failure
// fallback + cooldown. The real embed-service handler backs the fake
// fetch, so client and service are tested against each other.
import {
  __resetEmbedDiscoveryForTest,
  __setEmbedFetchForTest,
  discoverEmbedEndpoint,
  embedCandidates,
  embedEndpointStatus,
  normalizeEmbedUrl,
  remoteEmbed,
  siblingEmbedCandidates,
} from "../toolbox/embed-client.ts";
import { embedServiceFetch } from "../embed-service/main.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const KEYS = [
  "KONO_EMBED_URL", "NOKEY_EMBED_URL", "KONO_EMBED_SERVICE_URL", "KONO_EMBED_ENDPOINT",
  "KONO_EMBED_DISCOVERY_URLS", "KONO_EMBED_DISCOVERY", "KONO_EMBED_KEY", "NOKEY_EMBED_KEY",
  "KONO_EMBED_MODEL", "NOKEY_EMBED_MODEL", "RENDER_EXTERNAL_HOSTNAME", "KONO_PUBLIC_HOSTNAME",
  "KONO_EMBED_LOCAL", "KONO_EMBED_DISCOVERY_RETRY_MS",
];
async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const prev = new Map(KEYS.map((k) => [k, Deno.env.get(k)]));
  try {
    for (const k of KEYS) Deno.env.delete(k);
    Deno.env.set("KONO_EMBED_LOCAL", "0"); // hash mode: no model download
    for (const [k, v] of Object.entries(vars)) if (v !== undefined) Deno.env.set(k, v);
    __resetEmbedDiscoveryForTest();
    await fn();
  } finally {
    __setEmbedFetchForTest(null);
    __resetEmbedDiscoveryForTest();
    for (const k of KEYS) {
      const v = prev.get(k);
      if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
    }
  }
}

/** Fake fetch backed by the real service handler for allowed hosts;
 *  every other host refuses (like an undeployed sibling/localhost). */
function serviceFetch(allowedHosts: string[], counter?: { calls: number }): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    if (counter) counter.calls++;
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    if (!allowedHosts.includes(url.hostname)) return Promise.reject(new Error("connection refused"));
    return embedServiceFetch(new Request(url, init));
  }) as typeof fetch;
}

Deno.test("embed discovery: URL normalization + sibling derivation", () => {
  assert(normalizeEmbedUrl("kono-embeddings.onrender.com")?.embeddingsUrl ===
    "https://kono-embeddings.onrender.com/v1/embeddings", "bare host -> https");
  assert(normalizeEmbedUrl("localhost:8001")?.embeddingsUrl ===
    "http://localhost:8001/v1/embeddings", "bare localhost -> http");
  assert(normalizeEmbedUrl("https://api.example.com/v1/embeddings")?.baseUrl ===
    "https://api.example.com", "full embeddings URL -> base");
  assert(normalizeEmbedUrl("https://api.example.com/custom/")?.embeddingsUrl ===
    "https://api.example.com/custom/v1/embeddings", "base path kept");
  assert(normalizeEmbedUrl("ftp://x") === null && normalizeEmbedUrl("") === null, "junk rejected");
  const sibs = siblingEmbedCandidates("kono-router.onrender.com");
  assert(sibs[0] === "https://kono-router-dev.onrender.com", "live dev slug first");
  assert(sibs[1] === "https://kono-router-embedding.onrender.com", "service-name host second");
  assert(sibs.includes("https://kono-embeddings.onrender.com"), "blueprint name still probed");
  assert(siblingEmbedCandidates("myapp.example.com")[0] === "https://myapp-embeddings.example.com", "generic sibling");
  assert(siblingEmbedCandidates(undefined).length === 0, "no host -> no siblings");
});

Deno.test("embed discovery: explicit service URL found, used, status clean", async () => {
  await withEnv({
    KONO_EMBED_SERVICE_URL: "embed.internal.example.com",
    KONO_EMBED_KEY: "shared-test-key",
  }, async () => {
    __setEmbedFetchForTest(serviceFetch(["embed.internal.example.com"]));
    const found = await discoverEmbedEndpoint();
    assert(found?.source === "service-env" && found.model === "hash-384", "discovered via env");
    const out = await remoteEmbed(["alpha", "beta"]);
    assert(out && out.vectors.length === 2 && out.vectors[0].length === 384, "remote vectors");
    assert(out.model === "hash-384", "model from service");
    const status = embedEndpointStatus();
    assert(status.mode === "remote" && status.endpoint === "https://embed.internal.example.com", "status remote");
    assert(!JSON.stringify(status).includes("shared-test-key"), "status never leaks key");
  });
});

Deno.test("embed discovery: sibling hostname auto-found only with shared-key proof", async () => {
  // Same key both sides: app derives kono-embeddings.onrender.com from
  // its own hostname, verifies the HMAC proof, and uses it — no
  // KONO_EMBED_* URL configured at all.
  await withEnv({
    RENDER_EXTERNAL_HOSTNAME: "kono-router.onrender.com",
    KONO_EMBED_KEY: "shared-test-key",
  }, async () => {
    __setEmbedFetchForTest(serviceFetch(["kono-router-dev.onrender.com"]));
    assert(embedCandidates()[0]?.baseUrl === "https://kono-router-dev.onrender.com", "dev slug is first candidate");
    const found = await discoverEmbedEndpoint();
    assert(found?.source === "sibling" && found.baseUrl === "https://kono-router-dev.onrender.com", `sibling discovered, got ${found?.source} ${found?.baseUrl}`);
    const status = embedEndpointStatus();
    assert(status.service_name === "kono-router-embedding", "service name, not slug");
    assert(status.root_url === "https://kono-router-dev.onrender.com" && status.health_url === "https://kono-router-dev.onrender.com/health", "links use actual discovered URL");
    const out = await remoteEmbed(["hello"]);
    assert(out && out.vectors[0].length === 384, "embeds through sibling");
  });
  // No key: guessed names are not even candidates.
  await withEnv({ RENDER_EXTERNAL_HOSTNAME: "kono-router.onrender.com" }, async () => {
    assert(!embedCandidates().some((c) => c.source === "sibling"), "no key -> no sibling candidates");
  });
  // Wrong key on the service (stranger's service): proof fails, the
  // sibling is rejected and discovery falls through to nothing.
  await withEnv({
    RENDER_EXTERNAL_HOSTNAME: "kono-router.onrender.com",
    KONO_EMBED_KEY: "app-side-key",
  }, async () => {
    const backend = serviceFetch(["kono-router-dev.onrender.com"]);
    // A stranger's service holds a different key, so its proof never
    // matches the app's challenge HMAC. Corrupt the proof in transit
    // instead of flipping the shared env var mid-probe (parallel
    // probes made that racy).
    __setEmbedFetchForTest((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await backend(input, init);
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (!url.pathname.includes(".well-known")) return res;
      const doc = await res.json() as Record<string, unknown>;
      doc.proof = "0".repeat(64);
      return Response.json(doc);
    }) as typeof fetch);
    const found = await discoverEmbedEndpoint();
    assert(found === null, "proof mismatch -> sibling rejected");
  });
});

Deno.test("embed discovery: generic explicit endpoint trusted without discovery doc", async () => {
  await withEnv({ KONO_EMBED_URL: "https://api.example.com/v1/embeddings" }, async () => {
    __setEmbedFetchForTest(((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.includes(".well-known")) return Promise.resolve(new Response("nope", { status: 404 }));
      if (url.pathname === "/v1/embeddings" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { model: string; input: string[] };
        assert(body.model === "text-embedding-3-small", "legacy default model");
        return Promise.resolve(Response.json({
          model: body.model,
          data: body.input.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })),
        }));
      }
      return Promise.reject(new Error("refused"));
    }) as typeof fetch);
    const out = await remoteEmbed(["x", "y"]);
    assert(out && out.vectors.length === 2 && out.vectors[0].length === 3, "generic endpoint used");
  });
});

Deno.test("embed discovery: failure falls back (null) and cools down", async () => {
  await withEnv({
    KONO_EMBED_SERVICE_URL: "https://embed.example.com",
    KONO_EMBED_DISCOVERY_RETRY_MS: "60000",
  }, async () => {
    const counter = { calls: 0 };
    __setEmbedFetchForTest((() => {
      counter.calls++;
      return Promise.resolve(new Response("down", { status: 503 }));
    }) as typeof fetch);
    // Explicit candidate is trusted, POST fails -> null (caller falls
    // back to local neural / hash-384).
    assert(await remoteEmbed(["x"]) === null, "failure -> null");
    const callsAfterFirst = counter.calls;
    assert(callsAfterFirst > 0, "endpoint was tried");
    assert(await remoteEmbed(["x"]) === null, "still null in cooldown");
    assert(counter.calls === callsAfterFirst, "cooldown: no re-probe hammering");
    const status = embedEndpointStatus();
    assert(status.mode === "remote-unreachable" && typeof status.last_error === "string", "status reports failure");
  });
});

Deno.test("embed discovery: disabled discovery leaves only explicit candidates", async () => {
  await withEnv({
    KONO_EMBED_DISCOVERY: "0",
    RENDER_EXTERNAL_HOSTNAME: "kono-router.onrender.com",
    KONO_EMBED_KEY: "shared-test-key",
  }, async () => {
    assert(embedCandidates().length === 0, "no auto candidates when disabled");
    assert(await discoverEmbedEndpoint() === null, "nothing discovered");
    assert(embedEndpointStatus().mode === "local", "local mode");
  });
});
