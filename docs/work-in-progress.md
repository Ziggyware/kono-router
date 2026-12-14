# Current implementation progress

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
