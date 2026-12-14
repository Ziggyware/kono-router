# Kono Router — TODO (open items only)

Status snapshot: 2026-12-14, main @ `f728e5e` (docs refresh). Completed items pruned at owner order Dec 14 03:34 CST — history lives in `git log` and `CHANGES.md`. Render auto-deploys main; the owner is KONO's only user.

Standing rules (owner): 60-second rule (any step over 60 s is a design defect to refactor); proactive fixes/updates without waiting to be asked; check in ready work; try ALL providers before any error; timeouts park, never discard; descriptors everywhere (tool/provider/cache/error rows name the call); RAG + MiniLM are keepers; virtuoso quality, speed from parallelism not thinner verification (unless owner explicitly waives for a check-in).

## Dec 13 evening – Dec 14, 2026 — open items

- [ ] **Live backfill completion + counts** — PAUSED at owner order; resume only on his word, then record per-collection counts. Chat source was scanned 2/100 when paused; dedupe + yield guard protect chat on resume.
- [ ] **Editor color visual confirmation** — BLOCKED-ON-USER (phone).
- [ ] **Android long-press check** — BLOCKED-ON-USER (phone).
- [ ] **Turso database-scoped token** — BLOCKED-ON-USER: mint database-scoped token, set in Render, revoke pasted org token.
- [ ] **Virtuoso build loop decision** — BLOCKED-ON-USER (Dec 7 prompt).
- [ ] **Suite under 60 s** — sharded runner landed (`0629642`) but wall time still ~124 s on the contended cell; CPU floor ~100 s.
- [ ] **Index freshness** — CODE_INDEX goes stale after source edits; regen in the same change or generate at check time. Orphan coarse shards from snapshot pushes cannot be deleted by push-files.
- [ ] **Host flapping + counters** — Render free-tier restarts/OOM and counter resets on restart still occur; health-gated resume + park-not-fail mitigate user impact, counters not yet persisted.
- [ ] **Dev-host `ADMIN_SECRET`** — BLOCKED-ON-USER: set ADMIN_SECRET in the dev instance env (fail-closed is live; no admin tier until set).
- [ ] **Still unbuilt**: one conversation store; live host hardening; test-store isolation (shared default Deno KV accumulating 1,297 checkpoints — a real flake source).
- [ ] **BUG** /tmp is a 512M tmpfs and fills during contended suite runs; durable_workflow tests then fail "database or disk is full".
- [ ] **Residuals from completed work**: forged-tool `this` is real globalThis (needs VM); buffered patch gate never gates; `fs_patch_symbol` outside patch gate; up to 3 models/provider in sweep; hedge fan-out x3; scoreboard 250ms flush window; zombie WASM inference CPU; per-instance resume lock.
- [ ] **Pre-existing flakes** — 3 adjacent failures reproduce on clean main (2 backfill-hang timing, 1 tool_usage_admin disabled-enumeration); timing tests flake under contention.

## Specific endpoint/key preference — 2026-12-10

- [ ] Live-test/admit the user's Google Sheets entries and implement automatic authenticated Sheets synchronization. The sheet is accessible but non-tabular; live provider access and credential validity remain unverified. No untested credentials were admitted or committed.

## Read-idle timeout visibility and recovery — 2026-12-10

- Remaining scope: per-attempt/tier and individual tool countdowns, buffered intermediate progress, preflight live telemetry, and real browser/provider outage verification. See [chat-deadline-visibility.md](chat-deadline-visibility.md).
- Verification: full suite 540 passed / 0 failed / 22 ignored; typecheck, architecture, generated-index freshness, JS syntax and diff checks pass. Targeted UI orchestration/dispatch/telemetry integration: 40/0. No live browser/provider outage verification.

## Reply-file 20-item audit — 2026-12-10

- Verification: 529 passed / 0 failed / 22 ignored; full typecheck, architecture, generated index, JS syntax and diff checks pass. No unrelated backlog or live-provider verification claimed.

## File-update anchors and tiny reply files — 2026-12-10

