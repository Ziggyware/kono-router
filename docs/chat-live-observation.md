# Chat: documented flow, live responses, and failure exits

Captured 2026-12-13 by driving the real app in-process (`scripts/chat-probe.ts`,
`app.fetch`, middleware included; `KONO_KV_PATH=:memory: KONO_EMBED_LOCAL=0`).
Reproduce: `deno run --unstable-kv --unstable-cron -A scripts/chat-probe.ts`
(spends real upstream quota; each simple request currently burns ~90–340
upstream attempts because most of tier 1 is dead — see below).

## Flow

```
dashboard (ui/chat.js → ui/chat-complete.js complete())
  POST /v1/chat/completions {model, messages, stream, tools:"auto"|kono_tools, ...}
  └─ main.ts /v1/* middleware: delegation MAC → router-key check →
     burst bucket checkRateLimit(ip) + free-tier counter (anon only)
  └─ routes/chat.ts → prepareChatSetup (routes/chat/setup.ts)
       normalize → classify → rank candidates (getRankedCandidates)
       → reorderRankedCandidates (exact model name first)
       → createChatDispatch (routes/chat/dispatch.ts): 4 tiers, hedged
         first-token race (routes/dispatch/hedge.ts), bench-reset retry
  ├─ buffered (stream=false): routes/chat/buffered.ts — dispatch → collectUpstream
  │    → tool rounds (≤ rounds) → gate/stall/length continuations → JSON 200
  └─ stream (stream=true): routes/chat/stream.ts — dispatch → SSE frames,
       tool rounds in-band, checkpoint frames, [DONE]
  └─ run checkpointed every tool round / 5s (routes/chat/checkpoint*.ts)
       └─ POST /v1/chat/runs/:id/resume (routes/chat/runs.ts): claim run →
            internal POST /v1/chat/completions (x-kono-run-id/-claim headers)
            → merge/passthrough to client
  └─ exhaustion → degraded completion (HTTP 200, kono.degraded, X-Kono-Degraded: 1)
       unless KONO_STRICT_ERRORS=1 → HTTP 502
```

Upstream failure classification lives in `engine/dispatch/failure.ts`
(`rate_limit`, `auth`, `credits`, `not_found`, `timeout`, `upstream`, …).
`pattern`: HTTP 429 or rate-limit text ⇒ `rate_limit` (cooldown = Retry-After
or 120s, clamped 5–900s; does **not** trip the provider breaker).

## Live responses observed (2026-12-13, this machine, real keys in env)

| Probe | Result |
|---|---|
| `GET /health` | 200. 103 configured endpoints, 310 catalog tuples. Tier-1 head is mostly dead (401/404/credits). |
| `GET /` | 200 dashboard HTML (~110 KB). |
| `GET /v1/models` | 200. Lanes `free:auto/fast/smart/code/reasoning/tools`, `kono-image*`, then per-tuple ids. |
| buffered `free:auto` "Reply with exactly: live-ok" | 200 in ~5.7s, **92 attempts**. Tier 1 exhausted (`12 failed: 5 not found, 3 credits, 3 auth, 1 rate limit`), winner tier 3 `services_json_ovhcloud_ai_endpoints`. Content `live-ok`. ✅ |
| stream `free:auto` same prompt | 200 SSE, **87 attempts**, frames: trace → activity routing → keepalive deadlines → tier 3 winner → content deltas → checkpoint frame → final `finish_reason:"stop"` → `[DONE]`. ✅ |
| buffered **no auth** "hi" | 200, **169 attempts** (~7s). Tier 2 exhausted on `HTTP_429 … (retry in ~3600s)`; tier 3/4 found a winner. Free-tier header present (`49 requests left today`). ✅ but slow |
| buffered empty `messages:[]` | 200 (model invents acknowledgement), 181 attempts. No validation error. |
| buffered malformed JSON body | 200 (body parsed as `{}`, defaults applied). No 400. |
| buffered unknown model `no-such-model-xyz` | 200, 3 attempts (similarity-routed). Content may be truncated/reasoning-heavy. |
| outage probe in tests | degraded 200 (`kono.degraded:true`, `failure_kind`, attempts/endpoints) — never a bare 502 in default mode. |

