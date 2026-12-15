// Remote embedding endpoint discovery + client.
//
// The embedding engine (ONNX MiniLM, 190-260 MB resident) does not have
// to live in the app process: deploy embed-service/ as its own service
// (Dockerfile.embed, render.yaml `kono-embeddings`) and the app finds
// and uses it automatically. Candidate order:
//
//   1. KONO_EMBED_URL          explicit OpenAI-compatible endpoint
//                              (base URL or full .../v1/embeddings)
//   2. KONO_EMBED_SERVICE_URL  explicit kono-embeddings base URL
//                              (bare host allowed; render.yaml wires
//                              this from the sibling service)
//   3. KONO_EMBED_DISCOVERY_URLS  comma-separated base URLs to probe
//   4. sibling hostnames derived from RENDER_EXTERNAL_HOSTNAME
//      (kono-router.onrender.com -> kono-router-dev.onrender.com
//      first: the live kono-router-embedding service's URL slug is
//      `dev`, not its service name; then kono-router-embedding.…)
//   5. http://localhost:8001   local dev (`deno task start:embed`)
//      The known live dev slug is probed ahead of explicit env
//      candidates so a stale configured URL cannot shadow it; it
//      still must pass the shared-key proof, and explicit candidates
//      remain as fallback when it does not answer.
//
// Candidates 2-5 must answer GET /.well-known/kono-embeddings with a
// valid discovery document. Guessed sibling hostnames are only trusted
// when KONO_EMBED_KEY is set AND the service proves it holds the same
// key (HMAC of a per-probe challenge) — otherwise a stranger who
// registered the guessed name could receive the app's texts. Explicit
// env candidates are trusted as configured (candidate 1 may be any
// OpenAI-compatible API with no discovery document at all).
//
// Discovery is cached (positive 5 min, negative 60 s), deduplicated
// in-flight, and re-run after failures/cooldowns, so deploying the
// embedding service later is picked up without restarting the app.
// Any failure returns null and the caller falls back to the local
// neural embedder, then hash-384 (toolbox/vector.ts embedTexts).
//
//   KONO_EMBED_DISCOVERY=0        disable auto candidates + probing
//                                 (explicit KONO_EMBED_URL still used)
//   KONO_EMBED_KEY                bearer key for the endpoint; also
//                                 the discovery-proof shared secret
//   KONO_EMBED_MODEL              requested model (default: the
//                                 discovered model, else
//                                 text-embedding-3-small for legacy
//                                 explicit endpoints)
//   KONO_EMBED_DISCOVERY_MS       per-probe timeout (default 1500)
//   KONO_EMBED_DISCOVERY_RETRY_MS negative-cache / cooldown (60000)
import { operationalNumber } from "../engine/operational-settings.ts";

export type EmbedEndpointSource = "env" | "service-env" | "discovery-env" | "sibling" | "localhost";

export interface EmbedEndpoint {
  baseUrl: string;
  embeddingsUrl: string;
  source: EmbedEndpointSource;
  /** Model the service reports serving (discovery), if known. */
  model?: string;
  dims?: number;
  discoveredAt: number;
}

interface Candidate { baseUrl: string; embeddingsUrl: string; source: EmbedEndpointSource }

const DISCOVERY_PATH = "/.well-known/kono-embeddings";
const POSITIVE_TTL_MS = 5 * 60_000;

let cached: EmbedEndpoint | null = null;
let cachedFor = ""; // candidate signature the cache/negative state belongs to
let cachedUntil = 0;
let negativeUntil = 0;
let inflight: Promise<EmbedEndpoint | null> | null = null;
let lastOkAt = 0;
let lastError = "";
let fetchImpl: typeof fetch = (...args) => fetch(...args);

/** Test seam: inject a fake fetch; pass null to restore. */
export function __setEmbedFetchForTest(fn: typeof fetch | null): void {
  fetchImpl = fn ?? ((...args) => fetch(...args));
}
export function __resetEmbedDiscoveryForTest(): void {
  cached = null; cachedFor = ""; cachedUntil = 0; negativeUntil = 0; inflight = null;
  lastOkAt = 0; lastError = "";
}