- Verification: full suite 507 passed / 0 failed / 22 ignored; full typecheck, index freshness, architecture, harvest JS syntax and diff checks pass. No real browser/provider reproduction tested. Tiny-file fix covers reply harvesting; no general claim that all editor/rendering causes are reproduced.

## Timeout defaults and diff whitespace — 2026-12-10

- Verification: full suite 504 passed / 0 failed / 22 ignored; full typecheck, generated-index freshness, JS timing-settings syntax and diff checks pass. No real browser/provider validation performed.

## Nested stringified edit arguments — 2026-12-10

- Verification: nested container + tool regressions 35 passed / 0 failed. Final full suite: 502 passed / 0 failed / 22 ignored. Full typecheck, architecture checks, generated-index freshness and diff checks pass. No live provider/browser verification.

## Repeated file-read fix — 2026-12-10

- Verification: targeted browser harness/agent/chat regressions pass (43 tests). Full typecheck, JS syntax checks, generated-index freshness and architecture checks pass. Latest full suite: 499 passed / 1 failed / 22 ignored; the failure was the time-sensitive existing autofix freshness test (reported stale at age 4s), which passes on isolated rerun (10/0). Index/chat rerun: 47/0. No live browser/provider reproduction or deployment verification performed.

## P0 — Reliability / “stalls for a minute sometimes”

- [ ] **Retry-after bench reset can sleep up to 60s repeatedly** (`BENCH_RESET_WAITS_MS` goes to 60s) — good for rate-limit recovery, bad for perceived stalls; needs user-visible status and cap.
- [ ] **No request cancellation propagation audit** for all long-running tool/dispatch paths.

## P1 — RAG / retrieval (local)

- [ ] **Workspace RAG index is rebuilt per query** (`toolbox/context-rag.ts`): add a persistent per-workspace-signature chunk index/cache in KV/memory to avoid re-reading/re-embedding unchanged files.
- [ ] **RAG does not index tool call history persistently** across turns; only current request chat slice is passed. Persist tool-call/result summaries per session and retrieve them.
- [ ] **RAG does not index structured file symbols/AST** (only text chunks + file-structure listing). Integrate semantic index / symbol table for code-aware retrieval.
- [ ] **No incremental invalidation** when a file changes; cache key should use workspace sig + per-file hashes.
- [ ] **No RAG settings for budget/top-k/index scope/exclude globs** in UI (only on/off).
- [ ] **No visibility into what RAG injected** (debug view). Add a trace/event inspector in UI.
- [ ] **Chat-context retrieval is shallow** (last 12 messages, truncated). Add conversation-summary retrieval.
- [ ] **No dedupe across overlapping chunks/sources** beyond MMR.
- [ ] **No binary/large-file policy UI**; binary files are skipped silently.
- [ ] **RAG query uses only latest user text**; should consider active file, recent errors, and tool failures.

## P1 — Find / editor workflow

- [ ] **No “replace in results” review UI** (select matches/files before applying).
- [ ] **Search results are not grouped by file / collapsible**.
- [ ] **No search history / saved queries**.
- [ ] **No “open all results” / quickfix list**.
- [ ] **Regex replacement supports literal replacement only** (no `$1` capture UX / explicit toggle) — server side now done: `ws_replace` has `regex:true` with `$1` expansion (on main @ `a70ac47`); the find-panel toggle/UX is still missing.
- [ ] **Workspace search scans from in-memory cache + fs_list**; no server-side streaming/indexed search for very large workspaces.
- [ ] **Find bar does not highlight matches inside the editor gutter/overview**.
- [ ] **No find-in-diff / find-in-console / find-in-tool-output**.
- [ ] **`wiFind()` prompt fallback remains** for edge cases; remove once unified UI is fully reachable.
- [ ] **No keyboard shortcut for global workspace search from non-editor contexts**.

## P1 — Tool/agent UX

- [ ] **Tool diff preview only synthesizes for `fs_patch`/`fs_write`/simple edit args**; add support for more tools (`fs_move` summaries, `fs_delete`, `apply_patch` variants, multi-file edits).
- [ ] **No live diff for streaming partial `patch` strings** (JSON must parse first). Consider tolerant partial parsing.
- [ ] **Tool result diff rendering depends on `diff` field**; normalize across tools.
- [ ] **No side-by-side diff view** (unified only).
- [ ] **Tool calls panel is dense on mobile**; needs progressive disclosure.
- [ ] **No per-tool execution audit timeline** (only cards in chat).
- [ ] **Runner/browser-tool status is subtle**; failures can look like stalls.

