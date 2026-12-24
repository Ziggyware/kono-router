# Current implementation progress

## Snapshot — 2026-12-24 (connectivity branch, unmerged)

Follow-up on this branch (post PR #120 merge): quiet-wait telemetry coalescing
(`routes/chat/idle.ts` + `routes/chat.ts` signature), `stream_attempt_batch` server
coalescing + UI unwrap (`routes/chat/stream-attempt.ts`, `ui/chat-stream-rows.js`,
`ui/chat-stream.js`, `ui/chat-wire.js`), routing-attempts comment dedupe
(`routes/chat/stream.ts`), KV-persisted provider-fatal benches (`engine/learning.ts`,
`hydrate.ts`), keyless registry prune 53 → 28 (see docs/connectivity-20-improvements.md),
Z.AI `zai` key-pool entry, and the 2026-12-28 date-slip fix from PR #120.

## Snapshot — 2026-12-24 (merged via PR #120)

Routing v2 is now the only routing path; the four-tier ladder is deleted
outright (`KONO_ROUTING_V2` is gone, `KONO_CHAT_TIER*_MS` budget knobs
deleted, `HedgePolicy` plumbing phase-window-driven). SSE deadline frames
carry `phase_elapsed_ms` / `slo_ms` / `slo_remaining_ms` (tier fields gone);
the deadlines chip and wire view render phase + SLO countdown, bench-retry and
last-failure. Fast-fail repro (c)/(d) rewritten and green; the four
base-red tests (quiet-SSE, modern_tool_settings ×2, agent_read_loop) remain
red and are not routing regressions.

New admin surface: `GET/PUT/DELETE /v1/admin/settings` (admin-gated,
revision-guarded, all-or-nothing validation, `Cache-Control: no-store`) backed
by the operational registry (~95 rules incl. the new phase/SLO/quarantine
rules and `KONO_UPSTREAM_SILENCE_BUDGET_MS` / `_REASONING_MS`). The dead
`/v1/admin/environment` contract was dropped from OpenAPI; the same operation
is served at `/v1/admin/settings`. `KONO_PROVIDER_COOL_MS` moved behind the
deadline authority (`engine/deadline.ts providerCoolMs()`).

New **Settings → Router** screens (process-local, admin-gated, restore =
deployment): **Routing · Phases & SLO**, **Performance · Timeouts & Heartbeat**
(silence budgets, wall budget, per-mode floors/ceilings, hedges, heartbeats),
**Reliability · Bench & Quarantine** (bench wait, provider cool-down,
fatal-class bench, exhaustion bound, shape quarantine). Search + palette +
arrow-key navigation wired.

UI overhaul ("instrument panel", design system v3, `ui/overhaul.css` layered
after dashboard.css): v3 tokens (elevation scale, focus ring, hairline accent,
sheen), refreshed header/settings-sheet/buttons/inputs/toast/live-strip,
reduced-motion honored, light theme elevated. Runtime reference docs
regenerated (`tool-settings-reference.md`, `timing-sites.md`).

## Snapshot — 2026-12-14 (main @ `27e9c2b`)

Dec 13 evening–Dec 14 landings: tools page (`882581e`), bandwidth+cache
(`4611828`), stream fix (`e927804`), lavish UI (`584d043`), resume-502
(`b7716cd`), backfill memory/baseline/hang (`d080b2b`/`4cbab96`/`42dbbbb`),
tool descriptors (`5985090`), resume+trace+admin password (`f5488f3`),
backfill pause + chat yield (`16cfb9f`, live job PAUSED at owner order),
parallel tools (`67aeb73`), try-all-providers (`c2f8faf`), provider
intelligence (`e34ceb8`), stream display (`abef2ce`), fix-failing-messages
(`e4c458a`), rate-limit removal (`e2dd639`), timeouts park (`3d0c081`),
test CLI (`27e9c2b`). Full ledger + requests + ideas + open items:
[TODO.md](TODO.md). In flight: error-diagnostics packet. The Dec 8 body
below is history.


This is a working status record, not a release certification. It describes the
changes on the current working branch as of 2026-12-08.

## In this work

- **Editor intelligence:** bounded workspace TypeScript/DOM analysis, static
  HTML ID inference, and completions including inline HTML scripts. Inline
  semantic inspection analyzes up to four scripts independently. A global dock
  mirrors the open editor; Ask AI stages the caret snapshot for user review.
  Static HTML IDs are heuristic and source-derived values may be present.
- **Role guidance:** fixed, allowlisted guidance is selected automatically from
  self-reported outcomes. Namespace-scoped versions support history, rollback,
  and resume; KV updates use compare-and-swap. This is not generated skills or
  an independent test of behavioral improvement.
- **Agent workflows:** bounded in-request DAG execution propagates failures and
  passes limited direct dependency summaries as untrusted data. The new run ID
  identifies a seven-day status-only record; `workflow_status` reads it. No task
  text or reports are persisted in that record. Running waves are visible and
  status reads flag possibly stale snapshots without asserting failure; a crash
  or uncooperative runner may still leave `running`. Records do not resume work
  or undo side effects.
- **Peer bridge:** operator-configured MCP accepts bounded SSE until the final
  RPC response; A2A remains JSON-only. The bridge is admin-only and does not
  forward live events or reuse MCP sessions.
- **Evaluation:** `eval_cases` checks supplied text; `eval_agents` runs reviewer
  subagents and grades their returned text. Reviewer tools share the workspace
  and may have side effects. Neither tool establishes factual correctness.

## Verification and open work

- Targeted tests cover the above paths; tests use stubs rather than a live model
  or MCP/A2A peer. No browser verification has been performed.
- The full suite run before the most recent edits returned 385 passed, 10 failed,
  and 22 ignored. Some failures were stale test assumptions around UI bundle
  slices, status wording, pixel response shape, and script counts; those tests
  have since been corrected and rerun. The generated code index was stale.
  Those cases were subsequently investigated and pass in targeted reruns: the
  compiler mock now finds its prompt among system messages, tool-plane assertions
  distinguish learned lessons from the optional preamble and progress from
  completion, and client-owned tool calls no longer emit a false running status.
  A subsequent full Deno suite rerun passed: 402 passed, 0 failed, 22 ignored.
  Ignored tests and live browser/model/peer verification remain outstanding.
- Durable execution/resume, safe retries, transactional restore, independent
  verification and sandboxed model evaluation remain unfinished. The global
  dock mirrors editor state, not semantic analysis of arbitrary app views. Full
  MCP/A2A protocol and live interoperability are not established.
- Automated skill guidance is limited to fixed templates; model-generated skills
  with independent validation remain unfinished. Full end-to-end release
  testing, including desktop/mobile browser accessibility, remains outstanding.

### Forged tool name collisions

Built-in tool names and aliases are reserved against newly forged tools and
against registration of persisted forged definitions. This prevents a stored
`write_file` tool from shadowing the `fs_write` alias. Colliding persisted
records are left intact but skipped with a server log message; an operator can
inspect and retire or rename them. Deploy and restart to clear any previously
registered in-memory collision. This does not repair unrelated forged code:
its JavaScript runs in the router environment, where CommonJS `require` is not
available; use supported `api` capabilities instead.

### Verification audit (2026-12-08)

See [verification-audit.md](verification-audit.md) for the current automated
and Chromium results, fixes, eight skipped external KV tests, and unverified
live/cross-browser behavior. The earlier no-browser note above is historical.

### Recovery and Boost follow-up

Workspace restore now records a discoverable pre-restore safety checkpoint and can recover from a damaged partial workspace via an explicit backup bypass. This improves recovery but is not transactional or safe against concurrent writers; see `agent-capabilities.md`. Boost now distinguishes router/transport failures from rejected model proposals, preserves attempt budgets for interrupted requests, and exposes skip/no-candidate diagnostics. Browser tests use mocked providers; live-provider success is still unverified.

### Durable workflow foundation

The opt-in `durable_workflow_*` journal persists plans and step claims in configured KV and supports explicit continuation and operator reconciliation. This is sequential, in-request execution—not an autonomous worker, automatic crash recovery, transactional side effects or exactly-once execution. See `durable-workflows.md`. Live provider and remote KV interoperability remain unverified.

## Reliability batch — 2026-12-10

- Bounded and abortable upstream header/first-token and committed-tail reads;
  configurable interactive tier, attempt and global budgets; one capped bench
  reset wait. README documents settings and precedence.
- Fixed missing specialist runner import discovered by type checking.
- `deno task check` passes using npm-distributed Deno 2.9.9. Final full suite:
  443 passed, 5 failed, 22 ignored; all 6 focused timeout tests pass. See
  TODO reliability notes for the failing cases. No live provider/browser run.
- Not complete: live routing-status UI, uncooperative tool cancellation, total
  deadline including preflight, and lower-priority RAG/find/settings work.

## Tools layout and next-session handoff — 2026-12-10

- Fixed closed AI code editor visible over Forge/Evolution controls: author
  inline flex was overriding the browser closed-dialog rule. Open/closed state
  now controls display; dialog has a fixed-in-layout Close header and scrollable
  body, and an accessible title.
- Tools tabs stick inside the page scroller; shell uses dynamic viewport height
  while retaining global navigation outside content scrolling. Added two source
  contracts, not a substitute for real browser testing.
- Full check passes; focused tests: 8 passed. Final full suite: 445 passed,
  5 failed, 22 ignored. Adjacent Tools scripts pass node syntax checks.
- Known defects and exact failure categories: `docs/known-bugs.md`. Next prompt:
  `docs/next-arena-prompt.md`. Comprehensive settings review and all-screen UI
  redesign are explicitly future work, not completed in this batch.

## Known-regression fixes and admin environment editor — 2026-12-10

- Resolved all five previously failing checks. Preserved structured find
  results (corrected stale test), added missing CPU icon, extracted cohesive
  dispatch/settings/find helpers rather than raising size ceilings, regenerated
  the code index. The architecture scan also exposed two oversized baseline UI
  scripts; their new slices preserve global function names/load order.
- Added Settings → Server environment and GET/PUT `/v1/admin/environment`.
  Explicit configured admin secret required (disabled without one). Supports
  33 allowlisted live-read non-secret settings; integer/range and floor/ceiling
  validation, opaque per-process revisions, all-or-nothing validation, startup
  restore, no caching, no privileged URL fallback, confirmation and clear help.
- Runtime edits do not persist or replicate, and do not alter deployment env.
  Credentials, URLs, arbitrary variables and startup-only options excluded.
  API security/validation tests and OpenAPI contract included.
- Final verification: `deno task check` passes; `deno task test`: **453 passed,
  0 failed, 22 ignored**. Targeted find: 5 Node tests passed; generated-index
  suite: 12 passed. Changed JS passes `node --check`. No live browser/provider
  verification; ignored tests and known open reliability/UI limitations remain.

## Request-lifetime / honest transport reliability — 2026-12-10

- Added one request lifetime at chat handler entry, before JSON parsing,
  hydration and ranking. Provisional cap is the largest configured mode cap;
  explicit/inferred mode selection charges elapsed setup time, never resets it.
  Existing ingress middleware and CPU-bound work are outside this timer boundary.
- Guarded asynchronous setup, ranking, context, model collection, gates and tool
  waits. RAG combines request/local signals. Cancelled waits cannot resume into
  another model/tool round, but in-flight uncooperative side effects cannot be
  rolled back. Added abort checks around tool hydration/microtask scheduling.
- SSE response cancel immediately aborts even during pending next(); keepalives
  and buffered whitespace terminate on deadline/disconnect. Early deadline
  errors are 504 JSON; after headers commit, JSON/SSE error frames signal timeout.
  Timer/listener cleanup includes routing heartbeat and hedge attempt cleanup.
- Partial/stopped replies with output are labelled and kept visible/stored but
  excluded from future model history with their related tool replies; final
  builder harvest is skipped. No transparent partial-text restart is added.
- Verification so far: full check passes; full suite **466 passed, 0 failed,
  22 ignored**. Focused lifetime/tool cancellation tests: 12 passed; Node chat
  activity/history tests: 4 passed. Final verification rerun is recorded in PR.
- No live browser/provider run. Live tier/attempt/failure/wait metadata and its
  compact UI remain the next bounded batch; full adapter/ingress audit remains.
- Final rerun: **466 passed, 0 failed, 22 ignored**; full check and generated
  index freshness pass, changed JS syntax checks pass. One intervening full
  run hit the existing wall-clock-sensitive autofix freshness assertion
  (`stale` runtime report); its isolated suite passed 10/10 and the complete
  rerun passed without changing that unrelated test. Retain as a timing risk.

## Read-idle false-positive regression — 2026-12-10

- Reproduced two false timeout paths: parsed-delta watchdogs included active
  parser/tool-wrapper buffering, and SSE [DONE]/finish_reason could still wait
  for HTTP EOF. Switched committed-body watchdogs to outstanding raw-byte reads;
  completion markers terminate/cancel the body. Pull-driven decoding prevents
  read-ahead watchdogs during downstream backpressure.
- Env name/default/range unchanged. Incoming bytes, including relay heartbeats,
  reset idle; actual silence and independent first-token/global caps still abort.
  Updated admin setting help and README/investigation/TODO/known-bugs notes.
- Verification: focused upstream tests **11 passed**; full `deno task check`
  passes; full `deno task test`: **471 passed, 0 failed, 22 ignored**. Generated
  code index regenerated. No browser JS modified. Actual user provider/trace
  reproduction and deployment remain outstanding; no secrets added.

## Main transcript tool responses — 2026-12-10

- Added bounded tool result copies to streaming/buffered round metadata, keyed
  by call ID, plus intermediate quiet assistant messages (including running
  cards). Main transcript renders escaped results with explicit truncated,
  pending and unavailable states, and puts tool exchanges before the final text.
- Result display caps: 4000 chars/tool and 16000 chars/round; assistant display
  8000 chars/round. Actual model messages/results are unchanged. Chat metadata
  retains display records without duplicating them into future model history.
- Three focused display tests cover result IDs, errors, caps, unchanged model
  results and escaped rendering. Live browser and per-call parallel completion
  updates remain outstanding; the current stream publishes round-level updates.

## Deadline continuation and streaming — 2026-12-10

- Implemented 600000ms chat defaults (900000ms reasoning), preserving existing
  env overrides and the 1800000ms configuration ceiling.
- Dashboard automatically resumes deadline-interrupted nonempty text up to twice,
  preserving the prefix and checking UTF-8 append offsets. Tools/build gates are
  disabled on resume; Stop cancels the chain. Empty/tool-call responses are not
  blindly retried. Provider byte-range resume is not supported; semantic suffix
  fidelity still depends on the model following the continuation instruction.
- Removed quiet collection of tool-bearing streamed generations: text now flows
  through the normal streaming path while owned tool arguments remain held.
- Browser SSE handles split CRLF and UTF-8 and closes at DONE. Added mocked UI,
  byte-offset and server live-text regression coverage. Real browser/provider
  verification remains outstanding; buffered API responses remain buffered.

## Tool simplification and timing/output controls — 2026-12-10

- [x] Audit canonical tools/aliases; canonicalize and deduplicate schema exposure
  for all vendor formats, preserve distinct tools and review-only features.
- [x] Simplify file operation guidance; add fs_update aliases without another
  implementation, true append alias semantics, exact byte pages with hashes,
  write dry-run/syntax-safe mode/no-op detection, and reject mixed patch formats.
- [x] Add independent device output visibility/expansion and server per-call,
  per-round/interim capture controls; keep escaped tool results in main chat.
- [x] Expose grouped tool execution/argument duration controls and operational
  network/verification/host/retry/cache timing settings with defaults, units,
  ranges, dependencies, atomic validation, search and nonpersistent admin edits.
- [x] Add 50 browser timing preferences, isolated-frame propagation, defaults-only
  reference generator, and source timing audit. Preserve architecture limits.
- [ ] Platform cron rescheduling, some policy-derived/legacy timing values and
  live browser/provider testing remain out of scope for this pass; see
  tool-settings-audit.md for explicit exceptions rather than assuming every
  time-related literal has become editable.

## JSON-string object arguments — 2026-12-10

- Tool coercion JSON-parses strings where a schema expects an object, including
  nested fields and array items. Removed the separate three-wrapper decoding
  cap in favor of the existing bounded schema-depth ceiling (24); repeatedly
  serialized provider payloads no longer remain strings after three parses.
- Added root/nested/item and fs_update execution regressions, invalid-JSON/wrong
  container rejection, strict-validator behavior and ordinary-string preservation.
  Strict coerce:false validation remains strict; tool execution uses coercion.
- No live provider transcript was supplied for this instance; regression coverage
  confirms the reproduced repeated-serialization path, not a deployed diagnosis.

## ONNX local fallback + settings overhaul — 2026-12-22

- New local fallback: when every provider fails, the router answers with a
  small instruct model running in-process (transformers.js / ONNX Runtime,
  the same runtime as the local embedder) instead of the all-providers-failed
  error. Streaming and buffered paths both emit it, marked
  `kono.local_fallback` with provider `kono-onnx`. Any local failure (model
  unavailable, download failure, inference timeout, memory governor) degrades
  to the legacy degraded response. `KONO_ONNX_*` env vars configure it;
  `KONO_ONNX_ONLY=1` makes ONNX the only chat backend (dispatch short-circuits
  to zero candidates and the exhaustion machinery carries the turn to the
  local responder). `KONO_ONNX_PREWARM=1` prewarms at boot (opt-in).
- New admin screen **Settings → Router → Local fallback model** (`/v1/admin/onnx`,
  admin-password gated, process-local overrides, revision-checked,
  all-or-nothing validation, restore = deployment values): enable/disable,
  **Only use ONNX**, a catalog of 9 ONNX-ready models (SmolLM2 135M→Qwen2.5 3B,
  Qwen3 0.6B, Llama 3.2 1B, legacy GPT-2), custom repo id, dtype (q8/q4/q4f16/
  fp16/fp32), max new tokens, temperature/top-p/top-k/repetition penalty,
  input character budget, first-load/inference/idle-unload budgets, sampling
  seed. Nothing loads until the first fallback.
- **Removed the Server environment settings screen** (Settings → Router →
  Server environment), its `/v1/admin/environment` routes and its browser
  editor script. The live-read `engine/runtime-settings.ts` stays (tests and
  the deadline authority use it); deployment `KONO_*` variables are the
  configuration again.
- Settings search and the command palette index the new screens and
  preferences automatically (schema-driven).
- New **Settings → Agent → Research**: research depth (Standard/Deep) — Deep
  raises retrieval budgets server-side (web search limit 8→12, fetch_pages
  default 0→2, page budget 1500→2500 chars; rag_search k 8→12, passage budget
  6000→9000, only when the model omits them) and injects a research directive
  (multiple independent sources, inline URLs for web claims, primary-source
  preference, unverifiable claims labeled). Source-link and source-preference
  preferences alongside deep mode.
- New look-and-feel settings (Environment · General): **Corner style**
  (sharp/standard/round via the base radius tokens), **Surface depth**
  (flat/standard/deep via the shadow tokens), **Accent glow** (soft accent
  glow on primary actions), **Film grain** (fixed 5% SVG-noise overlay).
  New `ui/look-and-feel.css` loads last; additive rules only.
- Message footers show a "local model" badge on ONNX-fallback turns.

## Streamlining pass — 2026-12-22 (same branch)

User directive: the system was slow, created too many board tasks (six entries
per queued/decomposed task: one feature + five phase sub-tasks), and output
errors cascaded into more task creation and retries.

- **Flat tasks by default.** Queued requests create plain `task` entries
  (acceptance criteria still attached when real, boilerplate filtered out);
  `kono_request_tasks` now instructs the model to add one plain task per
  planned item, never `kind:"feature"`, never invented extras. The workspace
  tool preamble says the same ("one flat task per distinct outcome; feature
  kind only when explicitly asked"). The explicit `kind:"feature"` path
  (scope/design/implement/test/complete, evidence gates) is unchanged and
  remains the right tool for genuinely large asks.
- **Provisional rows are one row per planned task** — no more six fake rows
  per request while streaming.
- **Error-streak breaker (both round paths).** When every executed tool call
  in a round fails (≥2 failures, 0 successes), the loop pushes a directive
  instructing the model to take a materially different approach once or answer
  and state the blocker, and sets `tool_choice:"none"` for the rest of the
  run — the error can no longer fan out into retries and fresh board tasks.
  `read_loop_stopped` semantics are untouched.
- **Suite hygiene:** `deno task test` and `test:checked` now set
  `KONO_ONNX_ENABLED=0` so degraded-path tests never attempt model downloads
  (the cause of the wave of network-shaped failures on this branch); ONNX is
  covered deterministically by tests/onnx_fallback_test.ts with an injected
  generator.
- Fixed `look-and-feel.css` link order to honor the pinned `polish.css
  loads last` contract; fixed the queued-request prompt wording so the static
  "Do not create duplicate tasks" contract holds.
- **Per-turn RAG preflight is bounded** (k 12→8, budget 16k→8k chars; hit
  slice 12→8) since the block rides every tool round of the turn — it used
  to re-serialize up to 16k chars of context per round.
- **Pre-existing latent crash fixed:** `toolbox/rag-ingest.ts` created its
  module-level shared ingester eagerly, reading `MAX_CHUNKS` during circular
  module evaluation (temporal dead zone). The shared ingester is now created
  lazily on first use; the three rag fusion/admin-query/shared-dedupe test
  files that died with `ReferenceError: Cannot access 'MAX_CHUNKS'` now run
  and pass (20/20). Reproduced at base in isolation before the fix.
- **CSS contract decided:** `lavish.css` / `chat-linear.css` stay in-tree as
  alternate single-surface themes (chat_view_reveal_test consumes them) but
  are NOT linked at runtime; index.html loads `look-and-feel.css` before
  `polish.css`, and polish.css remains the final stylesheet (pinned by
  view_polish_test). lavish_ui_test.ts was updated to pin the shipped
  contract instead of the superseded Dec-13 "lavish/chat-linear last" one.
  view_polish_test's "thick edges" failure reproduces identically at base
  (dashboard/task-board raw CSS; polish.css caps at runtime) — left as-is.
- **Local fallback hardening:** the catch path in routes/chat.ts reuses the
  prepared transcript stashed on the request state by setup (no re-parse of
  the consumed request body; the body re-parse remains as a fallback), and
  the buffered/SSE degraded branches skip ONNX generation when the client
  already disconnected instead of spending inference nobody will read.
- **Verification (final):** `deno task check` exit 0; `deno task index` +
  `index:check` fresh (fingerprint 26223891c1e82cd2); `deno lint` clean on
  touched files (dropped one pre-existing unused import); `deno fmt` not
  enforced in this repo (base files equally unformatted) — left untouched.
  Full sharded suite vs the detached base worktree (0d90d90), identical
  commands and env (KONO_ONNX_ENABLED=0, 129–132 files per shard):
  zero failing test at current that also passes at base, and three
  base-failures now pass (upstream_403 UI escape-paint assert,
  lavish_ui_test contract, bandwidth cache test). Shard 1: 804 passed /
  43 failed at current vs 802/44 at base. Shard 0: 796 passed / 43 failed
  vs 794/45 at base (base aborted early on the rag TDZ crash; its remaining
  failures match). All remaining failures reproduce at base: provider-registry
  count >=100 contract (environment: 55 configured, expected by dispatch /
  health / exhaustive-sweep tests), workspace_autofix server contracts,
  packet-C ceiling (chat-complete.js 36,896 B > 24,000 B, base 37,200 B),
  settings-nav "Source boosting" contract (absent at base too), JSDOM/UI
  contracts, timeout defaults, etc.
- Multi-round tool runs: an all-failed tool round (≥2 calls, 0 successes)
  now sets tool_choice "none" with a do-not-retry/do-not-spawn directive —
  verified by the breaker tests; read-loop tests remain pre-existing-fail
  at base and current identically.
