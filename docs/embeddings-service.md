# Embedding engine as a separate service

The neural embedder (ONNX MiniLM) is 190–260 MB resident. In the app
process that competes with chat on a 512 MB host and OOM-restarts the
router. So the embedding engine is its own deployable service —
`embed-service/` — and the app **auto-discovers and uses it**. The
app process then never loads ONNX at all (set `KONO_EMBED_LOCAL=0`
on the app to make that absolute; the fallback becomes hash-384).

```
kono-router (app)                      kono-embeddings (service)
  RAG / embed tool ──discovery──▶  GET  /.well-known/kono-embeddings
                   ──embeddings─▶  POST /v1/embeddings   (MiniLM ONNX)
  fallback: local neural → hash-384     GET  /health, /v1/models
```

## Deploy

**Render (blueprint):** `render.yaml` already defines both services.
Syncing the blueprint creates `kono-embeddings` (Dockerfile.embed,
free plan) next to `kono-router`, generates a shared `KONO_EMBED_KEY`
(env group `kono-embed-auth`), and wires the app's
`KONO_EMBED_SERVICE_URL` from the sibling service's host. Nothing
else to configure. Note the second free service cold-starts after
idle; the first embed during spin-up falls back locally and the next
one uses the service.

**Any Docker host:**

```bash
docker build -f Dockerfile.embed -t kono-embeddings .
docker run -e PORT=8001 -e KONO_EMBED_KEY=<shared-secret> -p 8001:8001 kono-embeddings
```

**Local dev (no Docker):**

```bash
deno task start:embed        # listens on :8001
deno task smoke:embed        # health + discovery + one embed call
```

The app running locally finds `http://localhost:8001` automatically.

## How the app finds it

Discovery (`toolbox/embed-client.ts`) probes candidates in order and
uses the first that answers; results are cached (positive 5 min,
negative 60 s) and re-probed after failures, so **deploying the
service later is picked up without restarting the app**:

1. `KONO_EMBED_URL` — explicit OpenAI-compatible endpoint (base URL
   or full `.../v1/embeddings`; no discovery document required).
2. `KONO_EMBED_SERVICE_URL` — explicit kono-embeddings base URL or
   bare host (render.yaml wires this from the sibling service).
3. `KONO_EMBED_DISCOVERY_URLS` — comma-separated base URLs to probe.
4. Sibling hostnames derived from `RENDER_EXTERNAL_HOSTNAME`
   (`kono-router.onrender.com` → `kono-router-dev.onrender.com`
   first — the live `kono-router-embedding` service's URL slug is
   `dev` — then `kono-router-embedding.…`, `kono-embeddings.…`,
   `kono-router-embeddings.…`, `kono-embed.…`). The dev slug is
   probed ahead of explicit env candidates (proof still required;
   explicit candidates remain fallback), and health/root links use
   the actual discovered URL. Guessed names are
   only trusted when `KONO_EMBED_KEY` is set **and** the service
   proves it holds the same key: the probe sends a random
   `x-kono-discovery-challenge`, the service returns
   `proof = HMAC-SHA256(key, challenge)`. A stranger who registered
   the guessed name cannot pass, so texts never go to them.
5. `http://localhost:8001` (`KONO_EMBED_LOCAL_PORT` to change).

Candidates 2–5 must return a valid discovery document from
`GET /.well-known/kono-embeddings`. `KONO_EMBED_DISCOVERY=0` disables
auto-discovery/probing (explicit `KONO_EMBED_URL` still works).

Fallback chain per embed call: **remote service → local neural →
hash-384**. The model that produced each vector is recorded
(`embed_model`), so vector spaces never silently mix; if the service
degrades to hash-384 it says so in the response `model`.

Current state is visible in the app's `GET /health` under
`embeddings` (mode, endpoint, source, model, last error — never the
key).

## Service API

| Route | Auth | Notes |
|---|---|---|
| `GET /health`, `/healthz` | public | model, dims, neural loaded, memory |
| `GET /.well-known/kono-embeddings` | public | discovery doc + optional HMAC proof |
| `GET /v1/models` | bearer if key set | OpenAI-shaped model list |
| `POST /v1/embeddings` | bearer if key set | `{model?, input: string \| string[]}` → OpenAI-shaped `{data:[{index, embedding}], model, usage}`; max 256 inputs / 200k chars |

The requested `model` is advisory: the service serves one model and
always reports the model that actually produced the vectors.

## Settings

See `.env.example`. The important ones:

| Variable | Where | Meaning |
|---|---|---|
| `KONO_EMBED_KEY` | both, same value | bearer auth + discovery proof |
| `KONO_EMBED_SERVICE_URL` | app | pin the service (skips guessing) |
| `KONO_EMBED_URL` | app | any OpenAI-compatible endpoint instead |
| `KONO_EMBED_LOCAL` | app | `0` = never load ONNX in the app |
| `KONO_EMBED_LOCAL_MODEL` | service | HF model id (default `Xenova/all-MiniLM-L6-v2`, 384 dims) |
| `KONO_EMBED_CACHE_DIR` | service | model download cache (~23 MB) |
| `KONO_EMBED_SERVICE_ALLOW_HASH` | service | `0` = 503 instead of hash-384 degrade |
| `PORT` | service | listen port (default 8001) |