const env = (...names: string[]): string | undefined => {
  for (const n of names) {
    const v = Deno.env.get(n)?.trim();
    if (v) return v;
  }
  return undefined;
};

export function embedDiscoveryEnabled(): boolean {
  return Deno.env.get("KONO_EMBED_DISCOVERY") !== "0";
}
export function embedApiKey(): string | undefined {
  return env("KONO_EMBED_KEY", "NOKEY_EMBED_KEY");
}
function probeTimeoutMs(): number {
  const v = Number(Deno.env.get("KONO_EMBED_DISCOVERY_MS"));
  return Number.isFinite(v) && v >= 50 ? Math.floor(v) : 1500;
}
function retryMs(): number {
  const v = Number(Deno.env.get("KONO_EMBED_DISCOVERY_RETRY_MS"));
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 60_000;
}

/** Normalize a configured value (full URL, base URL, or bare host)
 *  into {baseUrl, embeddingsUrl}. Null when unparseable. */
export function normalizeEmbedUrl(raw: string): { baseUrl: string; embeddingsUrl: string } | null {
  let s = raw.trim().replace(/\/+$/, "");
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https?:\/\//i.test(s)) return null;
  if (!/^https?:\/\//i.test(s)) {
    // Bare host (e.g. Render fromService `host`): https, except local.
    s = `${/^(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(s) ? "http" : "https"}://${s}`;
  }
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const path = u.pathname.replace(/\/+$/, "");
  if (path.endsWith("/embeddings")) {
    const basePath = path.replace(/\/(v1\/)?embeddings$/, "");
    return { baseUrl: u.origin + basePath, embeddingsUrl: u.origin + path };
  }
  return { baseUrl: u.origin + path, embeddingsUrl: `${u.origin}${path}/v1/embeddings` };
}

/** Sibling service hostnames derived from this app's own public host.
 *  Only same-parent-domain guesses; trust requires the HMAC proof. */
export function siblingEmbedCandidates(hostname: string | undefined): string[] {
  if (!hostname) return [];
  const host = hostname.trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
  const dot = host.indexOf(".");
  if (dot <= 0) return [];
  const label = host.slice(0, dot);
  const parent = host.slice(dot + 1);
  if (!parent.includes(".")) return [];
  const names = label === "kono-router"
    // Live service: name kono-router-embedding, URL slug kono-router-dev.
    ? ["kono-router-dev", "kono-router-embedding", "kono-embeddings", "kono-router-embeddings", "kono-embed"]
    : [`${label}-embeddings`, `${label}-embed`];
  return names.filter((n) => n !== label).map((n) => `https://${n}.${parent}`);
}

export function embedCandidates(): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const push = (raw: string | undefined, source: EmbedEndpointSource) => {
    if (!raw) return;
    const n = normalizeEmbedUrl(raw);
    if (!n || seen.has(n.embeddingsUrl)) return;
    seen.add(n.embeddingsUrl);
    out.push({ ...n, source });
  };
  // Guessed names are only ever probed with a shared key to verify.
  const siblings = embedDiscoveryEnabled() && embedApiKey()
    ? siblingEmbedCandidates(env("RENDER_EXTERNAL_HOSTNAME", "KONO_PUBLIC_HOSTNAME"))
    : [];
  // Known live slug first (see header): proof-verified, explicit
  // candidates below remain the fallback if it does not answer.
  if (siblings[0]?.includes("://kono-router-dev.")) push(siblings[0], "sibling");
  push(env("KONO_EMBED_URL", "NOKEY_EMBED_URL"), "env");
  push(env("KONO_EMBED_SERVICE_URL", "KONO_EMBED_ENDPOINT"), "service-env");
  if (embedDiscoveryEnabled()) {
    for (const raw of (env("KONO_EMBED_DISCOVERY_URLS") ?? "").split(",")) {
      push(raw, "discovery-env");
    }
    for (const raw of siblings) push(raw, "sibling");
    push(`http://localhost:${env("KONO_EMBED_LOCAL_PORT") ?? "8001"}`, "localhost");
  }
  return out;
}

