// kono-embeddings: the embedding engine as its own deployable service.
//
// The ONNX MiniLM embedder is 190-260 MB resident; on the app's 512 MB
// host that competes with chat/hedging and OOM-restarts the router.
// Run this as a separate service (Dockerfile.embed; render.yaml
// defines `kono-embeddings` next to `kono-router`) and the app finds
// and uses it automatically (toolbox/embed-client.ts discovery:
// env, sibling hostname + shared-key proof, localhost:8001).
//
// This process imports ONLY the embedder + hash fallback — no router,
// no tools, no KV. Endpoints (OpenAI-compatible where applicable):
//
//   GET  /                              HTML health dashboard (443 root)
//   GET  /health, /healthz              rich JSON health + metrics
//   GET  /.well-known/kono-embeddings   discovery document; when the
//                                       caller sends
//                                       x-kono-discovery-challenge and
//                                       a key is configured, returns
//                                       proof = HMAC-SHA256(key, chal)
//   GET  /v1/models                     served model list
//   POST /v1/embeddings                 {model?, input: string|string[]}
//                                       -> {object:"list", data:[{index,
//                                       embedding}], model, usage}
//
// Auth: when KONO_EMBED_KEY (or EMBED_API_KEY) is set, /v1/* requires
// `Authorization: Bearer <key>`. Health/discovery stay public so
// platform health checks and app discovery work; discovery never
// reveals the key (only the HMAC proof of a caller-chosen challenge).
//
// Model: KONO_EMBED_LOCAL_MODEL (default Xenova/all-MiniLM-L6-v2,
// 384 dims) via toolbox/neural-embed.ts. If the neural model cannot
// load, vectors degrade to hash-384 and the response `model` says so
// (embed_model is recorded per chunk, so spaces never silently mix);
// set KONO_EMBED_SERVICE_ALLOW_HASH=0 to answer 503 instead.
// Port: $PORT, else 8001 (the app's localhost discovery port).
import { neuralEmbed, neuralEmbedEnabled, neuralEmbedModelId, prewarmNeuralEmbed } from "../toolbox/neural-embed.ts";
import { DIM, embed } from "../toolbox/vec.ts";
import { embedHealthHtml, embedHealthSnapshot, embedMetrics, recordEmbed, recordRequest } from "./health.ts";

const VERSION = "1";
const MAX_INPUTS = 256;
const MAX_CHARS = 200_000;

const env = (...names: string[]): string | undefined => {
  for (const n of names) {
    const v = Deno.env.get(n)?.trim();
    if (v) return v;
  }
  return undefined;
};

