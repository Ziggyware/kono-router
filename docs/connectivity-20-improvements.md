# Connectivity — 20 improvements + registry prune (2026-12-24)

Task: the router took too long and sent too many status messages while trying to find a
connection. This pass implements the safe, zero-risk items directly; the rest are
documented here with file-level pointers for follow-up. Registry entries are data, not
code: every addition was checked against this session's web research, and every removal
is backed by RTT telemetry recorded in `services.json`.

Today is 2026-12-24. (The 2026-12-28 date slip in CHANGES.md / docs/* that landed with
PR #120 is corrected in this branch.)

## What changed in this branch

### Code

1. **Attempt-frame batching — server** (`routes/chat/stream-attempt.ts`).
   `drainStreamAttempts` coalesces a mass-fail burst (≥6 queued events) into a single
   `stream_attempt_batch` SSE frame. A 25-provider sweep previously emitted a frame per
   attempt; now one frame carries the whole burst. Smaller queues still flush
   individually so the live UI paints each row.
2. **`stream_attempt_batch` — UI** (`ui/chat-stream-rows.js`, `ui/chat-stream.js`,
   `ui/chat-wire.js`). The batch frame unwraps into the existing per-attempt
   upsert path; the renderer is unchanged and the wire format is additive
   (old clients keep working with the batch frame ignored).
3. **Quiet-wait telemetry coalescing** (`routes/chat/idle.ts`, `routes/chat.ts`).
   During quiet upstream waits the 2s cadence used to emit a full JSON deadline
   snapshot unconditionally. `keepalive` now takes a signature
   (phase/attempts/winner/bench-retry/last-failure-kind/read-idle bucket); unchanged
   snapshots are not re-sent — the client interpolates its own countdown from
   `at + budget`. The `: keepalive` transport comment still goes out on schedule, so
   proxies never idle-cut the connection.
4. **Routing attempts comment deduped** (`routes/chat/stream.ts`). The
   `: routing attempts=N round=M` comment is only emitted when N actually moves —
   a stalled hunt no longer re-announces the same count every heartbeat.
5. **Provider-fatal benches persist to KV** (`engine/learning.ts`, `hydrate.ts`).
   Auth / credits / WAF failures benched a provider for 2h but the bench lived only in
   memory, so every redeploy re-probed known-dead credentials at full volume.
   `PROVIDER_FATAL` is now persisted (`provider_fatal_v1`) and rehydrated at learning
   boot (`hydrateProviderFatal`); `recordTupleSuccess` and the bench-reset path delete
   the persisted entry. Also fixes a gap where the bench-reset path lifted
   `PROVIDER_BREAKER` but not `PROVIDER_FATAL`.
6. **Keyless catalog prune** (`services.json`): 53 → 28 endpoints (see below).
7. **Z.AI GLM-4.7-Flash in the key pool** (`engine/key-pool.ts`): `zai`,
   $0/token, 200K context, OpenAI-compatible. Inactive until any `ZAI*` key is
   configured (pool fails closed); not added to the keyless registry because Z.AI
   requires a (free, no-card) Standard API key. Reachable automatically via
   Settings → Keys or `ZAI_API_KEY`.

### Registry removals (25)

| Group | Entries | Why |
| --- | --- | --- |
| G4F / GPT4Free scraped proxies | G4F Groq, Ollama, Pollinations, Nvidia, Gemini, Auto-Router, DeepInfra, HuggingFace, Blackbox, DuckDuckGo, Qwen, Cloudflare Workers AI, Cohere, OpenRouter, GLM/ChatGLM, Anthropic; G4FOpenAI Community Mirror; PopAI / GPT4Free Mirror (18) | Reverse-engineered, dummy `Bearer secret` auth; endpoints rotate/block constantly; 3.1–5.3s RTT; `gpt4free` service CVE-2026-156570 (auth bypass/unauthenticated). Never win the race against direct keyless providers and burn sweep budget. |
| Ephemeral-token relay | DuckDuckGo DuckChat | `x-vqd-4` token dance breaks without notice; 4.4s RTT. |
| x402 payment-flow | BlockRun Solana Free Gateway, BlockRun Arc Free Gateway | `Bearer x402` — a payment-negotiation flow, not keyless chat; 2.9s / 5.0s RTT. |
| Guest-session scraping | Puter AI OpenAI Relay | Guest-session relay, telemetry `warn`, 5.4s RTT. |
| Slow/warn & mismatch | OVHcloud AI Endpoints (6.3s, warn; keyless tier is 2 RPM/IP), OllaBridge HF Space (5.1s, `mismatch`), OllaBridge App Gateway (5.0s) | Slowest catalog RTTs; HF Spaces 404 churn is how the Dec-14 prune happened. |

Sweep behavior note: the exhaustive sweep still tries everything that remains; removing
chronically-failing dummy-auth tuples strictly reduces wasted round-trips and KV weight.

## Search results: servers to ADD (and verdicts)

Nothing honest and keyless beat what this registry already routes to directly — but the
search surfaced several superficially attractive candidates that were **rejected**:

- **llmfaucet** (`api.llmfaucet.dev`, anonymous 20 req/day/IP) — legitimate open-source
  meta-router over Pollinations + LLM7 + OpenCode Zen + OVH + AI Horde: the exact same
  keyless upstreams we already query directly. Adding it nests routing behind 2× latency
  for zero intelligence gain. Rejected.
- **apiaifree.com / apisfreellm.com** (`api.apiaifree.com`, `api.apisfreellm.com`,
  model `free-ai`, "10k req/day") — the `/v1/models` payload embeds an SEO-spam operator
  network (backlink/APK/indexing APIs); admission of full IP+geo+UA logging; 35B-4-bit
  quality. Not "better servers". Rejected on trust and quality.
- **Z.AI GLM-4.7-Flash** — the strongest real find: free ($0), 200K ctx, OpenAI
  compatible. Requires a free Standard API key, so it went into the **key pool**
  (`zai`), not the keyless registry. Live-verified from this sandbox impossible
  (network restricted to GitHub/npm/PyPI); validate with a key + canary before
  relying on it.
- **Cloudflare Workers AI** — OpenAI-compatible endpoint but needs an account id +
  neurons budget, not keyless. Pool entry pattern possible later.
- **GitHub Models, Kluster AI** — gone (2026). **Cerebras** — now card-required.
  **ModelScope / SiliconFlow** — keyless-ish but need China real-name verification.
  **Mistral La Plateforme** — $10/mo credits now, not keyless (existing entry is a
  "public/experiment tier" discovery stub; consider pruning at the next re-probe).

Net adds: 1 pool provider (zai). Net registry: −25 keyless endpoints.

## 20 improvements (the ask)

Status: **[done]** = implemented in this branch; **[todo]** = documented, not yet code.

1. **[done]** Batch `stream_attempt` frames (≥6/queued burst → one `stream_attempt_batch`) — items 1–2 above.
2. **[done]** Coalesce quiet-wait deadline snapshots by signature — item 3 above.
3. **[done]** Only emit `: routing attempts=N` when N changes — item 4 above.
4. **[done]** Persist credential-fatal benches in KV so redeploys don't re-probe — item 5 above.
5. **[done]** Lift `PROVIDER_FATAL` in the bench-reset path (previously only the breaker was lifted).
6. **[done]** Prune 25 slow/dead-class keyless endpoints (catalog actions above).
7. **[done]** Re-stamp `asOfDate`, `totalEndpoints` (28), and `prunedNote` so the registry is self-describing again.
8. **[todo]** Re-probe the 28 surviving endpoints and drop/replace any that fail; the last live probes were 2026-10-27 (`lastTelemetrySnapshot`), pruning rationale came from Dec-14 spot checks. Add a `deno task probe` cron-ish job writing `telemetry` back to `services.json`.
9. **[todo]** Rank first-token admit candidates by **measured** RTT, not static catalog order: seed `ewma_log_ttft` from `telemetry.rttMs` at L1 hydration so a fresh process doesn't open its first hedge with cold mediocre priors (`engine/providers/candidates.ts`, `catalog-sync.ts`).
10. **[todo]** Make `KONO_ROUTING_HEARTBEAT_MS` adaptive: emit on candidate settled/launched/failed transitions, not on a fixed 5s timer (`routes/chat/stream.ts`, `engine/operational-settings.ts`).
11. **[todo]** Raise Transport `KONO_CHAT_STATUS_INTERVAL_MS` default 2000 → 5000 now that quiet frames are signature-coalesced (countdown is client-interpolated anyway); keep min 250 for debugging (`engine/operational-settings.ts`).
12. **[todo]** rAF-throttle `repaint()` in the browser (`ui/chat-stream.js`) — every attempt/status frame currently forces a synchronous repaint; batch to one per animation frame.
13. **[todo]** Cap per-attempt tracker churn server-side: `StreamAttemptTracker` already throttles to 150ms, but hedge outcomes emit `started/failed/won/lost` events separately; emit only outcome transitions (skip `started` when an identical attempt row already exists).
14. **[todo]** SLO-aware admit window: drop the admit phase for candidates whose measured RTT quantile already exceeds the first-token SLO (skip the phase entirely instead of hedging hopeless endpoints) — `routes/dispatch/hedge.ts` admission window hook.
15. **[todo]** TTFT kill floor tied to provider class: apply the (existing) kill-at-p99.9 logic against provider-intel RTT classes so sub-second providers (Kilo 67ms) aren't killed by generic 25–90s floors, and multi-second tails get abandoned earlier.
16. **[todo]** Sweep budget accounting: cap total sweep wall-clock under `KONO_SWEEP_WINDOW_MS` and degrade to the best-effort answer instead of draining every remaining candidate when the SLO is already lost (`routes/chat/dispatch.ts`).
17. **[todo]** Provider order from KV intel at admit time: prefer `orderByIntel` posterior means for tried providers over static `iqPrior` seeds (`engine/providers/candidates.ts`, `engine/provider-intel.ts`) — partially in place; extend to the sweep tier and services.json-backed tuples.
18. **[todo]** Connection reuse audit: confirm Deno fetch keep-alive pools stat to the same origin across attempts (per-isolate pooling works); pin the top-3 fastest origins in warm HTTP/1.1 keep-alive (e.g., via a `warmUpstreamConnections()` on /health or first chat) so the first token of the **first** chat after idle doesn't pay TCP+TLS.
19. **[todo]** Registry hygiene automation: fail `deno task check` on duplicate model ids across live endpoints and on `telemetry.overallStatus ∈ {warn, mismatch}` survivors after 2 probe cycles (a `scripts/registry-lint.ts`).
20. **[todo]** Telemetry-driven static ordering of the healthy set: after the re-probe lands (#8), sort `services.json` endpoints by measured RTT so `serviceJsonProviderList` seeds candidates cheaply (`engine/registry.ts`); keep Intel ordering as the runtime authority.

## Verification

- `deno task check` — exit 0 after changes (see commit message).
- Targeted tests (`--no-check`): batch frame upsert, stream-attempt drain, chat wire,
  chat format, admin settings. Known base-red tests (quiet SSE, modern_tool_settings ×2,
  agent_read_loop) are unchanged from `main`.
- Sandbox network is restricted to GitHub/npm/PyPI hosts, so live probes of provider
  endpoints were not possible here; removals rely on recorded telemetry, additions fail
  closed (pool) or are documented as unverified (zai). Run the #8 probe from the deploy
  host before the next keep/drop decision.