async function hmacHex(key: string, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Probe one candidate's discovery document. Explicit env endpoints
 *  are usable even when the probe fails (generic OpenAI-compatible);
 *  discovered candidates must present a valid document, and guessed
 *  siblings must additionally prove the shared key. */
async function probe(c: Candidate): Promise<EmbedEndpoint | null> {
  const key = embedApiKey();
  const challenge = crypto.randomUUID();
  try {
    const res = await fetchImpl(c.baseUrl + DISCOVERY_PATH, {
      headers: {
        accept: "application/json",
        "x-kono-discovery-challenge": challenge,
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      signal: AbortSignal.timeout(probeTimeoutMs()),
    });
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`discovery ${res.status}`); }
    const doc = await res.json() as Record<string, unknown>;
    if (doc.service !== "kono-embeddings") throw new Error("not a kono-embeddings service");
    if (c.source === "sibling") {
      if (!key) return null;
      const proof = typeof doc.proof === "string" ? doc.proof : "";
      if (proof !== await hmacHex(key, challenge)) {
        lastError = `sibling ${c.baseUrl}: discovery proof mismatch (different KONO_EMBED_KEY?)`;
        return null;
      }
    }
    const endpoints = (doc.endpoints ?? {}) as Record<string, unknown>;
    const embPath = typeof endpoints.embeddings === "string" && endpoints.embeddings.startsWith("/")
      ? endpoints.embeddings : "/v1/embeddings";
    return {
      baseUrl: c.baseUrl,
      embeddingsUrl: c.baseUrl + embPath,
      source: c.source,
      model: typeof doc.model === "string" ? doc.model : undefined,
      dims: typeof doc.dims === "number" ? doc.dims : undefined,
      discoveredAt: Date.now(),
    };
  } catch (e) {
    if (c.source === "env" || c.source === "service-env") {
      // Configured by the operator: trust it as an embeddings endpoint
      // even without a discovery document (cold start, generic API).
      return { ...c, discoveredAt: Date.now() };
    }
    lastError = `${c.baseUrl}: ${String((e as Error)?.message ?? e).split("\n")[0]}`;
    return null;
  }
}

/** Find the embedding endpoint: cached, deduplicated, priority-ordered.
 *  Returns null when nothing is configured or reachable right now;
 *  callers fall back locally and discovery retries after the cooldown,
 *  so a service deployed later is picked up without an app restart. */
