# Chat communication and deadline visibility

A `TIMEOUT_UPSTREAM_READ_IDLE: 30000ms` means an outstanding upstream byte read
made no progress for 30 seconds after first-token commitment. It is not a JSON
parsing error. Increasing the server's existing `KONO_UPSTREAM_READ_IDLE_MS`
setting can accommodate slow providers, but cannot repair a stalled provider.
This change does not raise that default, disable cancellation, or let router
heartbeats conceal upstream silence.

## What the dashboard shows

Streaming responses display the current phase, elapsed time, a server-reported
request deadline, upstream byte count and the read-idle countdown when that
network timer is active. Deadline frames also carry a server `routing` snapshot
(phase/mode, current tier 1–4 and label, tier budget/elapsed/remaining,
candidate count, last failure kind with sanitized/truncated message, and any
bench-reset retry attempt/lifted/wait); the dashboard appends it to the
deadline line and records tier-exhaustion and bench-retry transitions in the
communication timeline. Failure text is passed through upstream-error
sanitization and capped at 200 chars; no provider headers or credentials are
exposed. Countdown numbers are approximate snapshots, interpolated
locally between frames. A paused read timer is labeled paused; a missing upstream
timer is not treated as a first-token or tool deadline. Snapshots older than 15
seconds are labeled stale instead of claiming the server has timed out.

Streaming waits publish periodic empty-choice SSE `kono.type=deadlines` bookkeeping frames.
They do not become assistant content, reset model-progress indicators, or extend
any deadline. The timeline retains the latest 24 distinct phase changes as local
message metadata and shows eight; it does not expose hidden reasoning, request
headers, or provider credentials. Existing tool cards continue to show tool
arguments/status/results under the current output-budget preferences.

## Settings

- Server: `KONO_CHAT_STATUS_INTERVAL_MS`, default **2000**, range **250–10000**.
  Maximum interval for deadline snapshots (existing transport idle
  intervals may be shorter). Live-read on each quiet wait.
- Server: existing `KONO_UPSTREAM_READ_IDLE_MS`, default **30000**. Admin server
  settings are process-local/nonpersistent; configure deployment variables to
  retain a change across restarts. A shorter global deadline still wins.
- Device: **Deadline warning threshold (seconds)**, default **10**, range 1–120.
  Display-only warning marker, not a new deadline.
- Device: **Show system communication timeline**, default on.
- Device: **Read-idle text continuation attempts**, default **1**, range 0–2.
  Can incur another model request. Zero disables idle recovery.

## Recovery and safety

After an idle timeout, the dashboard can continue a retained nonempty text-only
answer with a tool-free request at a checked UTF-8 append offset. It never
attempts this if the turn has requested or run tools, the user cancelled, or the
conversation changed. Existing global-deadline recovery remains capped at two
attempts; idle recovery has its own configured cap within that retry loop.
Repeated failures leave an honest partial-response notice and exclude that failed
turn from future model context, as before. Successful suffix generation is not a
guarantee against semantic repetition; the output remains visible for review.

## Limitations and verification

Intermediate status is available for streaming responses, not buffered JSON.
Routing snapshots report the active tier and its remaining budget plus the
last failure/bench-retry, but not per-candidate attempt countdowns within a
tier or individual tool sub-operation deadlines.
Tools show phase/status and the global countdown, not their internal sub-operation
deadlines. Progress before response headers/preflight has no live server telemetry.
Therefore this is not a claim of complete distributed tracing or visibility into
all provider internals. No live provider outage or browser session has been
reproduced. Full suite: 540 passed / 0 failed / 22 ignored. Full typecheck,
architecture, generated-index freshness, changed JavaScript syntax and diff
checks pass. Targeted UI orchestration/dispatch/telemetry integration: 40/0.
