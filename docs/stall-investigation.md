# Stall investigation (chat “stalls for a minute sometimes”)

Date: 2026-12-10
Scope: code inspection of chat routing/dispatch/streaming path (no production traces attached).

## Symptom

The chat can appear to “stall for a minute sometimes” before producing a useful answer (or before failing over to a degraded response). During the stall the UI may show routing/working activity but no visible content.

## Primary causes (evidence)

### 1) Tier budgets stack to ~60–105s before the request gives up

`routes/chat/setup.ts` builds four tiers and gives each a hard budget:

- Tier 1 `mode-ranked`: `15_000ms` (fast), `30_000ms` (smart/code), `60_000ms` (reasoning).
- Tier 2 `cross-lane-proven`: `25_000ms`.
- Tier 3 `full-catalog`: `25_000ms`.
- Tier 4 `exhaustive-endpoint-sweep`: `25_000ms`.

Tiers run sequentially on exhaustion (`dispatchOnce()` loops tiers; a tier timeout aborts only that tier via `tierCtrl` and then the next tier starts). Worst-case smart/code wait is ~30s + 25s + 25s + 25s = **~105s** (plus small overhead) — which matches “a minute sometimes”.

### 2) Per-attempt first-token kill floors are high for interactive modes

`routes/dispatch/hedge.ts` defines:

- `fast`: `maxInflight 4`, `hedgeMinMs 120`, `killFloorMs 4000`, `killCeilMs 300000`
- `smart`: `maxInflight 3`, `hedgeMinMs 150`, `killFloorMs 25000`, `killCeilMs 300000`
- `code`: `maxInflight 3`, `hedgeMinMs 150`, `killFloorMs 25000`, `killCeilMs 300000`
- `reasoning`: `maxInflight 3`, `hedgeMinMs 200`, `killFloorMs 90000`, `killCeilMs 300000`

Tier 1 uses the mode policy (not burst). A slow/hung upstream can occupy an inflight slot until killed. With `killFloorMs 25s` and only 3 inflight slots, tier 1 can spend most/all of its 30s budget waiting on bad endpoints before escalating.

### 3) No read-idle timeout while draining an upstream body

`engine/dispatch/upstream.ts`:

- `openUpstream()` fetches, then reads the response stream until it has a committed first token / tool call (`COMMIT_CHARS` / `verifyCleanText` path). There is no explicit connect/header/read idle timeout; it relies on the abort signal (kill timer / tier budget / global timeout).
- `collectUpstream()` drains the entire upstream (`for await (const d of up.tail)`) with no idle timeout. A server that sends headers/first bytes then stalls mid-body can hang.

This explains stalls both before first token and after generation starts.

### 4) Keepalives mask hangs but do not cancel them

`routes/chat/idle.ts`:

- Streaming: `keepalive()` emits `: keepalive` when the source generator is idle, but it does not abort the upstream.
- Buffered: `idleBuffered()` sends spaces after idle and returns the real response later; it does not abort the pending generation.

So the transport stays alive while the server is still waiting on a stalled upstream.

### 5) Global timeout is far above interactive expectations

`routes/chat/setup.ts`:

- `fast`: `450000ms` (7.5 min)
- `smart/code`: `1200000ms` (20 min)
- `reasoning`: `1800000ms` (30 min)

The global timeout is a last-resort backstop, not a UX protection. Tier budgets usually fire first, but 105s is still perceived as a stall.

### 6) Exhausted-endpoint retry loop can add long waits

When every endpoint is rate-limited/benched, `dispatch()` retries after `resetBenchedEndpoints()` with waits of `1,5,10,20,40,60,60,60,60,60s` (`BENCH_RESET_WAITS_MS`). This is defensive for outage recovery, but can look like a long stall unless the UI explains it.

## Secondary contributors

- **Protocol negotiation can do several attempts** (`openUpstreamAdaptive` tries multiple payload/stream rungs) — useful for compatibility, but expensive when endpoints are slow.
- **Workspace/RAG/tool preflight** adds small bounded latency (`workspaceBrief` is capped at 1200ms; local RAG was added with an 1800ms cap).
- **Post-first-token failover** in buffered mode retries generation once after a mid-stream failure (`runBufferedChat` has a 2-round inner loop), which can extend time.