## P1 — Settings / configuration

- [ ] **Many server AI features are env-only** and not visible in UI (probe intervals, provider keys, embed endpoint/model, RAG store limits, hedge budgets, timeout caps, strict errors, etc.). Add a read-only “effective config” diagnostics view.
- [ ] **Settings do not validate cross-field constraints** (e.g. tool choice requires tools enabled; gate requires tools; runner requires browser support).
- [ ] **No per-project/per-session settings profiles**.
- [ ] **No import/export of settings** (only chat export/import).
- [ ] **No “reset this section” for AI features**.
- [ ] **Image settings are split** (media prefs vs AI feature defaults) — unify clearly.
- [ ] **No setting for RAG auto-inject budget/k**.
- [ ] **No setting for stall continuation visibility/verbosity**.
- [ ] **No setting for max request timeout / strict errors mode (client-visible explanation)**.

## P2 — Chat / streaming

- [ ] **Streaming rendering re-renders whole message HTML on each frame** (`paint()` via `innerHTML`) — can jank on large messages.
- [ ] **Diff blocks are re-highlighted during stream** (good) but no incremental line append.
- [ ] **No copy-as-patch for whole assistant message** (only code blocks / tool diffs).
- [ ] **No “show raw SSE / debug stream” toggle**.
- [ ] **Reasoning/tool activity and answer can be hard to distinguish on long runs**.
- [ ] **No persistent cancel confirmation / partial-result marker** beyond “stopped”.

## P2 — Workspace / builder

- [ ] **Auto-fix has chain caps but limited explainability** (why it fired / why it stopped).
- [ ] **No git status/commit UI** despite being in a git repo.
- [ ] **Workspace file structure RAG index is not shown** to the user.
- [ ] **No “index workspace now” action / status indicator**.
- [ ] **Preview/runtime errors and static diagnostics are related but not unified into one timeline**.
- [ ] **No safe “replace in workspace” refactor preview**.

## P2 — Learning / evaluation / observability

- [ ] **Learning signals are local heuristics**; no user-visible model of what was learned.
- [ ] **No per-feature telemetry dashboard** (RAG hit rate, stall causes, gate outcomes).
- [ ] **Trace UI depends on admin secret** and is not friendly for ordinary debugging.
- [ ] **No automated regression tests for streaming diff rendering, find UI, RAG injection, or stall budgets**.

## P3 — Cleanup / tech debt

- [ ] **Large monolithic UI files** (`chat-complete.js`, `workspace-kit-tools.js`, `index.html`) are hard to change safely.
- [ ] **Inconsistent naming** (`kono_*` vs legacy `nokey_*`) still present.
- [ ] **No type-checked frontend build** (plain JS served directly).
- [ ] **No lint/format CI gate** visible in repo scripts.
- [ ] **Code index / docs can drift** (work-in-progress notes stale generated index).
- [ ] **Duplicate state for some prefs** (workspace auto-fix vs params) — synced now but should have one source of truth.

## Verification needed for this turn

- [ ] Run `deno test` / project test suite (not run here).
- [ ] Browser-check: settings drawer renders AI Features, values persist/reload.
- [ ] Browser-check: diff blocks render green/red in streaming and final messages.
- [ ] Browser-check: fs_patch/fs_write tool calls show diff preview and copy-patch works.
- [ ] Browser-check: Ctrl+F opens unified find, Workspace scope searches and opens results.
- [ ] Browser-check: replace/replace-all works in current file.
- [ ] Manual check: `kono_rag` request field is accepted and RAG context is injected.
- [ ] Manual check: gate off/auto/always behavior.
- [ ] Confirm no regressions in chat send/stream/retry.

## Tools layout / handoff batch — 2026-12-10

- [ ] Review every setting for relevance, default, scope, format, range,
  dependencies and help text; consolidate ownership and add shared validation.