## Where 429 / 503 still escape to the user (the reported bugs)

1. **Kono's own middleware returns 429.** `main.ts` /v1/* gate: burst bucket
   (`checkRateLimit`, "Rate limit exceeded on edge isolate") and free-tier
   counter (50/day/IP → 429 `free_tier_exhausted`). Authenticated owners and
   claim-verified resume continuations are exempt (HEAD `2fee706`), but an
   anonymous dashboard session (no key in browser settings) is charged on
   *every* /v1 call — chat, resume outer call, runs list, conversations — so
   the bucket/tier empties mid-conversation and the user sees a bare 429.
   The resume endpoint passes an inner 429 through untouched (`routes/chat/runs.ts`).
2. **Upstream 429 exhausts a tier whose *aggregate* kind is not rate_limit.**
   `noteTierFailures` (routes/chat/dispatch.ts) classifies **all** tuples in a
   tier by the tier's dominant error (`preferFailure`). A tuple that 429'd in
   a tier dominated by auth/not_found is marked *non-transient*: excluded from
   the tier-4 sweep and from the bench-reset retry. Result: the run surfaces
   "rate limited" (degraded card / resume failure) while untried or
   rate-limited-but-retryable endpoints were never re-tried on another model.
3. **Mid-stream 429/503 after first token.** `resolveTailError`
   (routes/chat/idle.ts) only resumes on gateway-cutoff/silence; a rate-limit
   tail error post-commit ends the run with an enriched `HTTP_429` error frame
   instead of checkpointing and continuing on a different endpoint. Pre-commit
   failover is capped at 1 per generation.
4. **Buffered generation 429.** `collectUpstream` failure retries dispatch
   only twice (`round < 2`), then throws the enriched 429.
5. **Specific-endpoint policy.** `routes/chat/specific.ts`: if every specific
   endpoint fails (incl. 429) and `use_existing_system_when_specific_exhausted`
   is off, it throws instead of falling back to the catalog. Errors are
   swallowed (`catch {}`) so the kind is lost.
6. **Host/platform 503 (Render free plan cold start, `render.yaml` plan: free).**
   The platform answers 503 in ~150ms before kono code runs. The dashboard's
   first POST has no transport retry (only the *resume* loop retries), so a
   cold start surfaces as a bare `503` card. Observed by user 07:16 PM:
   `Error: 503`, wall 158ms.
7. **Strict mode.** `KONO_STRICT_ERRORS=1` turns exhaustion into HTTP 502
   (routes/chat.ts, buffered.ts). Operator debug opt-in; left as-is.

## Fix policy (implemented with this document)

- Kono's middleware never 429s chat traffic (`POST /v1/chat/completions`,
  `/v1/chat/runs/*`): no burst bucket, no free-tier rejection — dispatch
  failover is the only rate-limit handling. Other /v1 routes unchanged.
- Per-tuple failure kinds travel from the hedge race to the tier logic, so
  rate-limited tuples are always re-allowed (bench-reset retry + tier-4 sweep)
  and never misclassified by a tier's dominant kind.
- Stream tail `rate_limit`: failover pre-commit (up to 3×), checkpoint+resume
  post-commit — continuation lands on a different endpoint/model.
- Buffered `collectUpstream` `rate_limit`/`upstream` failures re-dispatch over
  the untried pool up to 4 rounds.
- Specific endpoints: a 429 (or all-specific-exhausted with any rate_limit)
  falls back to the existing catalog dispatch.
- Resume: an inner transient status (429/502/503/504) is retried once with
  `model: free:auto` before anything is passed through; claim is released on
  final failure so the client can re-claim immediately.
- Dashboard: the initial chat POST retries transient HTTP statuses
  (408/425/429/500/502/503/504) with backoff, abortable, before headers —
  rides out host cold starts. No prompt/tool replay risk: an HTTP error
  response means the request was rejected before generation.
- Degraded remains the last resort after the full sweep (HTTP 200,
  `kono.degraded`), never a bare 429/502/503 for upstream rate limits.
