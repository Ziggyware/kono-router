# Message routing v2 — implemented (KONO_ROUTING_V2)

Date: 2026-12-22
Branch: arena/86fa5bc9-kono-router
Status: implemented behind `KONO_ROUTING_V2=1` (default off). v1 (four-tier
ladder) is untouched and remains the default; flip the flag per deployment.
Owner directive: best practices; optimize for speed **and** intelligence.

## Problem (measured, from the run log + code)

- Ladder worst case: 40s (fast) / 70s (smart·code) / 90s (reasoning) before
  the tier-4 wave loop; the loop itself ran to the 900s
  `providerExhaustionDeadlineMs` on the all-dead path. "Minutes of nothing"
  is the designed behavior, not one bad timer.
- Attempts raced too narrowly where it mattered: tier 1 is `topK=2`, and a
  dead 6–30s kill floor kept slots occupied while whoever lived sat at the
  tail of the ranking.
- Shape-invalid tuples ("217 wrong shape") were re-proven every round with
  no per-tuple bound.
- Every tool round and every run re-walked the catalog (pre-#118 stickiness).
- The client could see no deadline — only a `deadlines ×N` tally.

## What v2 is

One first-token SLO clock, three admission phases, no staircase
(`engine/deadline.ts` is the only deadline authority):

```
admit  (t < KONO_CHAT_PHASE_ADMIT_MS,  default 1.5s): pin + top-K only
widen  (t < KONO_CHAT_PHASE_WIDEN_MS,  default 6s): bounded window (8)
sweep  (t < KONO_CHAT_TTFT_SLO_MS,     default 60s): deep window (12)
degrade(t >= SLO): no NEW admissions; live attempts settle or win
```

- `admissionWindow()` (a `HedgeHooks` closure, `routes/dispatch/hedge.ts`)
  re-evaluates the window on every fill — lowering it only stops NEW
  launches. **An attempt in flight when the SLO closes is never killed by
  the clock**; it answers on its own bounds. The clock stops admissions,
  not generations. That is the intelligence-over-speed guard.
- One merged pool, in order: process pin → ranked pool → unrestricted
  catalog → exhaustive sweep (synthetic per-endpoint tuples, so try-all
  holds even on an empty model catalog), deduped, score order preserved.
- Pin-first everywhere (shipped in PR #118): proven winner launched first,
  pool reordered, hedge attempts it past `tried`; dropped on failure.
- Reasoning mode keeps its 15s kill floor / 45s ceiling — thinking in
  silence stays legal.
- Verify-only lanes and intel-scored ranks are preserved — the fast lane
  is never a downgrade path past a stronger nearby model.

### Phase telemetry (visible to the user)

- `root.event("routing_phase", { phase, elapsed_ms, slo_ms })` on every
  admit→widen→sweep→degrade transition.
- `RoutingStatus` gains `phaseV2`, `sloMs`, `sloRemainingMs`; the SSE
  `deadlines` keepalive forwards them; the wire view renders one line:
  `deadlines · 7 attempts · sweep · first token ≤ 54s`.

### Shape quarantine (intelligence for free capacity)

Per-tuple, not provider-fatal: a tuple whose **3 consecutive** completions
are `wrong_shape` (POISON_EMPTY / WRONG_SHAPE / POISON_SOFTBLOCK) is kept
out of the ranked pools for `KONO_TUPLE_SHAPE_QUARANTINE_MS` (default
10 min, 0 disables; `engine/learning.ts` strikes, `constants.ts` bench
map, ranked-pool filter in `engine/providers/candidates.ts`). The
exhaustive sweep still reaches it (same contract as PROVIDER_FATAL).
Any success clears both strikes and the quarantine.

### Degrade terminal (what the user actually gets at SLO expiry)

`dispatchV2` stops admission at SLO; when the race settles with no winner
and the SLO was consulted, the run throws a `ProvidersExhaustedError` with
`deadlineHit: true` and `untriedProviders` naming who was left unattempted.
The *existing* terminal handles it: stream → `localFallbackSse`, buffered →
`localFallbackCompletion` (ONNX, marked `kono.local_fallback`), or, with
`KONO_STRICT_ERRORS=1`, a structured 502 naming tried + unattempted
providers. The SLO path is explicitly excluded from the bench-reset retry
— it is the answer, not a trigger for more waiting.

## Decisions recorded (this branch)

1. **SLO default 60s.** Admittedly long for "interactive"; it bounds the
   all-dead path from 900s to ≤60s + one in-flight settle. Env-tunable.
2. **Tier knobs kept.** `KONO_CHAT_TIER*_MS` still governs v1 (default).
   Deleting is a later, separately-reviewed step.
3. **Interactive kill ceiling stays 30s.** The 12s proposal was dropped:
   `tests/deadline_authority_test.ts` pins `killCeilMs("fast") === 30_000`
   and the settings table (`engine/runtime-settings.ts`) displays 30000;
   changing it would break the pinned placement of that contract for zero
   measurable gain next to the SLO. One constant away if ever wanted.
4. **Empty-completion cap stays 512** (base behavior). The Packet C pin
   (`fastfail_repro_test.ts` (d), cap 3) directly conflicts with the
   2026-12-13 directive pinned in `chat_fastfail_packet_c_test.ts` (4
   empties must still fail over and succeed) — the explicit code comment
   in `routes/chat/idle.ts` records that 512 is intentional. The
   quarantine (ranked) + v2 SLO (wall clock) are the surgical bounds; (d)
   remains failing exactly as at base and is documented as stale.
5. **Phase transitions never abort live attempts** (see above) — the main
   intelligence guard; verified by test.
6. **`PROVIDER_FATAL` / breaker / cool-down untouched** (PR #118).

## Verification

- `deno task check` exit 0.
- `tests/routing_v2_test.ts` (8): phase boundaries, knob validation,
  window-0 suspension, in-flight-attempt-wins-after-SLO, quarantine
  strikes/clear, v2 end-to-end all-dead try-all still reaches every
  configured endpoint and answers degraded < 30s, SLO=1ms answers in
  milliseconds with zero attempts, wire-view SLO countdown line.
- Full sharded suite vs a fresh `git stash -u` base (same machine, same
  env): named-failure diff = zero new failures. `fastfail (d)` still
  failing (base-identical, stale pin, see decision 4); `fastfail (c)`
  still failing (base-identical, pre-existing). Shard-count multiset
  lines (`viz slices`, `autofix gate loop (sse)`, `VS editor palettes`)
  differ only in duplicate counting across rebalanced shards, same test
  names failing at the same counts within run-to-run noise.
- `fastfail (d)` measured 523 posts at base → 6 posts here.

## Open items / not done

- **Default-on.** `KONO_ROUTING_V2=1` is opt-in; a soak + explicit decision
  is required before making v2 the default and deleting the ladder.
- Default-on checklist: 48h p50/p95 time-to-first-token and SLO-breach
  rate from traces; settings UI row for the SLO; tier env knobs marked
  deprecated in the same PR.
- Untried-provider names reach the *structured* error only on the SLO
  degrade path (acceptable — other terminals unchanged).
- Reasoning-mode 45s ceiling untouched; interactive 30s untouched
  (decision 3). Revisit only with explicit owner sign-off.
- Wire-view ETA is coarse (1s resolution keepalive) — accurate to the
  keepalive cadence, not to the hundred-ms.