## Recommended fixes (priority order)

1. **Add upstream read-idle timeout** (e.g. 10–20s idle between deltas, configurable) in `openUpstream`/stream drain and in `collectUpstream`; abort the attempt and let hedging/tier failover continue.
2. **Lower interactive tier budgets** (configurable): e.g. fast 10/10/10/10s, smart/code 15/15/15/15s, reasoning higher but explicit; cap total request time.
3. **Lower smart/code kill floors** (or make dynamic by observed TTFT) to 6–12s for interactive chat; keep reasoning higher.
4. **Make global timeout configurable and sane by default** (e.g. 120s fast/smart/code, 300s reasoning, env override).
5. **Expose stall reason in UI/SSE metadata**: current tier, attempts, last failure class, next retry/wait.
6. **Abort stalled buffered/streaming generations** instead of only keepalive.
7. **Bound bench-reset waits for interactive requests** and surface “rate-limited, retrying in Ns”.
8. **Add metrics**: time-to-first-byte, time-to-first-token, per-tier duration, per-attempt failure kind, stall reason.

## What was changed in this turn

- Added local RAG context injection with a strict 1.8s timeout to avoid making this stall worse.
- Documented the issue (this file) and added a code TODO backlog.
- Did **not** change tier/kill defaults yet because they affect routing reliability and need product tuning/tests.

## Quick reproduction checklist (for maintainers)

1. Configure several slow/hanging upstream endpoints.
2. Send a normal `free:smart` chat request.
3. Observe SSE heartbeats / “Routing · N attempts” for ~30s+.
4. Confirm tier transitions in traces/logs (`tier` spans) and that no content arrives until a healthy endpoint wins or all tiers exhaust.
5. Repeat with an upstream that sends headers then stalls mid-body to confirm the no-read-idle-timeout case.

## Reliability batch update — 2026-12-10

The original findings above describe the pre-fix baseline. Upstream fetches now
have a configurable combined connect/validated-first-token deadline (20s) and
pending parsed-delta idle deadline (15s), shared by streaming and collection.
Both abort the fetch rather than merely abandoning a Promise. The bounded
HTTP-error reader now cancels its owning reader on expiry as well.
Tier/attempt/global budgets are configurable with interactive defaults, and
bench resets permit one bounded wait rather than ten multi-minute waits. See
README “Interactive chat deadlines” for exact environment names and precedence.
Already-aborted signals now propagate through tier signal composition.
Live UI/SSE reason reporting and comprehensive tool cancellation/transport idle
handling are still open. Global timing still excludes setup/preflight.

## Request-lifetime batch — 2026-12-10

The shared global timer now starts at chat handler entry and includes setup.
Unknown/auto mode starts with the largest configured mode budget; resolving a
mode charges all elapsed time. This boundary is after existing ingress
middleware; it is not a socket-level request/body timeout.

Keepalive and buffered transports now observe cancellation/deadline separately
from source progress, clear their timers and terminate with explicit errors.
Cancelling an SSE body aborts immediately without awaiting generator.return().
Asynchronous setup/tool/gate continuations are guarded against post-abort work;
tool scheduling rechecks abort before run. Signals reach RAG and existing
cooperative provider/tool/runner/gate paths. This bounds waiting and further
routing, not undo of already-started uncooperative side effects or CPU preemption.
Dashboard partial replies remain visible but are excluded from outgoing context
and final builder harvesting. Detailed live routing-status metadata is still
open, along with per-adapter and ingress cancellation verification.

## Correcting read-idle false positives — 2026-12-10

Timing `tail.next()` measured a parsed-output gap rather than a network-idle
gap. Text-tool wrappers and other normalization can legitimately hold multiple
incoming chunks. Separately, the SSE decoder ignored [DONE] and continued
waiting for HTTP EOF even after finish_reason, creating a 15s false failure
when a relay left its body open. Completion markers now end parsing; the idle
timer wraps only a pending raw-byte read after commitment. Pull-driven decoding
avoids read-ahead timers during downstream pauses. Actual silence still aborts,
and heartbeat traffic cannot override first-token/global request deadlines.