export function discoverEmbedEndpoint(force = false): Promise<EmbedEndpoint | null> {
  const now = Date.now();
  const candidates = embedCandidates();
  // Env/config changes invalidate the cache immediately: a removed or
  // repointed endpoint must not keep serving from the old discovery.
  const signature = candidates.map((c) => `${c.source}:${c.embeddingsUrl}`).join("|");
  if (signature !== cachedFor) {
    cached = null; cachedUntil = 0; negativeUntil = 0; cachedFor = signature;
  }
  if (!force && cached && now < cachedUntil) return Promise.resolve(cached);
  if (!force && now < negativeUntil) return Promise.resolve(null);
  if (inflight) return inflight;
  if (candidates.length === 0) {
    negativeUntil = now + retryMs();
    return Promise.resolve(null);
  }
  inflight = (async () => {
    try {
      // Probe in parallel (bounded by the probe timeout), then take
      // the highest-priority candidate that answered.
      const results = await Promise.all(candidates.map((c) => probe(c)));
      const found = results.find((r) => r !== null) ?? null;
      if (cachedFor !== signature) return found; // config changed mid-probe
      if (found) {
        cached = found;
        cachedUntil = Date.now() + POSITIVE_TTL_MS;
        negativeUntil = 0;
      } else {
        cached = null;
        negativeUntil = Date.now() + retryMs();
      }
      return found;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function markFailure(endpoint: EmbedEndpoint, message: string): void {
  lastError = `${endpoint.baseUrl}: ${message}`;
  if (cached?.embeddingsUrl === endpoint.embeddingsUrl) cached = null;
  cachedUntil = 0;
  // Short cooldown: a cold-starting free-tier service answers within
  // a minute; don't re-probe on every embed meanwhile.
  negativeUntil = Date.now() + Math.min(retryMs(), 30_000);
}

/** Embed via the discovered/configured remote endpoint, or null when
 *  none is available — callers fall back to local neural / hash-384. */
export async function remoteEmbed(
  texts: string[],
): Promise<{ vectors: Float32Array[]; model: string; endpoint: EmbedEndpoint } | null> {
  if (texts.length === 0) return null;
  const endpoint = await discoverEmbedEndpoint();
  if (!endpoint) return null;
  const model = env("KONO_EMBED_MODEL", "NOKEY_EMBED_MODEL")
    ?? endpoint.model
    ?? "text-embedding-3-small";
  const key = embedApiKey();
  try {
    const res = await fetchImpl(endpoint.embeddingsUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model, input: texts }),
      signal: AbortSignal.timeout(operationalNumber("KONO_EMBED_REQUEST_MS")),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`embeddings ${res.status}`);
    }
    const data = await res.json() as {
      model?: string;
      data?: Array<{ index?: number; embedding: number[] }>;
    };
    const rows = [...(data.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (rows.length !== texts.length) throw new Error(`embeddings returned ${rows.length}/${texts.length} vectors`);
    const vectors = rows.map((r) => {
      if (!Array.isArray(r.embedding) || r.embedding.length === 0 || !r.embedding.every(Number.isFinite)) {
        throw new Error("embeddings returned a malformed vector");
      }
      return Float32Array.from(r.embedding);
    });
    const dims = vectors[0].length;
    if (!vectors.every((v) => v.length === dims)) throw new Error("embeddings returned mixed dims");
    lastOkAt = Date.now();
    lastError = "";
    if (cached?.embeddingsUrl === endpoint.embeddingsUrl) {
      cached = { ...endpoint, model: data.model ?? endpoint.model, dims };
      cachedUntil = Date.now() + POSITIVE_TTL_MS;
    }
    return { vectors, model: data.model ?? model, endpoint };
  } catch (e) {
    markFailure(endpoint, String((e as Error)?.message ?? e).split("\n")[0]);
    return null;
  }
}

/** Status for /health and diagnostics. Never includes the key.
 *  `available` + root/health URLs let the app show the service and
 *  link straight to its dashboard (/) and JSON health (/health) —
 *  named from the first candidate even while it is unreachable. */
export function embedEndpointStatus(): Record<string, unknown> {
  const candidates = embedCandidates();
  // Links follow the actual discovered endpoint once known; before
  // that, the first candidate (the known live dev slug on Render).
  const base = cached?.baseUrl ?? candidates[0]?.baseUrl ?? null;
  const label = base ? new URL(base).hostname.split(".")[0] : null;
  return {
    mode: cached ? "remote" : candidates.length ? "remote-unreachable" : "local",
    available: Boolean(cached),
    configured: candidates.length > 0,
    // Render service name differs from its URL slug (dev).
    service_name: label === "kono-router-dev" ? "kono-router-embedding" : label,
    root_url: base,
    health_url: base ? `${base}/health` : null,
    discovery_enabled: embedDiscoveryEnabled(),
    endpoint: cached?.baseUrl ?? null,
    source: cached?.source ?? null,
    model: cached?.model ?? env("KONO_EMBED_MODEL", "NOKEY_EMBED_MODEL") ?? null,
    dims: cached?.dims ?? null,
    candidates: candidates.map((c) => c.baseUrl),
    last_ok_at: lastOkAt ? new Date(lastOkAt).toISOString() : null,
    last_error: lastError || null,
    next_discovery_at: negativeUntil > Date.now() ? new Date(negativeUntil).toISOString() : null,
  };
}