export function embedServiceKey(): string | undefined {
  return env("KONO_EMBED_KEY", "EMBED_API_KEY", "NOKEY_EMBED_KEY");
}
function allowHash(): boolean {
  return Deno.env.get("KONO_EMBED_SERVICE_ALLOW_HASH") !== "0";
}
function servedModel(): string {
  return neuralEmbedEnabled() ? neuralEmbedModelId() : "hash-384";
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
function errorJson(status: number, message: string, code: string): Response {
  return json({ error: { message, type: code, code } }, status);
}

/** Constant-time bearer check (lengths leak, contents don't). */
function authorized(req: Request): boolean {
  const key = embedServiceKey();
  if (!key) return true;
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (token.length !== key.length) return false;
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= token.charCodeAt(i) ^ key.charCodeAt(i);
  return diff === 0;
}

async function discoveryProof(challenge: string | null): Promise<string | undefined> {
  const key = embedServiceKey();
  if (!key || !challenge) return undefined;
  const cryptoKey = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(challenge));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleEmbeddings(req: Request): Promise<Response> {
  let body: { model?: unknown; input?: unknown };
  try {
    body = await req.json() as { model?: unknown; input?: unknown };
  } catch {
    return errorJson(400, "Request body must be JSON {model?, input}.", "invalid_json");
  }
  const raw = Array.isArray(body.input) ? body.input : [body.input];
  if (raw.length === 0 || raw.some((t) => typeof t !== "string")) {
    return errorJson(400, "input must be a string or an array of strings.", "invalid_input");
  }
  const texts = raw as string[];
  if (texts.length > MAX_INPUTS) {
    return errorJson(413, `Too many inputs (limit ${MAX_INPUTS}).`, "too_many_inputs");
  }
  const chars = texts.reduce((n, t) => n + t.length, 0);
  if (chars > MAX_CHARS) {
    return errorJson(413, `Input too large (limit ${MAX_CHARS} chars).`, "input_too_large");
  }
  // The requested model name is advisory: this service serves exactly
  // one model and always reports the model that produced the vectors,
  // so a client configured with a legacy default still works and the
  // recorded embed_model is always truthful.
  const neural = await neuralEmbed(texts);
  if (!neural && !allowHash()) {
    return errorJson(503, "Neural embedder unavailable and hash fallback disabled.", "embedder_unavailable");
  }
  recordEmbed(texts.length, chars, Boolean(neural));
  const vectors = neural ? neural.vectors : texts.map((t) => embed(t));
  const model = neural ? neural.model : "hash-384";
  return json({
    object: "list",
    data: vectors.map((v, index) => ({
      object: "embedding",
      index,
      embedding: Array.from(v),
    })),
    model,
    usage: { prompt_tokens: Math.ceil(chars / 4), total_tokens: Math.ceil(chars / 4) },
  });
}

export async function embedServiceFetch(req: Request): Promise<Response> {
  const t0 = performance.now();
  embedMetrics.in_flight++;
  embedMetrics.in_flight_peak = Math.max(embedMetrics.in_flight_peak, embedMetrics.in_flight);
  try {
    const res = await routeEmbedService(req);
    let code: string | undefined;
    if (res.status >= 400) {
      try { code = (await res.clone().json())?.error?.code; } catch { /* keep http code */ }
    }
    recordRequest(new URL(req.url).pathname.replace(/\/+$/, "") || "/", res.status, performance.now() - t0, code);
    return res;
  } finally {
    embedMetrics.in_flight--;
  }
}

async function routeEmbedService(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const snapshot = () => embedHealthSnapshot(Boolean(embedServiceKey()), allowHash(), { max_inputs: MAX_INPUTS, max_chars: MAX_CHARS });
  if (req.method === "GET" && path === "/") {
    // HTML dashboard at the https (443) root; JSON lives at /health.
    if (url.searchParams.get("format") === "json") return json(snapshot());
    return new Response(embedHealthHtml(snapshot()), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (req.method === "GET" && (path === "/health" || path === "/healthz")) {
    return json(snapshot());
  }
  if (req.method === "GET" && path === "/.well-known/kono-embeddings") {
    const proof = await discoveryProof(req.headers.get("x-kono-discovery-challenge"));
    return json({
      service: "kono-embeddings",
      version: VERSION,
      model: servedModel(),
      dims: DIM,
      auth: embedServiceKey() ? "bearer" : "none",
      endpoints: { embeddings: "/v1/embeddings", models: "/v1/models", health: "/health" },
      ...(proof ? { proof } : {}),
    });
  }
  if (path.startsWith("/v1/")) {
    if (!authorized(req)) return errorJson(401, "Unauthorized: invalid or missing bearer key.", "unauthorized");
    if (req.method === "GET" && path === "/v1/models") {
      return json({
        object: "list",
        data: [{ id: servedModel(), object: "model", owned_by: "kono-embeddings" }],
      });
    }
    if (req.method === "POST" && path === "/v1/embeddings") return handleEmbeddings(req);
  }
  return errorJson(404, `No route for ${req.method} ${path}`, "not_found");
}

/** Boot env for the dedicated instance. The app/test suites run with
 *  KONO_EMBED_LOCAL=0 (hash-only, no model download); if that env leaks
 *  into this service (shared env group, copied .env, blueprint sync) the
 *  embedding instance silently serves hash-384 — or 503s outright with
 *  KONO_EMBED_SERVICE_ALLOW_HASH=0 — and the deploy looks broken. This
 *  process exists to run the neural model, so boot forces it on, keeps
 *  it resident (no 15s idle-unload reload cycle), prewarms in the
 *  background, and raises the app-tuned memory-governor thresholds so a
 *  resident model (~190-260 MB on its own 512 MB host) is not shed. */
export function prepareEmbedServiceEnv(): void {
  if (Deno.env.get("KONO_EMBED_LOCAL") === "0") {
    console.warn("KONO_EMBED_LOCAL=0 inherited by kono-embeddings; overriding to 1 (dedicated embedding instance)");
  }
  Deno.env.set("KONO_EMBED_LOCAL", "1");
  const defaults: Record<string, string> = {
    KONO_EMBED_IDLE_UNLOAD_MS: "0",
    KONO_EMBED_PREWARM: "1",
    KONO_MEM_WARN_MB: "400",
    KONO_MEM_SHED_MB: "440",
    KONO_MEM_CRITICAL_MB: "475",
  };
  for (const [k, v] of Object.entries(defaults)) {
    if (!Deno.env.get(k)?.trim()) Deno.env.set(k, v);
  }
}

if (import.meta.main) {
  prepareEmbedServiceEnv();
  prewarmNeuralEmbed();
  const port = Number(Deno.env.get("PORT") ?? 8001);
  const listenPort = Number.isFinite(port) && port > 0 ? port : 8001;
  console.log(`kono-embeddings listening on :${listenPort} model=${servedModel()} auth=${embedServiceKey() ? "bearer" : "none"}`);
  Deno.serve({ hostname: "0.0.0.0", port: listenPort }, embedServiceFetch);
}