- [ ] Redesign every screen in staged, verified slices; consolidate CSS and
  components, preserve navigation during scrolling, test keyboard/mobile/zoom.
- Verification after layout changes: check passes; 8 focused tests pass;

## Known-regression / admin environment batch — 2026-12-10

- [ ] Persist/replicate approved settings through a durable configuration layer
  if required; this editor intentionally does not mutate hosting configuration.
- [ ] Broader known reliability, settings inventory and browser/UI work remains
  as detailed in known-bugs.md; these are not all resolved by fixing regressions.

## Request-lifetime reliability batch — 2026-12-10

- [ ] Audit every adapter's ability to stop side effects, ingress middleware
  limits and CPU-bound work; request cancellation is not transactional rollback.
- Tests and final verification counts are recorded in work-in-progress.md.

## Read-idle false-positive regression — 2026-12-10

- [ ] Verify against the user's actual provider/trace; the pasted transcript
  does not establish which of the two reproduced paths caused that request.

## Main chat tool-response visibility — 2026-12-10

- [ ] Real browser/mobile verification and per-call live completion events within
  parallel batches remain follow-ups (current updates are round-level).

## Tool simplification and timing/output controls — 2026-12-10

- [ ] Platform cron rescheduling, some policy-derived/legacy timing values and
  live browser/provider testing remain out of scope for this pass; see
  tool-settings-audit.md for explicit exceptions rather than assuming every
  time-related literal has become editable.

## Specific endpoint URL presets — 2026-12-10

- [ ] Live-verify provider presets with the user's account/model/key combinations; URL suggestions are not validated preferred entries.

## Live verification harness — 2026-12-10

- [ ] Still open (needs owner's deployment/accounts/devices, see runbook
  manual checklist): deployed-instance run, your provider keys/presets,
  Google Sheets live sync, the reported live `120s` deadline, Turso
  restart-durability, Safari/Firefox/real-phone/assistive-tech checks.

## Idea list — 2026-12-14 (owner directive)

Sensible:
- [ ] One call ledger: every client/server call recorded once with its
  descriptor (purpose, method, path, status/shape, latency, cause),
  queryable from UI + CLI.
- [ ] Errors write regression tests: a surfaced error can be captured as a
  named failing test (fixture from the call ledger) before the fix lands.
- [ ] Cache verifies/quarantines: cached bodies verified on serve;
  poisoned entries quarantined with diagnostics, route self-disables,
  uncached fallback (started 2026-12-14 in response-cache + client).
- [ ] Resource governor: one budget authority for memory/CPU/bandwidth
  with admission control instead of per-feature caps.
- [ ] Durable run state machine: runs as explicit persisted states with
  legal transitions, no implicit resume/park states; browser/CLI/phone
  as attachable views.
- [ ] Provider intel per task-class with cost: scoreboard split by task
  class x shape, quality prior joined with actual cost/latency per class,
  Pareto frontier per lane.
- [ ] `kono doctor` + CI smoke: one command that probes health, cache,
  providers, storage, UI bundle; same smoke runs in CI.

Real:
- [ ] KONO improves KONO self-fix loop: ledger errors → proposed patch →
  regression test → reviewer gate → check-in, owner approves.
- [ ] Branching runs, best-branch-wins: fork a run at a checkpoint,
  race branches, keep the best by eval, discard the rest.
- [ ] Deterministic replay (build first): record inputs/provider outputs
  so any run replays bit-for-bit offline for debugging and evals.
- [ ] Semantic cache: cache by meaning, not exact prompt; build when
  bandwidth/latency bites.
- [ ] Live invariants dashboard: invariants (no poisoned cache, no
  unshaped errors, budget headroom) checked continuously, shown live.
- [ ] Chaos shadow: shadow traffic with injected faults (502 HTML, gzip
  poison, truncated JSON) proving fallbacks before users hit them.
- [ ] Attention-budget UI: UI spends the owner's attention like a budget;
  only decisions/errors that need him surface, the rest is ledger.

Build order: deterministic replay → live invariants + self-improvement
loop → branching runs; semantic cache when bandwidth/latency bites.
