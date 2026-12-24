# Kono Router

Kono Router is a Deno/Hono service and browser dashboard for routing OpenAI-compatible chat requests across a broad model/provider catalog. It ranks and races upstream candidates, normalizes provider responses, exposes an optional server-managed tool loop, and adds persistence, learning, tracing, agent protocols, images, and a workspace-oriented UI.

The server is a standalone Deno application: there is no frontend bundler or generated application build. `main.ts` composes middleware and route modules; the dashboard is served from `index.html`, `ui/`, and `ui/dashboard.css`.

## Contents

- [Highlights](#highlights)
- [System overview](#system-overview)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [HTTP API](#http-api)
- [Routing and model lanes](#routing-and-model-lanes)
- [Tool plane](#tool-plane)
- [Agents and protocol adapters](#agents-and-protocol-adapters)
- [State, learning, and observability](#state-learning-and-observability)
- [Dashboard](#dashboard)
- [Repository map](#repository-map)
- [Development and tests](#development-and-tests)
- [Deployment and security notes](#deployment-and-security-notes)
- [Troubleshooting](#troubleshooting)

## Highlights

- **Adaptive model routing:** virtual lanes (`free:auto`, `free:fast`, `free:smart`, `free:code`, `free:reasoning`, and `free:tools`) plus provider-qualified model IDs.
- **Resilient dispatch:** candidate ranking, hedged/raced attempts, provider breakers, protocol negotiation, and response validation. When every upstream fails, the default contract reports degradation rather than inventing an answer.
- **Optional tool execution:** OpenAI-compatible tool schemas, argument parsing/repair, bounded execution, direct tool execution, and chat-driven tool rounds.
- **Agents and interoperability:** a multi-agent run API, a DAG-style agent compiler, MCP, A2A, and an OpenAI Responses adapter.
- **Operational state:** Deno KV or Turso-backed persistence, a provider and tool learning layer, request traces, health/catalog endpoints, and scheduled probes.
- **Browser dashboard:** four views—Chat, Media, Tools, Traces—with a shared Settings drawer and workspace/Studio inside Chat.
- **Developer code index:** generated feature/file/symbol/route/test map and a CLI/MCP interface for navigating the repository.

## System overview

At a high level:

```text
Client or browser UI
        │ OpenAI-compatible HTTP / SSE
        ▼
main.ts (Hono middleware and route registration)
        ├── routes/chat/* ──► normalize, classify, rank, hedge and dispatch
        │                         │
        │                         ├── engine/providers, ranking, breakers, learning
        │                         ├── engine/dispatch (protocol/SSE parsing and wire checks)
        │                         └── tool-plane + toolbox (optional bounded agent loop)
        ├── routes/tools, agents, images, conversations, feedback, ...
        └── state.ts ──► Turso, Deno KV, or volatile memory fallback
```

### Chat request lifecycle

1. The chat route normalizes messages and request options, identifies the requested lane/task, and resolves client tools or router-managed tools.
2. The routing mesh profiles and ranks configured candidates using provider/model metadata and observed latency, reliability, capability, and tool results. Provider breakers and cached catalog state inform the attempt pool.
3. Dispatch races or hedges upstream attempts, negotiates compatible request/stream formats when needed, parses SSE/JSON/text deltas, and rejects malformed or degraded wire payloads before they become normal assistant history.
4. If router-managed tools are enabled for the request, tool calls are parsed and schema-checked, executed under per-call and per-request limits, and returned to the model for bounded follow-up rounds. Client-owned tool calls remain the client's responsibility.
5. The response, trace, and relevant outcome/feedback update operational and learning state. Streaming uses SSE; buffered calls return JSON.

`free:auto` selects a lane based on the request. Other `free:*` IDs request a particular routing mode. The aliases are routing policies, not promises that a specific provider or model will serve a request.

### Resilience contract

Chat routing is designed to finish its candidate sweep rather than fail at the first unavailable endpoint. If no upstream produces a valid completion, the default response is an honest degraded completion (`kono.degraded` and `X-Kono-Degraded: 1`); streaming requests carry the degraded status in-band because the SSE response may already have started. Set `KONO_STRICT_ERRORS=1` to return strict upstream error responses instead. Image generation has a separate contract: it sweeps available backends, returns a generated image when one succeeds, and otherwise responds with HTTP `503` and `kono.still_processing` rather than fabricating an image.

## Quick start

### Requirements

- Deno **2.9.6** (the version used by the included Dockerfile).
- Network access for Deno to resolve the declared npm dependencies on first run.

### Run locally

```sh
git clone https://github.com/Ziggyware/kono-router.git
cd kono-router
deno task start
```

The server binds to `0.0.0.0` and uses `PORT` when set, otherwise port `8000`.

- Dashboard: <http://localhost:8000/>
- Health: <http://localhost:8000/health>
- API reference: <http://localhost:8000/docs>
- OpenAPI document: <http://localhost:8000/openapi.json>
- Pricing and changelog: `/pricing` and `/CHANGES.md`

For file-watching development:

```sh
deno task dev
```

The service starts without external provider keys; configured public/provider endpoints and the local fallback behavior determine what is available. Optional credentials and durable storage are described below.

## Configuration

Set environment variables in the shell, container, or hosting platform. The project does not require a checked-in `.env` file. Never commit real API keys or admin secrets.

### Core settings

| Variable | Default / behavior |
| --- | --- |
| `PORT` | `8000`. HTTP listen port; container platforms can supply their assigned port. |
| `ROUTER_API_KEY` | Optional bearer-token gate for `/v1/*`. When configured, a valid `Authorization: Bearer …` token bypasses the 50-requests/day/IP free allowance; requests still pass through the per-isolate rate limiter. No token uses the free allowance, and an invalid supplied token returns `401`. When unset, this auth gate is not enabled. |
| `ADMIN_SECRET` | Admin guard value sent as `x-admin-secret`. **Fail-closed:** admin routes and admin tools require it, and with no secret configured (unset/empty) they refuse every request — there is no open admin tier. Non-admin routes are unaffected. Set it on every host that needs admin access, including the dev host; a host without it simply has no admin surface. |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | Optional remote libSQL/Turso storage. |
| `OPENROUTER_API_KEY` / `OPENROUTER_API_KEYS` | Optional OpenRouter credential(s); multiple keys can be comma-separated and are selected with key-health tracking. |
| `KONO_EMBED_SERVICE_URL` | Base URL (or bare host) of the separate `kono-embeddings` service (`embed-service/`, `Dockerfile.embed`). The embedding engine deploys separately from the app so ONNX memory never lands in the app process; the app also auto-discovers it (sibling hostname with shared-key proof, then `localhost:8001`) — see `docs/embeddings-service.md` and `.env.example`. `render.yaml` wires this automatically. Any OpenAI-compatible endpoint (full `.../v1/embeddings`) also works here; without a remote service, vector tools use the local neural embedder, then hash-384. |
| `KONO_EMBED_MODEL` / `KONO_EMBED_KEY` | Optional remote embedding model and bearer key (set the same `KONO_EMBED_KEY` on app and embedding service; it also verifies auto-discovery). Model defaults to the discovered model. |
| `KONO_EMBED_LOCAL` | Local neural embeddings: `1` (default) loads a small ONNX sentence-transformer at runtime, `0` disables it (hash-384 only). |
| `KONO_EMBED_LOCAL_MODEL` | Local model id (default `Xenova/all-MiniLM-L6-v2`, 384 dims, ~23 MB quantized). Any Hugging Face `feature-extraction` model works, e.g. `Xenova/bge-small-en-v1.5`. Inserted between the remote endpoint and hash-384 in the embedding chain. |
| `KONO_EMBED_CACHE_DIR` | Where the local model downloads/installs itself on first use (default `<repo>/.cache/transformers`, ~23 MB, gitignored). Also `KONO_EMBED_LOCAL_TIMEOUT_MS` bounds first load (default 60000). |

### Routing and tool tuning

| Variable | Default / behavior |
| --- | --- |
| `KONO_TOOLS` | Tool plane enabled unless set to `0`. |
| `KONO_TOOL_ROUNDS` | Default chat tool-round cap is `32`, clamped to `0–128` (large multi-file builds can raise `kono_rounds` well past the old 32-round ceiling); a request can override it with `kono_rounds`. |
| `KONO_HISTORY_COMPRESS` | Chat-history compaction on unless set to `0`. Over-budget transcripts keep system prompts, the first user turn, tool-call pairs and the newest turns verbatim; older middle turns are importance-selected (recency, role, error/code/decision landmarks) and summarized into a rolling digest, with head+tail elision for oversized messages (`engine/history-compress.ts`). Runs at chat setup and before every tool round; transcripts already inside the budget are byte-for-byte untouched. |
| `KONO_HISTORY_BUDGET_TOKENS` | Approximate token budget for the messages sent upstream; default `40000`, applied whenever the transcript is re-sent. |
| `KONO_HISTORY_RECENT_TOKENS` | Newest conversation turns always kept verbatim during compaction; default `8000`. |
| `KONO_HISTORY_MESSAGE_TOKENS` | Per-message cap once compaction triggers — longer messages keep head and tail with a labeled middle omission; default `4000`. |
| `KONO_IDLE_MS` | Chat transport heartbeat interval (not a generation deadline), default `15000` ms, clamped to `50–60000`. |
| `KONO_RATE_BURST` | Per-isolate token-bucket burst, default `120` requests. |
| `KONO_RATE_REFILL` | Per-isolate token-bucket refill, default `8` requests/second. |
| `KONO_STRICT_ERRORS` | Set to `1` to return strict upstream errors rather than the normal degraded response. |
| `KONO_STALL_ROUNDS` | Continuation rounds for detected incomplete/stalled replies; default `2`, clamped to `0–6`. |
| `KONO_MAX_OUTPUT_TOKENS` | Default output-token budget for artifact-style requests when the caller provides no token limit; default `8192`, clamped to `64–65536`. Set to `0` to disable this default. |
| `KONO_UPSTREAM_UA` | Optional User-Agent value for outgoing upstream requests. |
| `MESH_SWEEP_MODELS_PER_ENDPOINT` | Number of model hints considered per endpoint during candidate sweep; default `3`. |

### Tool speciation

Forged-tool evolution is enabled unless `KONO_SPECIATION=off`. Its main controls are `KONO_SPECIATION_MUTATOR` (model used for mutations), `KONO_SPECIATION_MAX_VARIANTS` (default `4`), `KONO_SPECIATION_MIN_CALLS` (default `30`), `KONO_SPECIATION_RETIRE_CALLS` (default `50`), `KONO_SPECIATION_CHAMPION_FLOOR` (default `0.7`), `KONO_SPECIATION_CYCLE_BUDGET` (default `3`), and `KONO_SPECIATION_PROBE_MS` (default `2000`). The hourly evolution job is also subject to this enabled flag.

### Persistence selection

`state.ts` selects storage in this order:

1. **Turso/libSQL** when `TURSO_DATABASE_URL` is set and the connection succeeds.
2. **Deno KV** when available.
3. **Process-memory KV** as a last-resort fallback.

The memory backend is volatile and is lost when the process restarts. A configured but unavailable Turso store falls back and reports a warning rather than silently claiming remote durability. Inspect the active backend at `GET /v1/storage/status` and in the health response.

## HTTP API

`openapi.json` is the detailed source of request/response schemas. `/docs` renders it with Scalar. All documented API paths are registered in the route modules below.

### Chat example

```sh
curl http://localhost:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer ${ROUTER_API_KEY}" \
  -H 'x-kono-session: demo-session' \
  -d '{
    "model": "free:auto",
    "messages": [{"role":"user","content":"Explain why leaves change color."}]
  }'
```

If `ROUTER_API_KEY` is configured, include the same bearer header on every `/v1/*` call; if it is unset, omit it. To request SSE, add `"stream": true`. `x-kono-session` scopes stateful tools and conversation data; use a distinct value per tenant/session rather than relying on the `shared` fallback.

A request can ask the router to execute its own tools:

```json
{
  "model": "free:auto",
  "messages": [{"role":"user","content":"Compute 23 times 19, then explain it."}],
  "tools": "auto",
  "kono_rounds": 8
}
```

The server accepts standard chat fields such as `model`, `messages`, `stream`, `temperature`, `max_tokens`, `max_completion_tokens`, `top_p`, `top_k`, `top_a`, `min_p`, `frequency_penalty`, `presence_penalty`, `repetition_penalty`, `seed`, `stop`, `logit_bias`, `reasoning_effort`, `reasoning`, `tools`, `tool_choice`, `parallel_tool_calls`, and `response_format`, along with Kono-specific controls. `max_tokens` and `max_completion_tokens` are bounded to 1–32,768. The Settings UI exposes common sampling, response-format, tool-choice, and provider reasoning options; the server bounds numeric values and normalizes structured inputs before provider dispatch. Provider support varies, so an upstream may ignore an option or reject it. Common Kono extensions include `kono_tools`, `kono_rounds`, `kono_builder`, `kono_continue`, `kono_continue_rounds`, `kono_preamble`, and `kono_tests`; see the OpenAPI spec for the request schema and `routes/chat/sampling.ts` for normalization. Legacy `nokey_*` body/header aliases are still normalized for compatibility.

### Image generation

`POST /v1/images/generations` accepts an OpenAI-style prompt, optional `model`, `size`, `n` (1–4), `response_format` (`url` or `b64_json`), `steps` (1–50), `cfg_scale` (0–30), `sampler_name` (up to 48 characters), and `seed` (0–2147483647). Built-in model IDs are `kono-image` (Pollinations Turbo, the default), `kono-image-flux` (Pollinations Flux), and `kono-image-horde` (AI Horde); configured OpenAI-standard image backends can also be discovered. The default model walks the fallback chain; an explicitly selected backend runs alone unless `fallback: true` is supplied. AI Horde honors steps, guidance scale, sampler, and seed; Pollinations honors seed but not the quality controls. When `n` is greater than one, a supplied seed increments for each image. Discovered OpenAI-standard image backends currently receive prompt/model/size with a fixed one-image count, so they ignore the configured seed and quality options.

```sh
curl http://localhost:8000/v1/images/generations \
  -H 'Content-Type: application/json' \\
  -d '{"model":"kono-image","prompt":"A watercolor heron in a Louisiana marsh","size":"1024x1024","n":1,"response_format":"url"}'
```

If a sweep produces no image, the API returns HTTP `503` with `kono.still_processing` and `X-Kono-Still-Processing: 1`; it never returns a fabricated placeholder. Admin-guarded `POST /v1/images/probe` tests discovered image backends and may spend upstream quota.

### Direct tool execution

`GET /v1/tools` lists available tools, schemas, learned skill telemetry, the active session namespace, and a wire projection. Pass `?flavor=openai`, `openai-strict`, `anthropic`, or `gemini`; `?schemas=0` omits parameter schemas.

```sh
curl http://localhost:8000/v1/tools/execute \
  -H 'Content-Type: application/json' \
  -H 'x-kono-session: demo-session' \
  -d '{"name":"calculate","arguments":{"expression":"(23*19)+14"}}'
```

Batch calls can be sent as `{ "calls": [...] }` (at most 16 calls per request). Stateful calls run in order (so a write can precede a read); pure calls can run concurrently. Results include individual status, timing, validation/repair diagnostics, and a trace ID.

### Endpoint groups

| Area | Principal routes |
| --- | --- |
| Inference | `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/images/generations`; admin-guarded `POST /v1/images/probe` |
| Status and models | `GET /health`, `GET /v1/models`, `GET /v1/storage/status` |
| Tools | `GET /v1/tools`, `POST /v1/tools/execute`; admin-guarded forge and speciation routes under `/v1/tools/*` |
| Tracing and feedback | Admin-guarded `GET /v1/traces`, `/v1/traces/live`, `/v1/traces/{id}`; `POST /v1/feedback` |
| Agent interfaces | `POST /v1/agent/run`, `POST /v1/agent/compile`, `POST /mcp`, `POST /a2a`, `GET /.well-known/agent-card.json` |
| Conversations | `GET/PUT /v1/conversations/current`, `GET/POST /v1/conversations`, `GET/DELETE /v1/conversations/{id}` |
| Dashboard and docs | `/`, `/ui/{file}`, `/pricing`, `/docs`, `/openapi.json`, `/forge-docs`, `/CHANGES.md` |

Routes marked **admin-guarded** require a configured `ADMIN_SECRET` plus a matching `x-admin-secret` header. The guard is fail-closed: when `ADMIN_SECRET` is unset or empty on the server, admin routes refuse with `403` ("Admin routes are disabled: configure ADMIN_SECRET on the server.") and admin tools stay hidden and refuse to execute. This applies to every deployment, including the dev host — set `ADMIN_SECRET` there too if you need forge/speciation/traces/RAG-backfill/tool-disable or the dashboard's admin panels on it. Non-admin routes (chat, models, ordinary tools) work without it. The router API key and admin secret are separate controls; `KONO_ADMIN_KEY` is not read anywhere.

Admin credential source of truth (`engine/admin-password.ts`): the env
`ADMIN_SECRET` (trimmed centrally) **or** a saved admin password stored in KV
as salted scrypt, never plaintext. `POST /v1/admin/password` bootstraps the
first password when no credential exists (gated on the router API key when
one is configured) and changes it with the current credential; the env
secret keeps working alongside a saved password and takes precedence for
recovery. `GET /v1/admin/password/status` reports the source only. The
Tools tab has an Admin password disclosure that verifies before claiming
success. Refusals name both remedies (configure `ADMIN_SECRET`, or set an
admin password in the Tools tab).

Per-tool disable (`POST /v1/tools/{name}/disable|enable`, admin-guarded) applies instantly in the instance that serves the request: the agent loop checks the shared in-process set on every tool dispatch, so the next call is refused with `TOOL_DISABLED` (or runs again after enable) with no TTL wait. The change also writes through to KV for restart persistence; if that write fails the response says `durable: false` and the change is in-process only. Other instances are **not** instant — they converge on their next KV refresh, at most 30 seconds later.

### Filling the knowledge index after deploy (RAG backfill)

A fresh deploy starts with an **empty** knowledge index: nothing is
searchable until it is indexed. Automatic indexing (chat checkpoints,
tool calls, sampled trace spans) covers everything from deploy onward,
but history — past conversations, the workspace, the catalog, learned
skills — needs one backfill run. Full reference: [docs/rag.md](docs/rag.md).

1. **Start the job** (admin; replace the host and secret):
   ```bash
   curl -X POST https://kono-router.onrender.com/v1/rag/backfill \
     -H 'Content-Type: application/json' \
     -H "x-admin-secret: $ADMIN_SECRET" \
     -H 'x-kono-session: shared' \
     -d '{"sources":["chat","tool","code","docs","trace","eval","catalog","skills"]}'
   ```
   The sources run in that order. `chat`/`tool` are scoped to the
   caller's own owner hash by default, so a backfill never ingests
   another owner's conversations; pass `owner_hash` explicitly only to
   scope to a different owner. The response is `202 { job_id,
   status: "running" }` — the job runs in the background.
2. **Watch progress** by polling the job (or the dashboard RAG panel,
   which polls it for you):
   ```bash
   curl https://kono-router.onrender.com/v1/rag/jobs/<job_id> \
     -H "x-admin-secret: $ADMIN_SECRET" -H 'x-kono-session: shared'
   ```
   Each source reports scanned/indexed/chunks/dupes/errors; the record
   is persisted after every source, so a restart resumes cleanly.
3. **"Done" looks like** `"status": "done"` with `errors: []`,
   `chunks_added` > 0 for the sources that had anything to index, and
   `embed_model` naming the model that embedded them (`eval` always
   reports 0 — there is no durable eval store yet). `GET
   /v1/rag/collections` should then show `rag-chat`, `rag-tool`,
   `rag-code`, `rag-docs`, `rag-trace` with chunks; a second identical
   run is a free no-op (all dupes).
4. **If a job is interrupted**, resume it instead of starting over:
   `POST /v1/rag/backfill {"resume_job_id": "<job_id>"}` continues
   from the persisted cursor. A job that finished with errors can be
   re-run; already-indexed chunks dedupe.
5. **Pause/cancel**: `POST /v1/rag/jobs/<job_id>/pause` stops cleanly
   between items/windows with the checkpoint preserved and the embedder
   unloaded; the boot sweep never resumes a paused job, and resume via
   `resume_job_id` clears the pause. `POST /v1/rag/jobs/<job_id>/cancel`
   is terminal (checkpoint kept, never auto-resumed). `GET /v1/rag/jobs`
   (admin) lists jobs. Backfill also yields automatically while a chat
   run is active (`KONO_BACKFILL_YIELD_TO_CHAT`, default on).
6. **If a collection's model goes stale** (its `embed_model` differs
   from the model the server now uses), repair it with `POST
   /v1/rag/collections/<name>/reindex` — the dashboard shows a warning
   with a one-click reindex for exactly this case.


## Routing and model lanes

`constants.ts` is the server source for virtual lane IDs and route defaults; `ui/config.js` holds browser defaults and is tested against those constants.

| Lane | Intended use |
| --- | --- |
| `free:auto` | Let prompt/task classification choose a routing mode. |
| `free:fast` | Favor fast-response candidates. |
| `free:smart` | General-purpose/agent default lane. |
| `free:code` | Coding and builder-oriented work. |
| `free:reasoning` | Reasoning-focused requests. |
| `free:tools` | Tool-aware candidate ranking. |

The router also accepts provider-qualified model IDs; `/v1/models` reports virtual aliases, image models, and ranked catalog entries. Provider discovery and ranking are implemented primarily in `engine/providers/`, `engine/registry.ts`, `engine/ranking.ts`, and `engine/capabilities.ts`. The candidate path uses endpoint configuration/model hints, measured performance, capability signals, per-provider health/breakers, and task/tool context. Scheduled canary and resurrection probes refresh evidence over time.

A lane is a policy, not a fixed model pin. Use a concrete provider/model ID if a caller must request one specific model, and inspect `/health` or `/v1/models` to see what is currently known.

## Tool plane

The tool plane is a registry and execution kernel rather than a collection of model-specific adapters. It exposes built-ins through OpenAI, strict OpenAI, Anthropic, and Gemini wire projections; it can also parse several text/XML tool-call dialects used by models that do not return standard structured tool calls.

Before execution, arguments pass through a graded JSON/schema repair and validation path. Execution is bounded by call-count, byte, timeout, and concurrency limits; stateful operations are scheduled safely. Tool reliability is recorded and contributes to tool-aware routing.

Built-in families include:

- **Web and HTTP:** search, fetch/extract, and HTTP requests with URL/SSRF protections.
- **Files and workspace:** read/write/list/grep/patch/move/delete, AST-aware symbol/reference operations, checkpoints/restores, project inspection, syntax checks, workspace tests, and build-gate support.
- **Compute:** exact calculator/statistics, JSON/data transforms, text utilities, time, and cryptographic primitives.
- **Memory and retrieval:** namespace-aware memory, graph/forget operations, RAG collections/index/query, embeddings, vector search, and clipboard.
- **Planning and collaboration:** task board, team/subagent orchestration, and built-in router/code-index introspection tools.

`fs_patch` supports exact or whitespace-tolerant replacements, line ranges with a hash precondition, and unified-diff hunks. Unique high-confidence stale anchors can be re-anchored and merged; ambiguous/conflicting matches are rejected. Writes remain atomic at the tool boundary, and the result reports match/repair diagnostics.

Tool operations that hold per-session data use the `x-kono-session` header (aliases are supported by the server). If an external caller omits it, the server uses a shared namespace, so supply a unique session/tenant value for isolation.

### Namespace isolation

Namespaces are an enforced boundary, not a prefix convention. The store
validates every key at construction and refuses an absolute or
foreign-namespace address (`t:<other>`) with `NAMESPACE_DENIED`; the tool
registry resolves namespace-local tools first, then the shared fallback,
and a tool that exists only in another namespace is refused with
`NAMESPACE_DENIED` instead of "unknown tool". Forged tools are keyed by
their forging namespace (from the admin's session header on
`POST /v1/tools/forge`); pre-existing global forged tools remain the
shared fallback visible to all namespaces, and a forge with no session
header lands in "shared". Tool skill records are namespaced the same way.
`GET /v1/tools` lists only the caller's namespace plus shared tools.
Global rows (catalog, models, learning, lessons) and owner-keyed
conversations/checkpoints are unaffected.

The namespace is a self-asserted session header, not authenticated
identity: the boundary guarantees isolation between distinct normalized
namespaces, it does not authenticate who you are, so do not store
sensitive information in shared memory — and do not rely on a namespace
to keep a secret from someone who can present the same header.

## Agents and protocol adapters

- **`POST /v1/agent/run`** performs a plan → parallel worker execution → verification → synthesis flow and can stream progress using the agent-run protocol.
- **`POST /v1/agent/compile`** retrieves relevant tools, samples/ranks structured plans, schedules a tool DAG, and joins the results into an answer. Its subcalls use the router's own chat/tool pipeline.
- **MCP:** `/mcp` is a stateless Streamable HTTP JSON-RPC endpoint; it exposes the tool registry and execution.
- **A2A:** `/a2a` provides JSON-RPC task operations; `/.well-known/agent-card.json` advertises the agent and skills.
- **OpenAI Responses:** `POST /v1/responses` adapts Responses-style input and chained response IDs over the chat-completions pipeline.

The `compiler/`, `host/`, `routes/agent-run/`, and `routes/protocols/` trees contain the corresponding implementations.

## State, learning, and observability

### State

Persistent and cached state includes model/endpoint observations, learning cells/arms/lessons, tool skill records, forged tools and variants, image state, conversations, workspace namespaces, and other route data. The storage backend is selected at startup; see [Persistence selection](#persistence-selection). Some caches are isolate-local and hydrated from KV with stale-while-revalidate behavior.

The browser dashboard keeps UI preferences and its working chat state in local storage. Its chat session ID is sent as `x-kono-session`; the server conversation endpoints provide a separate snapshot/library surface.

### Learning

The routing/learning system combines candidate evidence and adaptive statistics such as discounted reliability posteriors, latency estimates, contextual task classes, strategy arms, and verified lessons. `POST /v1/feedback` joins user feedback (for example thumbs, regenerate, edit, abandon) to a decision by trace ID. Learning and tool outcomes influence later candidate/strategy selection; they do not bypass response validation.

### Traces and health

Requests create trace/span records with routing decisions, tool events, and timing. `traceparent` is accepted and propagated; spans are mirrored to the OpenTelemetry API. An isolate-local ring retains up to 256 recent traces for the dashboard and trace API. Request/response bodies are capped at 32,000 characters in that local trace record and are not exported to OpenTelemetry. Trace inspection and live SSE tail endpoints are admin-guarded (fail-closed without a configured `ADMIN_SECRET`); treat captured request/response data as sensitive. `/health` reports runtime, storage/auth configuration, provider/catalog coverage, and lane health; `/v1/storage/status` reports persistence durability explicitly. Where `Deno.cron` is available, the server schedules canary probes every 30 minutes, resurrection probes every 10 minutes, and tool evolution hourly (the evolution cycle honors the speciation kill switch).

## Dashboard

The root page uses restrained semantic color, square controls, system fonts, and four views:

- **Chat:** streaming, attachments, model selection, comparison, app builder, and session-scoped workspace with [editor adornments, rules and value inspection](docs/editor.md).
- **Media:** image generation.
- **Tools:** tool execution, definitions, and diagnostics.
- **Traces:** admin-guarded request history and span inspection.

Settings contains Appearance, Conversation, Source boosting, Generation, Connection, Data, and About. [Source boosting](docs/improvement.md) supports files, folders and entire workspaces with [configurable priorities and profiles](docs/boosting.md), opt-in continuous application and traversable local change history. [Pixel diagnostics](docs/pixel-diagnostics.md) attach actual corner/center/custom image colors and capture provenance to app_debug. Conversation preferences control send keys, draft persistence, follow-scroll, timestamps, spelling, reading width, comparison size, and request timeout. They are validated at load and saved on this device; unavailable browser storage is reported rather than silently claiming success. See [interface settings and migration](docs/interface.md).

UI scripts remain ordered in `index.html`; no bundler is required. `ui/config.js` owns generation defaults, `ui/preferences.js` owns conversation defaults and validation, and `ui/preferences-view.js` derives their controls. `ui/minimal.css` owns the simplified geometry; `ui/palette.css` owns the light/dark semantic colors and control states over the retained responsive workspace layout.

## Repository map

| Path | Responsibility |
| --- | --- |
| `main.ts` | Hono app assembly, middleware, route registration order, scheduled jobs, listen entry point. |
| `state.ts`, `constants.ts`, `types.ts`, `hydrate.ts`, `catalog-sync.ts` | Shared state/contracts, model/default constants, KV selection, cache hydration, catalog sync. |
| `routes/` | HTTP handlers for chat, tools, agents/protocols, models, conversations, images, feedback, pages, and traces. |
| `engine/` | Provider registry/discovery, capability analysis, ranking, dispatch, wire hygiene, learning, breakers, mesh/tools, speciation, and stall/continuation logic. |
| `tool-plane/`, `schema/`, `tools.ts`, `tools-text.ts` | Tool registry/projections, argument parsing and JSON Schema validation/repair, execution and skill tracking. |
| `toolbox/` | Composable built-in tools for compute, web, files/workspace, memory/RAG/vector, tasks, teams, tests, and code indexing. |
| `host/`, `compiler/` | Multi-agent decomposition/execution adapters and tool-DAG planning/compilation. |
| `learning/`, `math/` | Contextual learning/posterior/reward algorithms and numerical primitives. |
| `ui/`, `index.html`, `docs.html`, `openapi.json` | Browser dashboard, API docs, and OpenAPI contract. |
| `tests/` | Deno unit/integration, routing, protocol, tool, UI/source-contract, workspace, and code-index tests. |
| `code-index/`, `CODE_INDEX.md` | AST/index tooling and generated repository map. |
| `services.json` | Configured service/provider endpoint metadata used by the routing registry. |

For a deeper generated map of features, source files, exports, routes, and tests, start at [`CODE_INDEX.md`](CODE_INDEX.md). It is generated—do not hand-edit it.

## Test CLI (from your computer)

`cli/kono.ts` is a zero-dependency Deno CLI for testing a KONO router
from your own machine; `cli/kono.ps1` is the PowerShell wrapper.
Zero config files — environment only: `KONO_URL` (default
`https://kono-router.onrender.com`), `KONO_KEY`, `KONO_ADMIN_SECRET`
(secrets are never printed). Every command accepts `--json`;
transient 502/503/504/429 responses retry with backoff.

Windows / PowerShell, one-time setup:

```powershell
irm https://deno.land/install.ps1 | iex   # if deno is not installed
git clone https://github.com/Ziggyware/nokey-router.git
cd nokey-router
$env:KONO_KEY = "<router key>"
$env:KONO_ADMIN_SECRET = "<admin secret>"
.\cli\kono.ps1 health
```

To keep the keys across sessions, add the two `$env:` lines to your
PowerShell profile (`notepad $PROFILE`). Then:

```powershell
.\cli\kono.ps1 chat "hello" --lane fast
.\cli\kono.ps1 providers
.\cli\kono.ps1 tools
.\cli\kono.ps1 traces --limit 20
.\cli\kono.ps1 rag
.\cli\kono.ps1 rag pause
.\cli\kono.ps1 test
.\cli\kono.ps1 bench "say hello" --n 5
```

`chat` prints one provider stream row per attempt in the dashboard
format (`first8 ... latest24    name:(total)`) plus failover events;
`test` runs a smoke suite (health, models, chat round-trip, stream
shape, tool call, admin status) and exits 1 on any failure. On any
platform with Deno: `deno task kono health`.

## Development and tests

```sh
deno task check       # Type-check the server, routes, toolbox, code-index, and tests
deno task test        # Run the Deno test suite
deno task index       # Rebuild CODE_INDEX.md and the local .code-index cache
deno task index:check # Verify CODE_INDEX.md is up to date
```

Useful index commands:

```sh
deno task idx overview
deno task idx query "how are tool arguments repaired" --source
deno task idx feature tool-plane-core
deno task idx file routes/chat/setup.ts
deno task idx symbol toolbox/edit.ts#fuzzyReplaceBlock --source
deno task idx routes
deno task idx cycles
deno task idx split-plan
deno task idx mcp
```

The index CLI emits compact, byte-bounded results by default; use `--json`, `--source`, `--max-bytes N`, and `--k N` as needed. `deno task build` is intentionally a no-op because this is a standalone Hono/Deno entry point, not a Fresh bundle.

Run one test file while iterating:

```sh
deno test --unstable-kv -A tests/tools_test.ts
```

Tests that exercise live provider availability can be environment-dependent; use the focused offline/unit tests when debugging a specific subsystem. The libSQL/Turso KV integration tests are skipped unless `KONO_TEST_TURSO_URL` points to a test server. `deno task test` performs Deno checking before execution, so a type-check failure will stop the task before tests run.

## Deployment and security notes

- The included Dockerfile pins Deno 2.9.6, installs dependencies with `deno install`, and starts `deno task start`. It binds `$PORT` or `8000` on `0.0.0.0`. A local container can be built and run with:

  ```sh
  docker build -t kono-router .
  docker run --rm -p 8000:8000 \
    -e PORT=8000 \
    -e ROUTER_API_KEY="$ROUTER_API_KEY" \
    -e ADMIN_SECRET="$ADMIN_SECRET" \
    kono-router
  ```

  Add Turso variables to the container environment when you need remote durable storage.
- For durable state on ephemeral hosts, configure Turso. Deno KV is persistent where the host provides it; process-memory fallback is not.
- Set `ROUTER_API_KEY` and `ADMIN_SECRET` on a public deployment — and `ADMIN_SECRET` on the dev host too, or its admin routes/tools stay disabled (fail-closed). Keep them server-side; do not put the admin secret into a public web bundle. The dashboard stores connection credentials in browser local storage, so only enter secrets on trusted devices.
- CORS is configured for `*`; deployments that require a narrower origin policy should adjust the middleware in `main.ts`.
- The per-isolate token bucket defaults to a burst of 120 and refill of 8 requests/second. When a router API key is configured, unauthenticated requests also consume the 50/day/IP free allowance.
- The main server task runs with Deno's `-A` permissions. Review the container/runtime trust boundary and environment secrets before deploying it with broad filesystem/network permissions.
- Stateful built-ins use caller-provided namespaces. External API clients should always send a unique `x-kono-session`; omitting it uses `shared`.
- Request bodies are limited to 512 KiB by default; chat, tool execution, and conversation routes allow up to 5 MB.

## Troubleshooting

| Symptom | Checks |
| --- | --- |
| Dashboard opens but requests fail | Confirm the Router URL in Settings, `PORT`, CORS, and any `ROUTER_API_KEY`; try `/health` and the browser developer console. |
| `401` from `/v1/*` | Check the `Authorization: Bearer` value against `ROUTER_API_KEY`. |
| `429` from the free tier | Supply a valid configured Router API key or wait for the UTC daily allowance to reset; a wrong key does not count as anonymous access. |
| Chat returns a degraded answer | Inspect `/health`, recent traces, provider status, and upstream credentials/network availability. Degraded output means no valid upstream answer was fabricated. |
| Tool state appears shared or missing | Send a stable, unique `x-kono-session`; check `/v1/storage/status` and whether the selected backend is durable. |
| State disappears after restart | Configure/repair Turso or run on a host with persistent Deno KV; process-memory fallback is volatile. |
| No built-in tool calls in chat | Check that `KONO_TOOLS` is not `0`, `tools: "auto"` or `kono_tools` is set, and `kono_rounds` is above zero. |
| Catalog seems stale | Inspect `/health`, model discovery logs, and the server-side provider configuration; scheduled probes remain automatic. |

For API schemas, see [`openapi.json`](openapi.json) or `/docs`. For release notes, see [`CHANGES.md`](CHANGES.md).
### Interactive chat deadlines and routing race

Chat routing is one admit → widen → sweep race to the first validated token,
bounded by a single first-token SLO. All values below are positive milliseconds
unless noted; invalid/non-positive values use the stated default. Values are
capped at 1,800,000 ms unless noted. Configure these server-side, not in
dashboard generation params. `MODE` is `FAST`, `SMART`, `CODE`, or `REASONING`.

| Environment setting | Default | Scope |
| --- | --- | --- |
| `KONO_UPSTREAM_FIRST_TOKEN_MS` | 20000 | Per wire-negotiation rung: connect, headers and validated first tokens combined; aborts the fetch |
| `KONO_UPSTREAM_SILENCE_BUDGET_MS` | 30000 | Silence during an outstanding byte read after first-token commitment; aborts the read with `TIMEOUT_UPSTREAM_SILENCE` |
| `KONO_UPSTREAM_SILENCE_BUDGET_REASONING_MS` | 90000 | Reasoning-mode silence budget (reasoning models may think silently far longer) |
| `KONO_UPSTREAM_STALL_CHECKPOINT_MS` | 60000 | Silence during an outstanding read after commitment: checkpoint + resume, not an abort |
| `KONO_RUN_WALL_BUDGET_MS` | 1800000 | One shared wall budget per run: handler entry → setup → dispatch → tool rounds → retries. Replaces per-mode deadlines, the deadline floor and the master overall deadline |
| `KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS` | 2 | Extra deadline auto-continuations a run may consume; they draw from the shared wall budget and cannot extend it. `0` aborts at the first deadline |
| `KONO_CHAT_TTFT_SLO_MS` | 60000 | First-token SLO: the wall clock for admit → widen → sweep. At expiry no new provider attempts are admitted; attempts already in flight settle on their own bounds |
| `KONO_CHAT_PHASE_ADMIT_MS` | 1500 | Admit phase: pinned proven tuple + intel top-K launch window |
| `KONO_CHAT_PHASE_WIDEN_MS` | 6000 | Widen phase end: after this the full-catalog sweep begins (must be ≥ the admit window) |
| `KONO_CHAT_PHASE_WIDEN_WIDTH` | 8 | Concurrent first-token attempts during the widen phase (sliding window, cap 32) |
| `KONO_SWEEP_WINDOW` | 12 | Concurrent first-token attempts during the full-catalog sweep (cap 32; every configured endpoint is still attempted across the window) |
| `KONO_CHAT_HEDGE_MIN_MS` | 300 | Minimum adaptive delay before launching a parallel candidate once the k-of-n rule says one is due |
| `KONO_CHAT_HEDGE_MAX_MS` | 1000 | Maximum adaptive hedge delay |
| `KONO_CHAT_KILL_FLOOR_MODE_MS` | FAST 4000; SMART/CODE 6000; REASONING 20000 | Adaptive per-attempt floor |
| `KONO_CHAT_KILL_CEIL_MODE_MS` | 30000; REASONING 45000 | Adaptive per-attempt ceiling, clamped to at least the floor |
| `KONO_CHAT_BENCH_WAIT_MS` | 5000 (cap 60000) | At most one bench-reset retry wait per dispatch |
| `KONO_PROVIDER_FATAL_MS` | 7200000 | How long an auth/credits/WAF failure benches a whole provider in the ranked pools; `0` disables the bench (the sweep still re-attempts benched providers) |
| `KONO_PROVIDER_EXHAUSTION_MS` | 900000 | Overall bound on provider exhaustion for one dispatch across all phases |
| `KONO_TUPLE_SHAPE_QUARANTINE_MS` | 600000 | Shape-quarantine window for a tuple with repeated wrong-shape/empty completions; `0` disables (the sweep still reaches quarantined tuples) |
| `KONO_TUPLE_SHAPE_QUARANTINE_STRIKES` | 3 | Consecutive wrong-shape/empty completions before a tuple is quarantined |

For example, `KONO_RUN_WALL_BUDGET_MS=3600000` doubles the shared run budget
(the 1800000 cap still applies in the settings editor). The shortest applicable
deadline wins; increasing only an attempt ceiling cannot override the SLO or
upstream-first-token deadline. Global timing begins on chat handler entry
(after existing auth/rate/body-limit middleware), before JSON parsing,
hydration and ranking. Synchronous CPU-bound JavaScript cannot be preempted by
timers. Keepalives and buffered whitespace are transport liveness only: they do
not reset these upstream deadlines. Timeout failures use
`TIMEOUT_UPSTREAM_FIRST_TOKEN` or `TIMEOUT_UPSTREAM_SILENCE` tags and the
existing `timeout` failure class. A response already streamed to the caller is
not transparently restarted. Bench waits and phase/SLO state are recorded in
request traces; live UI retry reason/status reporting remains a follow-up.

### Server settings (admin)

Settings → **Router** has three admin screens backed by the live process:

- **Routing · Phases & SLO** — the admit → widen → sweep schedule, the
  first-token SLO (`KONO_CHAT_TTFT_SLO_MS`), phase widths and the SLO/widen
  relationship.
- **Performance · Timeouts & Heartbeat** — the shared run wall budget,
  per-mode attempt floors/ceilings, first-token and stall checkpoint deadlines,
  upstream silence budgets (ordinary and reasoning), hedge minimum/maximum
  delay, and the transport heartbeat.
- **Reliability · Bench & Quarantine** — bench-reset wait, fatal-class provider
  bench, dispatch exhaustion bound and wrong-shape tuple quarantine.

Each screen loads the selected process's allowlisted non-secret settings,
validates every field inline, and applies atomically: the whole patch is
checked against the rule table (names, integer ranges, cross-field invariants)
before anything is mutated — a bad patch changes nothing. **Restore deployment**
clears every runtime override back to the values captured at server start.

Changes are **live, process-local environment edits, not deployment edits.**
They are lost on restart and do not propagate across replicas. Existing timers
are not rescheduled; subsequent work reads the new values. Use the hosting
provider's environment configuration for permanent or fleet-wide changes.

The endpoints are `GET`, `PUT` and `DELETE /v1/admin/settings`. All three
require a nonempty configured `ADMIN_SECRET` (or the admin password saved in
Connection) plus a matching `x-admin-secret`; like every admin route, they are
**disabled** without a server secret. Normal router API authorization/rate
limiting still applies. Responses are `Cache-Control: no-store`. No arbitrary
environment enumeration is performed. Credentials, provider/admin keys,
embedding URLs and startup-only variables cannot be read or edited through
this API.

A `PUT` accepts `{ "revision": "<opaque revision from GET>", "values": {
"KONO_UPSTREAM_SILENCE_BUDGET_MS": 20000, "KONO_CHAT_TTFT_SLO_MS": null } }`.
Only allowlisted names and integer values within the returned bounds are
accepted. The complete transaction is validated before mutation, including
attempt floor ≤ ceiling, admit ≤ widen ≤ SLO, hedge min ≤ max and the silence
budget > SLO rule. A stale revision (including another replica or a restarted
process) returns 409; reload instead of blindly retrying. Set a value to
`null` to restore its server-startup value, not to erase the hosting
configuration. `DELETE` restores the deployment (startup) configuration for
every setting the process overrode at runtime.

The browser screens deliberately use the configured URL with no origin
fallback for privileged requests, and do not add another copy of settings or
credentials to local storage.

### Request cancellation and partial replies

Chat setup, generation, gate and tool-round waits share one request lifetime.
Disconnects (including cancelling an SSE or buffered response body) abort the
shared signal. RAG receives that signal combined with its own preflight cap;
provider/tool/runner/gate paths retain their cooperative signal propagation.
Cancelled setup or a late tool result cannot resume into another model/tool
round. Pending-response heartbeats never renew the deadline. Completion/error
paths clear transport intervals, timeout handles and request listeners.

Before response headers commit, a global timeout returns HTTP 504 with
`{"error":{"message":"Request deadline exceeded.","type":"timeout"}}`;
setup cancellation uses HTTP 408 with type `cancelled`. Buffered responses that
already sent whitespace keep HTTP 200 but terminate with this JSON error.
Committed SSE terminates with the same error envelope followed by `[DONE]`;
client-disconnect paths stop without attempting a new generation. Ordinary
non-timeout exhaustion retains existing degraded/strict-error behavior.

The dashboard labels failed/stopped replies containing output as partial,
retains their visible/stored text, excludes those turns (and their associated
tool replies) from subsequent model context, and does not run the final builder
harvest on that partial turn. It does not transparently restart visible text.
The live deadlines chip shows phase, first-token SLO countdown, last failure and
bench-retry state from the stream's deadline frames.

These guarantees bound **waiting and further routing**, not rollback. A tool,
runner or storage operation that ignores its signal may still finish an already
started side effect. Synchronous CPU-bound operations and ingress middleware
before the chat handler need separate limits; this is not a comprehensive
end-to-end cancellation certification.


### Upstream silence false-timeout fix

`KONO_UPSTREAM_SILENCE_BUDGET_MS` measures silence during a pending network
byte read **after** first-token commitment, not the time between parsed model
deltas. A parser may buffer active input (notably text-wrapped tool calls),
and relays may send heartbeat bytes while working. Those are not idle reads.
The first-token deadline, the first-token SLO and the shared run wall budget
still bound heartbeat-only/trickled input; a truly silent committed upstream
still times out (default 30000 ms, reasoning default 90000 ms via
`KONO_UPSTREAM_SILENCE_BUDGET_REASONING_MS`). A silence abort is classified
`TIMEOUT_UPSTREAM_SILENCE` (timeout class), distinct from
`TIMEOUT_UPSTREAM_FIRST_TOKEN`.

SSE `[DONE]` and nonempty `finish_reason` terminate parsing without waiting
for HTTP EOF, and cancel the unused response body. This avoids falsely
timing out an already-completed response from a relay that keeps its
connection open. Decoding is pull-driven so downstream backpressure does not
arm a network-idle timer. Settings → Performance configures the silence
budgets and the separate stall checkpoint that checkpoints instead of aborts.

### Tool responses in the chat transcript

Server-owned tool cards now show **Response** alongside arguments, status,
duration and diff previews. Intermediate assistant messages from quiet tool
rounds are also visible before the corresponding cards; tool exchanges appear
before the final answer. This works for SSE and buffered chat. Running cards
show that a response is pending; older saved calls without result data say
that the response is unavailable rather than showing arguments as a result.

Display copies default to a cap of 4000 characters per tool result and 16000 result
characters per round; intermediate assistant text is capped at 8000 characters.
Truncation is explicitly marked. These limits do not change actual tool results
or the server-side model conversation. Display metadata is saved with the chat,
not injected as duplicate messages into future model history. Tool outputs can
contain sensitive workspace data; treat saved/exported conversations accordingly.
Untrusted response text is HTML-escaped, not executed or interpreted as markup.

### Deadline continuation and live text

Chat runs are bounded by **one shared wall budget (`KONO_RUN_WALL_BUDGET_MS`,
default 15 minutes / 1800000 ms) in every mode** — it replaces the old
per-mode deadlines, the 5-minute deadline floor and the master overall
deadline. Tool rounds, stall/gate continuations and deadline auto-continuations
all draw from it; none extends it.

```sh
KONO_RUN_WALL_BUDGET_MS=1800000
```

Live edits require admin authentication, affect new requests on that server
process, and do not persist across restarts (Settings → Server settings →
**Performance**). The first-token SLO (`KONO_CHAT_TTFT_SLO_MS`) separately
bounds the admit → widen → sweep race to the first token; phase settings and
SLO live on Settings → Server settings → **Routing**.
The dashboard recognizes this server's `TIMEOUT_UPSTREAM_*` and `TIMEOUT_GLOBAL`
phrasing and auto-continues instead of dying — see below.

The dashboard resumes a deadline-interrupted **text** response in the same
assistant message, up to **Deadline auto-continuations** times (Settings,
default 2, 0 disables). It retains the entire prefix, records its UTF-8
byte offset and appends only new deltas without trimming or adding separators.
The resume prompt asks for the missing suffix; this is a new model generation,
not an upstream byte-range resume, so semantic non-repetition depends on the model.
Resumed requests disable tools/build gates to avoid replaying side effects.
If the deadline struck before any text arrived, the dashboard instead retries
the same prompt text-only. Client tool calls and cancellation are not blindly
retried. The existing Stop action cancels the whole continuation chain.

With streaming enabled, assistant text is forwarded immediately even when the
same generation requests server-owned tools. Tool arguments remain held until
assembled and validated. The browser accepts split CRLF/UTF-8 SSE chunks and
stops reading at `[DONE]`, without waiting for the connection to close.
Buffered mode remains intentionally buffered. Automatic deadline continuation
is dashboard behavior; API clients still receive the terminal timeout event.

### Tool simplification, file pages and timing settings

See [the tool/settings guide](docs/tool-settings-audit.md) for the read →
create/replace → patch workflow, byte-range paging, safe write previews,
compatibility aliases and output-visibility controls. Alias requests now emit
one canonical model-facing schema rather than losing or duplicating choices;
no distinct review-only capabilities were removed.

Settings → Preferences includes local chat-output amount/expansion and grouped
browser timing controls. Settings → Server settings → **Performance** and
**Reliability** include authenticated timeout, heartbeat, bench and quarantine
controls. Every control declares units, defaults, ranges and effects; dependent
values are grouped and invalid server transactions change nothing. Runtime
edits remain nonpersistent and process-local.

The [complete declared settings reference](docs/tool-settings-reference.md) and
[source timing inventory](docs/timing-sites.md) document coverage and fixed
policy exceptions. Run `deno task settings:docs` to regenerate defaults-only
reference docs; `deno task timing:audit` audits timing source sites. Platform
cron schedules, semantic time units and some policy-derived values are not
advertised as live-editable; the guide explicitly lists remaining scope.

Tool arguments that arrive as JSON strings where an object is expected are
JSON-decoded before normal tool schema validation, including nested fields and
array items. Repeated serialization uses the existing bounded schema-depth
ceiling instead of a separate three-wrapper limit. Invalid JSON, wrong container
shapes and missing required fields are still rejected; ordinary string-valued
fields are not parsed. Explicit strict `coerce:false` validation stays strict.

### Specific endpoint/key preference

Use **Settings → Specific endpoints · Admin** to test and admit explicit HTTPS
OpenAI-compatible endpoint/key/model triples before routing through them. Set
`KONO_SPECIFIC_ENDPOINT_HOSTS` in deployment and configure `ADMIN_SECRET` first.
**Load from server** lists the model ids that endpoint reports (`GET /models`)
through the router, so the key stays server-side; the field remains editable for
endpoints that report nothing, and nothing is admitted until the probe passes.
Enable `specific_endpoint` to try these triples in order; the existing provider
pool is used only when disabled or when all preferred pairs fail and
`use_existing_system_when_specific_exhausted` is explicitly enabled. Keys and
flags are process-local, nonpersistent; no spreadsheet secrets are bundled.
See [setup, security and verification limits](docs/specific-endpoints.md).
