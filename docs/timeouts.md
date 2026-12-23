# Timeout audit — park for humans, fail over for providers

Rule (2026-12-14, after a patch decision auto-rejected while the user was
reading the diff): **timeouts protect against hangs; they never discard
user work or user decisions.** Awaiting the human = park (persisted,
checkpointed, actionable after stream cut / resume / deploy). Awaiting a
provider or tool = fail over / abort that attempt, never the run's work.

Single authority: `engine/deadline.ts` (server) + `ui/chat-resume.js`
(client resume). Every value below is env-tunable unless noted.

## Awaiting the human — park, never expire by default

| Wait | Env | Default | On expiry |
| --- | --- | --- | --- |
| Patch apply/reject decision | `KONO_PATCH_DECISION_MS` | `0` = park indefinitely | Only if explicitly set > 0: reject, reported as timed out |
| ask_user answer | `KONO_ASK_USER_MS` | `0` = park indefinitely (cap raised 900s → 7d) | Only if explicitly set > 0: explicit timed-out tool result, never an answer |
| Resume park window (client) | `KONO_RESUME_WINDOW_MS` in `ui/chat-resume.js` | ~5 min of *effective* retrying | Parks as "waiting to resume"; checkpoint kept, one-tap Resume |
| Health-gate / edge-429 waits (client) | — | Excluded from the park window (capped at one extra window) | Host downtime never burns the user's resume window |

Patch proposals and questions are persisted in KV (7-day horizon, same
as run checkpoints) before the card is shown, and the run checkpoints
with the dangling call. Resume while pending returns
`409 patch_pending` / `409 question_pending` carrying the exact card;
the client restores it and parks. Once decided, resume executes
(apply) or injects the rejection/answer exactly once (CAS consume).

## Awaiting a provider — fail over, exhaust, then error

| Bound | Env | Default | Rationale |
| --- | --- | --- | --- |
| Run wall budget | `KONO_RUN_WALL_BUDGET_MS` | 1800s | One shared clock; auto-continuations draw from it, never extend it |
| Provider exhaustion deadline | `KONO_PROVIDER_EXHAUSTION_MS` | 900s | Try ALL providers before any error |
| No-usable-output hard bound | `KONO_NO_USABLE_OUTPUT_MS` | 900s | Matches exhaustion; keepalives hold transport |
| First-token SLO | `KONO_CHAT_TTFT_SLO_MS` | 60s | One wall clock for the admit → widen → sweep race; bounds all-dead path end to end |
| Phase windows | `KONO_CHAT_PHASE_ADMIT_MS` / `_WIDEN_MS` / `KONO_SWEEP_WINDOW` | 1.5s / 6s / 12-wide | Schedule of the race; admit ≤ widen ≤ SLO |
| Attempt kill floor/ceiling | `KONO_CHAT_KILL_{FLOOR,CEIL}_{MODE}_MS` | 4–20s / 30–45s | A hung attempt dies; the walk continues |
| Upstream first token | `KONO_UPSTREAM_FIRST_TOKEN_MS` | 20s | Per wire-negotiation attempt |
| Stream silence budget | `KONO_UPSTREAM_SILENCE_BUDGET_MS` (+`_REASONING_MS`) | 30s / 90s reasoning | Dead relay cut while resume is cheap; checkpoint + fail over |
| Stall checkpoint | `KONO_UPSTREAM_STALL_CHECKPOINT_MS` | 60s | Checkpoints, does not abort |
| Bench-reset wait | `KONO_CHAT_BENCH_WAIT_MS` | 5s | One recovery retry per dispatch |
| Specific-endpoint attempt/probe/models | `KONO_SPECIFIC_{ATTEMPT,PROBE,MODELS}_MS` | 20s/10s/10s | Falls through to catalog on failure |

## Awaiting a tool / subsystem — abort the op, keep the work

| Bound | Env / registry | Default | Rationale |
| --- | --- | --- | --- |
| Per-tool execution | operational registry (`toolTimeoutMs`) | per tool, max 900s | One hung tool never hangs the round; error is a tool result |
| Checkpoint save | `KONO_CHECKPOINT_SAVE_TIMEOUT_MS` | 3s | A stalled KV save must not eat the client's result window |
| Build gate (`gate always+10`) | `kono_gate_rounds` body field | 10 builder / 6 else, cap 12 rounds | Bounded repair loop, not a clock: rounds, work checkpointed each round |
| Agent rounds | mode-derived | 64 in his failing run | Round cap, not a timeout; checkpoint/resume preserves progress |

Not deadlines (deliberately outside the authority): transport keepalive
`KONO_IDLE_MS` (liveness), image/host/web/retention/poll operational
timeouts (separate subsystems), byte/round caps.
