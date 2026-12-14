# Kono Router — TODO (missing & incomplete features)

Status snapshot: 2026-12-14 early, main @ `27e9c2b` (test CLI). Render auto-deploys main; the owner is KONO's only user. Previous snapshot was 2026-12-13 evening @ `0629642`; the Dec 13 evening–Dec 14 landings below supersede it.
This is a working backlog, not a release plan. Items are grounded in code inspection and the current docs (`docs/work-in-progress.md`, `docs/verification-audit.md`, route/engine/ui source).



## Index

- [Dec 13 evening – Dec 14 landings, requests, ideas](#dec-13-evening--dec-14-2026--landings-requests-ideas)
- [Exhaustive landing ledger Dec 12–14](#exhaustive-landing-ledger--dec-12-2026-to-dec-14-2026)
- [Dec 13 landings and in-flight work](#dec-13-2026--landings-and-in-flight-work)
- [Dec 12 landings and in-flight work](#dec-12-2026--landings-and-in-flight-work)
- Backlog below: P0 reliability, P1 RAG/find/tool-UX/settings, P2 chat/workspace/observability, P3 cleanup, dated Dec 10 batches, verification checklists.
- Standing rules (owner): 60-second rule (any step over 60 s is a design defect to refactor); proactive fixes/updates without waiting to be asked; check in ready work; try ALL providers before any error; timeouts park, never discard; descriptors everywhere (tool/provider/cache/error rows name the call); RAG + MiniLM are keepers; virtuoso quality, speed from parallelism not thinner verification (unless owner explicitly waives for a check-in).

## Dec 13 evening – Dec 14, 2026 — landings, requests, ideas

Landed on main (chronological; every hash verified in `git log origin/main`):

- [x] **Tools page cleanup** — `882581e`. One page, search + All/Used/Unused/Off chips, tap-to-expand detail; admin `?include_disabled=1` so OFF tools stay visible/re-enableable.
- [x] **Todo packet** — `27195b5`. Autofix/code_index root-cause fixes, shared jsdom harness, 48 KiB index shards, `GET /v1/tools/disabled`, question reattach UI, fast-fail follow-ups.
- [x] **Backfill stall fix** — `9d5137d`. Per-run/per-op timeouts with skip+record, heartbeat progress, embed batch 16, write concurrency 8.
- [x] **Bandwidth + response cache** — `4611828`. gzip (never SSE), ETag/304 + immutable version-stamped assets, 177-byte lite health ping, auth-scoped response cache with mutation busts.
- [x] **Stream silent-death fix** — `e927804`. Terminal error frames + `[DONE]` everywhere, checkpoint + auto-resume, failure card shows real error + Resume.
- [x] **Ultra-lavish UI** — `584d043`. Jewel-box brutalism overlay (`ui/lavish.css`), glass/gradient/motion on the Brutalist spine, zero assets.
- [x] **Resume-502 fix** — `b7716cd` (+ `6116d68` dead-claim release). Bounded resume steps, JSON errors always, turn options preserved, client transient-retry.
- [x] **Never surface 429/503** — `15f8504`, `e2ca018`. Fail over across endpoints/models; resume internal lane failover + degraded 200.
- [x] **Backfill memory bound** — `d080b2b`. Heap guard (384 MB ceiling, shrink/pause), ids-only paged dedupe, windowed flush, byte-capped embed batches.
- [x] **Baseline memory** — `4cbab96`. Embedder lazy by default (prewarm opt-in `KONO_EMBED_PREWARM=1`), idle unload + unload after backfill, response cache 8 MB byte cap, `memory_mb` on health; idle RSS 369 MB -> 115 MB.
- [x] **Backfill hang watchdog** — `42dbbbb`. Hard timeouts+aborts on embed inference (session recreate), libSQL fetch, ingester flush abandon; 90 s watchdog skip+record, independent heartbeat, 8 MiB per-run cap, orphan-proof job index.
- [x] **Tool-row descriptors** — `5985090`. `add 3 pending <title>` + notes panel, `fs_list (path) N folders, M files`, per-tool templates, op color-coding, descriptive fallback; computed at render so old transcripts improve.
- [x] **Resume resilience + trace view + admin password** — `f5488f3`. Health-gated backoff resume, park-not-fail, SIGTERM drain, idempotent resume; full-height traces with chat descriptors; real `POST /v1/admin/password` (bootstrap/change, scrypt KV), Tools-tab disclosure.
- [x] **Backfill pause/cancel + chat yield** — `16cfb9f`. `POST /v1/rag/jobs/:id/pause|cancel`, boot sweep holds paused, backfill yields while chat is active, RAG panel job controls. **Live backfill job is PAUSED at owner order (Dec 13 22:13 CST) — do not resume without his word.**
- [x] **Parallel tool execution** — `67aeb73`. `parallelizable` marking (39 read-only tools), segment scheduler with serial barriers, cap `KONO_TOOL_PARALLEL_MAX`, `parallel xN` timeline grouping, model batching guidance.
- [x] **Try ALL providers before any error** — `c2f8faf`. Exhaustion engine, sweep waves over the unattempted remainder, every failure class retryable-elsewhere, mid-stream checkpoint+continue, structured exhaustion error naming every provider tried. Residual: up to 3 models/provider by default (`MESH_SWEEP_MODELS_PER_ENDPOINT`).
- [x] **Provider intelligence** — `e34ceb8`. `wrong_shape` failover (HTML-200 never surfaces), dynamic per-tuple scoreboard ordering, arena.ai prior blend, hedged top-K first-correct-token race (`KONO_HEDGE_TOP_K`, default 3 — triples initial fan-out, env-tunable to 1), Tools-tab scoreboard.
- [x] **Provider stream display** — `abef2ce`. `first8 ... latest24    relative_path+name:(total)` rows per attempt, pastel solidify animation on changed values, winner/loser outcomes.
- [x] **Cold-start ride-out** — `443b75f`. `req()` GET retry, idempotent password-save retry, chat send-loop fix.
- [x] **Fix all failing messages** — `e4c458a`. Save&test health-gated retry + cause messages + save persists; arena indexed lookup 833 ms -> 11 ms; traces list 15.5 MB -> 93 KB; scoreboard write coalescing (250 ms flush window — process death inside it loses last observations); failing-messages regression suite 10/10.
- [x] **Remove all rate limiting** — `e2dd639`. No bucket/free-tier in the `/v1` gate; clients retry through host-edge 429s.
- [x] **Timeouts park, never discard** — `3d0c081`. Patch decisions park indefinitely by default (`KONO_PATCH_DECISION_MS`, 0 = never; persisted, exact resume restore, apply-once), ask_user parks, health-gate window accounting, `docs/timeouts.md` audit.
- [x] **Test CLI** — `27e9c2b`. `cli/kono.ts` + `cli/kono.ps1`: health/chat/providers/tools/traces/rag/test/bench, env-only secrets, stream rows in owner format.

Owner requests Dec 13–14, status:

- [x] Descriptive tool rows; resume hammering; full-height traces; admin password save; pause backfill for chat; parallelizable tools; try-all-providers; right-shape provider + arena order; provider stream rows; save&test 503; failing-message tests + fixes; test CLI; no easy timeouts — all landed above.
- [ ] **Error diagnostics** — IN FLIGHT (error-diagnostics packet): error/retry messages show the call (method/path/purpose/status/shape/latency/attempt/next); tools "unreadable response (HTTP 200)" second-time cache bug; tool errors show name + parameters + raw response/status; cache self-disable on cache errors + cache info + uncached fallthrough.

Ideas (owner: "add all this to the todo list", Dec 14 03:00 CST). Build order: replay -> invariants + self-improvement -> branching runs; semantic cache when bandwidth/latency bites.

Sensible tier:

- [ ] One call ledger for everything (tool/provider/cache/HTTP, one descriptor grammar, pastel-solidify, expandable params + raw response).
- [ ] Errors write their own regression tests (structured envelope -> seeded test stub; copy-diagnostics = file-as-test).
- [ ] Cache verifies, not just disables (shape-checksum on serve, quarantine poisoned entries, per-route health score).
- [ ] Resource governor (chat > interactive > background, enforced memory budget).
- [ ] Runs as durable server-side state machine; browser/CLI/phone as attachable views.
- [ ] Provider intel per task-class x shape, cost in score, Pareto frontier per lane.
- [ ] `kono doctor` CLI center + smoke suite in CI.

Real tier:

- [ ] **Deterministic replay** (build first): record nondeterministic inputs, byte-exact run replay in CLI.
- [ ] Live invariants enforced (try-all-providers, no bare errors, descriptors everywhere, park-don't-discard as runtime assertions + dashboard).
- [ ] KONO improves KONO (trace failing-message detection -> regression test -> sandbox fix -> suite -> parked patch for owner decision).
- [ ] Branching runs, best branch wins (strategy-level best-of-N, verifier pruning).
- [ ] Semantic cache (embed request, serve near-duplicates from RAG with provenance).
- [ ] Chaos shadow (injected 503/HTML-200/poisoned-cache/killed-stream against real code continuously).
- [ ] Attention-budget UI (decisions + anomalies + progress; ledger one tap deep).

Still open (carried, accurate as of this snapshot):

- [ ] **Live backfill completion + counts** — PAUSED at owner order; resume only on his word, then record per-collection counts. Chat source was scanned 2/100 when paused; dedupe + yield guard protect chat on resume.
- [ ] **Editor color visual confirmation** — BLOCKED-ON-USER (phone).
- [ ] **Android long-press check** — BLOCKED-ON-USER (phone).
- [ ] **Turso database-scoped token** — BLOCKED-ON-USER: mint database-scoped token, set in Render, revoke pasted org token.
- [ ] **Virtuoso build loop decision** — BLOCKED-ON-USER (Dec 7 prompt).
- [ ] **Suite under 60 s** — sharded runner landed (`0629642`) but wall time still ~124 s on the contended cell; CPU floor ~100 s.
- [ ] **Index freshness** — CODE_INDEX goes stale after source edits; regen in the same change or generate at check time. Orphan coarse shards from snapshot pushes cannot be deleted by push-files.
- [ ] **Host flapping + counters** — Render free-tier restarts/OOM and counter resets on restart still occur; health-gated resume + park-not-fail mitigate user impact, counters not yet persisted.
- [ ] **Pre-existing flakes** — 3 adjacent failures reproduce on clean main (2 backfill-hang timing, 1 tool_usage_admin disabled-enumeration); timing tests flake under contention.


## Exhaustive landing ledger — Dec 12, 2026 to Dec 14, 2026

Every commit on `origin/main` in the window, chronological, generated from
`git log` at this snapshot (63 commits; merges and "updating"
commits included so nothing is summarized away). Checked = on main.

- [x] 2026-12-11 22:14 `add62db` — Raise code-generation capacity: output budgets, rounds, host limits
- [x] 2026-12-11 22:20 `2960f85` — Intergalactic look: starfield, nebula, glass and glow layer
- [x] 2026-12-11 22:36 `db83e60` — Add RAG + embeddings HTTP API and dashboard panel
- [x] 2026-12-11 22:47 `b4f7206` — Real local neural embeddings: MiniLM ONNX installed at runtime
- [x] 2026-12-12 01:43 `9e13be6` — Fix 'stream exceeded overall deadline 120s': server-side auto-continue
- [x] 2026-12-12 02:16 `4d92d47` — Salvage gateway-cutoff partials, fix zero-signal RAG, expandable activity timeline
- [x] 2026-12-12 10:03 `16fa5a0` — Timeout+resume slice: remove 120s read-idle kill, shared 1800s wall budget, durable chat checkpoints, auto-resume, chunked turns
- [x] 2026-12-12 10:07 `ca76358` — Large-app capacity: 128 tool rounds, deeper RAG context, bigger plans
- [x] 2026-12-12 10:08 `3f700c8` — Merge timeout+resume slice with large-app capacity
- [x] 2026-12-12 10:43 `da480f5` — Integrate timeout+resume slice: fix Turso getMany, split checkpoint.ts
- [x] 2026-12-12 11:47 `4f8727c` — Tier 1: run reattach UX + neural workspace RAG with chunk cache
- [x] 2026-12-12 13:00 `1d4acc5` — Cleanup round 1: fix remaining pre-existing failures at root cause, delete stale root tests, split oversized test files; fix runs-list pagination + document GET /v1/chat/runs
- [x] 2026-12-12 13:01 `44923d2` — Cleanup round 1: delete stale root test main_test.ts (broken @std/assert import, run by nothing)
- [x] 2026-12-12 13:09 `6cf1195` — Cleanup round 1: delete broken duplicate root tests.ts
- [x] 2026-12-12 13:47 `f79a65b` — Unify-execution: one tool-execution pipeline (tool-plane/guard.ts), single deadline authority (engine/deadline.ts), single sampling policy (engine/sampling.ts); delete engine/dispatch/timeouts.ts
- [x] 2026-12-12 13:47 `3eeb531` — Unify-execution: delete engine/dispatch/timeouts.ts (superseded by engine/deadline.ts, the single deadline authority)
- [x] 2026-12-12 14:56 `e33084d` — Chat transcript timeline + grouped trace view: collapsed Thought/Ran-commands rows, per-call Used-Tool rows with COMMAND/STDOUT panels, file-edit diffs, live streaming, newest-first grouped traces with live tail; split oversized UI files to the 24 KB ceiling
- [x] 2026-12-12 15:17 `0b6b96d` — Fast-fail upstream: 30s silence budget + 105s no-usable-output hard bound via the single deadline authority (engine/deadline.ts), first-chunk HTML sniff, per-chunk poison check, tail abort to checkpoint+resume; Packet C ported off deleted timeouts.ts
- [x] 2026-12-12 15:18 `3778d69` — docs: Dec 12 status — slice, cleanup, unify, timeline, fast-fail landed; settings/tasks running; RAG queued; security held
- [x] 2026-12-12 23:33 `e3d28c7` — Chat UI + settings revamp: 16 multi-select task modes with server-side read-only enforcement, per-turn mode logging, acceptance checks, per-component mode customization; timeout settings clutter removed (server is the single deadline authority)
- [x] 2026-12-13 10:18 `ea766e1` — Chat Brutalist overlay: events scaled subordinate to prose, flat hard-border chat, mobile-first
- [x] 2026-12-13 10:22 `b5e32be` — Fix timeline icons rendering at the 300x150 default size
- [x] 2026-12-13 10:35 `332b31c` — Redesign the chat transcript: one work block per turn, no machine status
- [x] 2026-12-13 11:06 `5cec1ce` — Beautify the code editor: refined palettes, split types, flat Brutalist chrome
- [x] 2026-12-13 11:15 `1176d43` — Fix the composer notch overlap and make editor colors unconditional
- [x] 2026-12-13 11:28 `7737363` — RAG expansion: six collections, BM25 + MiniLM fused retrieval, admin backfill
- [x] 2026-12-13 15:30 `4decc2d` — fix(editor): line mirror stays transparent — gutter numbers colored via ::before
- [x] 2026-12-13 15:44 `a70ac47` — Integrate six packets: security boundaries, tool-usage port, chat visibility/control, tasks/questions UI, RAG backfill fix, editor context menu
- [x] 2026-12-13 16:04 `fb5aef9` — perf(tests): full suite 261s -> 93s, zero failures
- [x] 2026-12-13 16:29 `3deaad9` — finish: wait-for-human, backfill listing, admin fail-closed + instant disable, canonical tool-call parser, jsdom DOM tests, transcript fidelity (tool/params/duration/results/errors/thinking), docs
- [x] 2026-12-13 16:32 `d1c9b08` — checkin speed: scripted manifest+verify, sharded CODE_INDEX, incremental index, boot auto-resume for jobs, parallel tests, merge pre-flight
- [x] 2026-12-13 16:45 `0629642` — 60-second rule: sharded test runner (type-check tax removed), embedder boot prewarm, checkin payload budget warning
- [x] 2026-12-13 16:51 `882581e` — tools page: one page, search + All/Used/Unused/Off, tap-to-expand detail with stats/params/run/disable; cut dashboard/workbench/examples/schema-viewer chrome (-1976 lines); admin include_disabled listing
- [x] 2026-12-13 17:20 `27195b5` — todo finish: autofix/code_index/compiler test root-cause fixes, shared jsdom harness (35s->4s), 48KiB index shards (-85% push payload), list-disabled endpoint, question reattach UI, fast-fail follow-ups, TODO to reality
- [x] 2026-12-13 17:25 `9d5137d` — backfill stall fix: per-run/per-op timeouts with skip+record, heartbeat progress, embed batch 16 + write concurrency 8; one poison run can no longer freeze the job
- [x] 2026-12-13 17:26 `4611828` — bandwidth: gzip + ETag/304 + immutable version-stamped assets, lite health ping (20KB->177B), auth-scoped response cache with mutation busts; UI reload 1.53MB->~200B repeat
- [x] 2026-12-13 17:40 `ebaeaf0` — updating
- [x] 2026-12-13 17:41 `e927804` — chat stream: no silent death — terminal error frames everywhere, checkpoint+auto-resume on failure, failure card shows real error with Resume
- [x] 2026-12-13 17:57 `584d043` — ui: ultra lavish — jewel-box brutalism overlay (glass, gradient signature, motion), +4.8KB gzipped, zero assets
- [x] 2026-12-13 18:36 `b7716cd` — resume: bounded pre-stream KV steps, JSON errors always, turn options preserved across resume, client transient-retry with backoff, clear host-429 message
- [x] 2026-12-13 18:44 `6116d68` — resume: release dead claims on transient failure, client retries with backoff
- [x] 2026-12-13 18:53 `d080b2b` — backfill memory bound: heap guard (384MB ceiling, shrink/pause), ids-only paged dedupe, windowed flush, byte-capped embed batches; no more OOM restarts from backfill
- [x] 2026-12-13 19:08 `2fee706` — updating
- [x] 2026-12-13 19:14 `4cbab96` — baseline memory: embedder lazy by default (prewarm opt-in), idle unload + unload after backfill, response cache 8MB byte cap, memory_mb on health; idle RSS 369MB -> 115MB
- [x] 2026-12-13 19:39 `15f8504` — chat: never surface 429/503 — fail over across endpoints/models; per-round thinking/tools timeline; session-first ownership; Windows shard runner fix
- [x] 2026-12-13 19:44 `a05c78e` — Merge remote-tracking branch 'origin/main'
- [x] 2026-12-13 19:53 `42dbbbb` — backfill hang: hard timeouts+aborts on embed inference (session recreate), libSQL fetch, ingester flush abandon; 90s watchdog skip+record, independent heartbeat, 8MiB per-run cap, orphan-proof job index
- [x] 2026-12-13 20:04 `5985090` — tool-row descriptors: add 3 pending <title> with notes panel, fs_list (path) N folders M files, per-tool templates, op color-coding, descriptive fallback; computed at render so old transcripts improve
- [x] 2026-12-13 20:16 `e2ca018` — resume: never surface 429/502/503 to the client — internal lane failover + degraded 200
- [x] 2026-12-13 20:16 `40875f8` — Merge remote-tracking branch 'origin/main'
- [x] 2026-12-13 20:17 `efc8f0a` — rag-backfill: drop unused RagChunk import (merge follow-up); regenerate code index
- [x] 2026-12-13 20:34 `f5488f3` — resume resilience + trace view + admin password (integrated): health-gated backoff resume, park-not-fail, SIGTERM drain, idempotent resume; full-height traces with chat descriptors; real admin password save (bootstrap/change, scrypt KV), tools-tab disclosure
- [x] 2026-12-13 22:05 `16cfb9f` — backfill pause/cancel endpoints + boot sweep holds paused + chat-priority yield guard (backfill waits while chat active) + RAG panel job controls
- [x] 2026-12-13 22:12 `67aeb73` — parallel tool execution: parallelizable marking (39 read-only tools), segment scheduler with serial barriers, cap KONO_TOOL_PARALLEL_MAX, parallel xN timeline grouping, model batching guidance
- [x] 2026-12-14 00:15 `c2f8faf` — try ALL providers before any error: exhaustion engine, sweep waves over unattempted remainder, every failure class retryable-elsewhere, mid-stream checkpoint+continue, structured exhaustion error naming every provider tried
- [x] 2026-12-14 00:31 `e34ceb8` — provider intelligence: wrong_shape failover (HTML-200 never surfaces), dynamic per-tuple scoreboard ordering, arena.ai prior blend, hedged top-K first-correct-token race, tools-tab scoreboard
- [x] 2026-12-14 00:35 `abef2ce` — provider stream display: first8 ... latest24 relative_path+name:(total) rows per attempt, pastel solidify animation on changed values, winner/loser outcomes
- [x] 2026-12-14 00:49 `443b75f` — ui: ride out host cold starts — req() GET retry, idempotent password-save retry, chat send-loop fix
- [x] 2026-12-14 01:08 `e4c458a` — fix all failing messages: save&test health-gated retry + cause messages + save persists; arena indexed lookup 833ms->11ms; traces list 15.5MB->93KB; scoreboard write coalescing; failing-messages regression suite 10/10
- [x] 2026-12-14 02:40 `e2dd639` — remove all rate limiting: no bucket/free-tier in the /v1 gate; clients retry through host-edge 429s
- [x] 2026-12-14 02:45 `57ed929` — updating
- [x] 2026-12-14 02:49 `3d0c081` — timeouts park, never discard: patch decisions park indefinitely by default (persisted, exact resume restore, apply-once), ask_user parks, health-gate window accounting, docs/timeouts.md audit
- [x] 2026-12-14 02:55 `27e9c2b` — kono test CLI: health/chat/providers/tools/traces/rag/test/bench, PowerShell wrapper, env-only secrets, stream rows in user format

## Dec 13, 2026 — landings and in-flight work

Landed on main (newest last in the chain below; `fb5aef9` is the current head):

- [x] **Brutalist chat UI** — `ea766e1`. Professional Brutalist-minimalist chat: stark typography, hard borders, flat surfaces, monochrome base with color only for semantic state; events scaled subordinate to prose; mobile-first, high-DPI aware.
- [x] **Timeline icon fix** — `b5e32be`. Icons no longer render at the 300x150 default size.
- [x] **Transcript redesign** — `332b31c`. One work block per turn, named tools, no machine-status rows, seconds-only durations.
- [x] **Editor beautification** — `5cec1ce`. Refined palettes, split token types, flat Brutalist chrome; syntax highlighting is a view layer — edits save the same bytes.
- [x] **Composer/editor fixes** — `1176d43`. Composer notch overlap fixed; editor colors unconditional.
- [x] **RAG expansion** — `7737363`. Six collections (chat/tool/code/docs/trace/eval), namespace scope enforced at the RAG layer, BM25 + MiniLM fused by RRF with a relevance gate, fire-and-forget ingestion hooks, admin backfill endpoint. RAG + local MiniLM embeddings are keepers — harden and expand, never cut.
- [x] **Editor mirror fix** — `4decc2d`. The line-number mirror stays transparent; gutter numbers are colored via `::before`, so colored text no longer sticks while panning.
- [x] **Six-packet integration** — `a70ac47`. Security boundaries (forged tools sandboxed to scoped `api.kv` + SSRF-guarded `api.fetch`, scoped delegation via per-delegation HMAC tokens with no credential forwarding, real namespace isolation; residual: `this` in a forged body is the real globalThis — needs a VM), tool-usage port (server-side per-tool disable/enable admin routes `POST /v1/tools/:name/disable|enable`, `requireAdmin` / `x-admin-secret`), visibility/control (apply/reject for model-proposed patches, stalled/retrying/next-tier state, per-turn token/cost estimate, checkpoint diff, workspace replace-across-files with safe preview), tasks/questions UI, RAG backfill fix (bounded/paginated source reads), editor context menu.
- [x] **Test speed** — `fb5aef9`. Full suite 261s -> 93s, zero failures.

In flight in parallel packets (coordinator finalizes wording at integration):

- [x] **Wait-for-human question cards** — landed `3deaad9` (ask_user suspend/resume, tappable card, timeout, restart-safe). tappable answers that actually hold the agent loop (the shipped cards were read-only; no wait-for-human mechanism existed).
- [x] **Backfill listing batching** — landed `3deaad9` (100-row pages, progress during listing; live job resumed on new code). finish the at-scale source-read fix so the live backfill completes.
- [x] **Admin fail-closed + instant disable** — landed `3deaad9`. `requireAdmin` currently fails open when `ADMIN_SECRET` is unset; close it. Disable propagation is KV with a 30s TTL mirror today; make it instant. README fail-open descriptions corrected (fail-closed documented; admin-password + pause endpoints added Dec 14 docs refresh).
- [x] **Canonical tool-call parser** — landed `3deaad9` (tool-plane/call-parser.ts, five dialects). one parser for the five tool-call dialects.
- [x] **jsdom verification pass** — landed `3deaad9` (jsdom devDependency, DOM tests, six menu bugs fixed). settle the [ui] tests that only run with jsdom installed (see BUG below).

Remaining after those packets:

- [x] **Live backfill completion + counts** — superseded: job PAUSED at owner order Dec 13 22:13 CST (`16cfb9f`); see Dec 13 evening–Dec 14 section.
- [x] **Dashboard admin wiring** — server side done 2026-12-13: `GET /v1/tools/disabled` (admin) enumerates disabled tools; tools page rebuilt with Off filter + re-enable (`882581e`).
- [ ] **Editor color visual confirmation on device** — BLOCKED-ON-USER: open any file in the editor on your phone and confirm colors look right.
- [ ] **Android long-press check** — suppression shipped 2026-12-13 (jsdom-verified); BLOCKED-ON-USER: long-press in the editor on your phone, confirm no native selection handles fight the menu.
- [ ] **Dev-host `ADMIN_SECRET`** — BLOCKED-ON-USER: set ADMIN_SECRET in the dev instance env (fail-closed is live; no admin tier until set).
- [ ] **Turso database-scoped token** — BLOCKED-ON-USER: mint a database-scoped token in Turso, set it in Render, revoke the pasted org token.
- [ ] **Virtuoso build loop decision** — BLOCKED-ON-USER: build the Dec 7 ultra-quality prompt into KONO or not.

## Dec 12, 2026 — landings and in-flight work

Main moved six times on Dec 12 and Render auto-deploys main. Landings, all zero-diff verified against their branches:

- [x] **Timeout + resume slice** — on main @ `16fa5a0f`. One shared 1800s wall budget replaces per-mode deadlines; upstream stalls checkpoint and resume; per-turn output budget 8192 (explicit `max_tokens` never clamped); tool batches cap 32/round; runs API. Slice tests 83/0.
- [x] **Cleanup round 1** — on main @ `6cf1195c`. Fixed the 7 pre-existing test failures at root cause; split the two ~80 KB test files (`tool_plane_test.ts`, `tools_test.ts`); deleted stale root `main_test.ts` + duplicate `tests.ts`; fixed two failures from main's reattach commit (runs-list endpoint now paginates to exhaustion instead of one 500-row page — the shared Deno KV holds 1,297 run checkpoints — and GET /v1/chat/runs documented in openapi.json). Post-push full suite 611/9/8, all 9 traced to other causes (2 /tmp disk-full, 7 pre-existing [ui] that only run with jsdom installed).
- [x] **Unify-execution (top refactorings)** — on main @ `3eeb531c`. One tool-execution pipeline, one deadline authority (`engine/deadline.ts`, `engine/dispatch/timeouts.ts` deleted), one sampling policy. Full suite on the rebased branch 624/1/22 twice, the 1 failure each time a different load-sensitive timing test that passes in isolation and flakes identically on clean main.
- [x] **Chat transcript timeline + grouped trace view** — on main @ `e33084d5`. Alternating collapsed "Thought for N seconds" / "Ran commands N" rows with prose interleaved; expanded rows show "Used <Tool> ✓ <duration>" with COMMAND/STDOUT panels; file edits as red/green diffs with line numbers and collapsed hunks; live streaming (content shows as received, keyed in-place DOM updates); trace view grouped by conversation, newest first at each level, type + one-line descriptor per row. Full suite **697/0/24 — first zero-failure full suite.** Rebase fixed the branch's own 24 KB ceiling violation by splitting three UI files on section seams.
- [x] **Fast-fail upstream (the two-minute fix)** — on main @ `0b6b96dd`. Root cause: no post-commit deadline on the chat path — the timeout+resume slice removed the 120s read-idle kill and replaced it with a checkpoint that never aborts. Fix: 30s upstream silence budget, 105s no-usable-output hard bound, first-chunk HTML sniff, per-chunk poison check, tail abort → checkpoint + resume frames. Packet C ported from deleted `timeouts.ts` onto `engine/deadline.ts` (single deadline authority, no resurrection). Repro 8/8; full suite 734/9/8, the 9 name-identical to the clean-main baseline (jsdom-unmasked pre-existing [ui]/focus tests). The 120s kill itself is external (Render/gateway) and cannot be removed — the router now acts first.
- [x] **Chat UI + settings revamp** — landed on main @ `e3d28c7` (16 multi-select task modes, server single deadline authority, timeout clutter removed; per-component mode customization local-only at landing, since superseded by the Dec 13 Brutalist/transcript work above).
- [x] **Custom chat UI for tasks / questions / responses** — landed in the six-packet integration @ `a70ac47`; tappable wait-for-human answers are the Dec 13 follow-up above.
- [x] **RAG expansion (index everything)** — landed on main @ `7737363`; see Dec 13 above. Live-host backfill completion is still open (above).
- [x] **Security boundaries** — landed in the six-packet integration @ `a70ac47`; residual globalThis `this` in forged bodies still needs a VM.
- [x] **Tool-usage port** — landed in the six-packet integration @ `a70ac47` (`POST /v1/tools/:name/disable|enable`); instant propagation and dashboard wiring confirmation are open above.
- [ ] **Verify the live host serves the Dec 12–13 landings** (Render auto-deploys main; live backfill + counts are the concrete check, above). Main host flapping + counter persistence still open (see BUG below).
- [x] **Fast-fail follow-ups** — done on branch `todo-fastfail` (not yet pushed): F3 reasoning-mode silence budget defaults to 90s (`KONO_UPSTREAM_SILENCE_BUDGET_REASONING_MS`; explicit global env still wins); F4 `emptyCompletions` is consecutive (usable output/tool round resets); F6 second cutoff during a resume surfaces via `pendingResume` (only the leading resume frame is informational); F7 `checkpointNow` adapters propagate the save-failure reason; F8 dispatch exhaustion labels the real provider (`winnerProvider`); F10 streamed-but-unexecuted tool calls checkpoint as pending (re-decide, never re-execute); per-request `silenceBudgetMs` forwarded through `hedge.ts` per attempt signal into `openUpstream`.
- [x] **Timeline follow-ups** — .tcalls pending-only + unified collapsible classes 2026-12-13; full-result fetch-back remains under P1 tool/agent UX.
- [ ] **Still unbuilt**: one conversation store; live host hardening; (parallel operations landed `67aeb73` Dec 13) test-store isolation (shared default Deno KV accumulating 1,297 checkpoints — a real flake source). (Canonical tool-call parser, instant disable, admin fail-closed, jsdom pass, and the virtuoso-loop decision moved to Dec 13 in-flight/remaining above; test speed landed @ `fb5aef9`, though the two load-sensitive timing tests can still flake under contention.)
- [ ] **BUG** Main host flaps (health check timeouts, "server failure detected" alerts) and counters reset on restart. Make /health stable and persist counters.
- [x] **BUG** Two wall-clock-sensitive tests flake ~1 per contended full-suite run (`tests/upstream_timeout_test.ts:64`, `tests/workspace_autofix_server_test.ts:217`) — both pass in isolation and flake identically on clean main under load.
- [x] **BUG** 7 [ui] workspace tests — FIXED (todo-tests): harness fs_read mock predated the paged base64 protocol and jsdom crypto lacks subtle; mock now mirrors toolbox/files/read.ts with real contentId.
- [ ] **BUG** CODE_INDEX.md goes stale after any source edit until `deno task index` (freshness test is the drift signal; regen in the same change). Structural ask remains: generate at check time instead of committing a snapshot.
- [ ] **BUG** /tmp is a 512M tmpfs and fills during contended suite runs; durable_workflow tests then fail "database or disk is full".

## Specific endpoint/key preference — 2026-12-10

- [x] Add an admin-secret-gated, process-local, probe-before-admission list of exact endpoint/bearer-key/model triples; redact keys from responses and avoid browser persistence.
- [x] Add specific-first chat routing, fail-closed mode and explicit existing-system fallback after all preferred pairs fail pre-commit. Skip catalog discovery during strict specific chat setup; never fall back on caller cancellation or replay committed streams.
- [x] Add settings UI, host allowlist boundary, redirect refusal, optimistic revisions and bounded probe/attempt controls. See [specific-endpoints.md](specific-endpoints.md).
- [ ] Live-test/admit the user's Google Sheets entries and implement automatic authenticated Sheets synchronization. The sheet is accessible but non-tabular; live provider access and credential validity remain unverified. No untested credentials were admitted or committed.
- Verified: full suite **546 passed, 0 failed, 22 ignored**, Deno task check, browser JS syntax, index freshness and diff whitespace checks. Mocked tests do not prove live credentials work.

## Read-idle timeout visibility and recovery — 2026-12-10

- [x] Add server-sourced global/read-idle countdowns and byte counts to quiet SSE waits; monitor only outstanding network reads, not downstream pauses or router heartbeats.
- [x] Show approximate deadline warnings, stale/paused telemetry labels and a bounded phase timeline. Add server status interval and device warning/log/recovery preferences.
- [x] Add bounded text-only read-idle continuation, blocking any turn that requested/executed tools. Keep failed partials excluded from future model context; explain the existing timeout setting rather than masking silence.
- Remaining scope: per-attempt/tier and individual tool countdowns, buffered intermediate progress, preflight live telemetry, and real browser/provider outage verification. See [chat-deadline-visibility.md](chat-deadline-visibility.md).
- Verification: full suite 540 passed / 0 failed / 22 ignored; typecheck, architecture, generated-index freshness, JS syntax and diff checks pass. Targeted UI orchestration/dispatch/telemetry integration: 40/0. No live browser/provider outage verification.

## Modern editor + parallel refactor planning — 2026-12-10

- [x] Add Aurora, Tokyo, Graphite and Paper editor palettes with tested ≥4.5:1 token contrast; preserve saved schemes and custom colors. Re-measure gutters on editor-theme changes.
- [x] Add an explicit parallel-refactor plan preview with configurable 2/3 read-only review lanes, stale/dirty/busy/context guards, and single-coordinator implementation instructions. Reuse existing agent_team execution and draft staging; do not auto-send or claim a new transactional multi-writer engine.
- See [editor-modernization.md](editor-modernization.md) for workflow, limitations and verification. Full suite: 532 passed / 0 failed / 22 ignored; typecheck, architecture, index freshness, JS syntax and diff checks pass. No live browser/provider verification claimed.

## Reply-file 20-item audit — 2026-12-10

- [x] Complete the 20 bounded extraction/representation fixes listed in [reply-file-audit.md](reply-file-audit.md), using a shared pure helper object rather than duplicating fence/path rules.
- [x] Add the supplied nonempty package.json as an exact regression fixture across storage/read/harvest/highlighting paths. Correction: the earlier tiny-block diagnosis cannot explain this full JSON being reported as `{}`; the live symptom remains unproven.
- Verification: 529 passed / 0 failed / 22 ignored; full typecheck, architecture, generated index, JS syntax and diff checks pass. No unrelated backlog or live-provider verification claimed.

## File-update anchors and tiny reply files — 2026-12-10

- [x] Match literal update anchors across LF/CRLF/CR representations in both directions before whitespace/fuzzy recovery, preserving replacement trailing blank lines and refusing duplicate matches unless replace_all is explicit. Existing hash/syntax guards remain unchanged; genuinely stale or ambiguous anchors are not forced.
- [x] Stop dropping short reply code blocks such as `{}` and `[]` from workspace harvesting. Recognize an adjacent backticked filename label (including a line-count annotation) and retain safe relative paths rather than falling back to data.json.
- Verification: full suite 507 passed / 0 failed / 22 ignored; full typecheck, index freshness, architecture, harvest JS syntax and diff checks pass. No real browser/provider reproduction tested. Tiny-file fix covers reply harvesting; no general claim that all editor/rendering causes are reproduced.

## Timeout defaults and diff whitespace — 2026-12-10

- [x] Raise all 15,000 ms execution/request timeout defaults to 30,000 ms, including upstream read-idle, non-reasoning attempt ceilings, smart/code tier 1, tool execution and browser request deadlines. Update runtime/browser setting defaults and fallback call sites together; explicit overrides remain honored.
- [x] Preserve unrelated 15-second heartbeat intervals, cache ages, runner freshness, progress-warning thresholds and app_debug wait safety ceilings.
- [x] Fix extra visual blank lines in diff output by rendering newline-delimited highlighted spans inline rather than as blocks. Preserve genuine blank lines, escaped source and copyable patch text.
- Verification: full suite 504 passed / 0 failed / 22 ignored; full typecheck, generated-index freshness, JS timing-settings syntax and diff checks pass. No real browser/provider validation performed.

## Nested stringified edit arguments — 2026-12-10

- [x] Decode literal JSON string control characters (LF/CR/tab) in nested serialized containers without modifying code, quotes, or backslashes. Existing fenced/double-encoded container handling remains supported.
- [x] Reject malformed/truncated container-looking strings intact instead of splitting on source-code commas into bogus edit entries. Ambiguous quotes and truncated patches are not guessed or auto-completed; file anchor/syntax checks remain in force.
- Verification: nested container + tool regressions 35 passed / 0 failed. Final full suite: 502 passed / 0 failed / 22 ignored. Full typecheck, architecture checks, generated-index freshness and diff checks pass. No live provider/browser verification.

## Repeated file-read fix — 2026-12-10

- [x] Replace unbounded workspace line paging with validated byte ranges, content-hash checks, and shared in-flight reads. Preserve exact UTF-8/binary bytes and batch first pages.
- [x] Remember preview failures per file version/session/endpoint so polling cannot retry indefinitely; explicit preview rebuild clears failures.
- [x] Stop consecutive identical successful read-only agent rounds (default 3, configurable via `KONO_CHAT_REPEAT_READ_ROUNDS`) and request a tool-free final answer in both chat transports. Reads remain fresh and ordered, not replay-cached.
- Verification: targeted browser harness/agent/chat regressions pass (43 tests). Full typecheck, JS syntax checks, generated-index freshness and architecture checks pass. Latest full suite: 499 passed / 1 failed / 22 ignored; the failure was the time-sensitive existing autofix freshness test (reported stale at age 4s), which passes on isolated rerun (10/0). Index/chat rerun: 47/0. No live browser/provider reproduction or deployment verification performed.

## Done in this turn (implemented, needs verification)

- [x] **Stall investigation documented** with code-level causes and fix options (`docs/stall-investigation.md`).
- [x] **Diff/patch rendering for streamed information**: markdown diff/patch code blocks render live during streaming with green `+` / red `-` lines and a “Copy patch” action; tool-call file updates (`fs_patch`/`fs_write`/edit-style args) show a unified-diff preview; tool results that include `diff` render as patch blocks.
- [x] **AI feature settings added** in Settings → AI features: build verification gate (auto/always/off), gate rounds, local browser runner toggle, learning/feedback toggle, local RAG workspace context toggle, diff preview toggle, workspace auto-fix toggle, image defaults. Wired into request params / local behavior where applicable.
- [x] **Find / Find in files integrated**: one find surface with File/Workspace scope, regex/case/whole-word/exclude options, file filters, replace/replace-all in current file, workspace search results, and Ctrl+F / Ctrl+H entry points. “Find in files” toolkit action opens the unified surface.
- [x] **Local RAG retrieval added**: `workspace_rag_search` / `workspace_context_pack` tools index/search workspace source code + file structure + optional chat/tool context using local hash embeddings + BM25/RRF/MMR. Chat setup auto-injects bounded retrieved context when `kono_rag` is enabled.
- [x] **Build gate accepts `off/none/0`** (client can disable gate explicitly).


### Reliability batch — 2026-12-10

- Implemented bounded connect/validated-first-token and committed-delta reads with actual fetch aborts, shared by streaming and buffered consumers. Error-body timeout now cancels the owning reader rather than a locked body.
- Default first-token tier totals are now 40s fast / 45s smart/code / 90s reasoning (before optional retry); global dispatch/generation caps are 120s / 300s reasoning. All deadlines and attempt floor/ceiling are configurable; see README “Interactive chat deadlines”. Historical note: this was subsequently fixed by the request-lifetime batch below.
- Bench reset allows one bounded wait (default 1s, configurable up to 10s) instead of ten waits totaling minutes. Trace retry reason/wait events remain available. **Live SSE/UI reason display is not yet implemented**, so the combined retry/status item below remains open.
- Fixed the missing `runSpecialist` import discovered by full type-checking; schema and tool names unchanged.
- Remaining P0: explicit transport-level idle/cancel handling for uncooperative tools, end-to-end cancellation audit, live tier/attempt/failure/wait metadata and UI. Upstream deadlines now prevent keepalives from masking indefinitely hung provider reads, but are not a complete tool cancellation solution.
- Verification: full check passes; timeout regression tests pass. Final full suite: 443 passed, 5 failed, 22 ignored; all 6 focused timeout tests pass. Failures: setup size ceiling (baseline already 25,795 bytes), stale generated code index (2 tests), find exclusion assertion, missing `i-cpu` SVG symbol. No JS modified or browser/provider integration tested.

## P0 — Reliability / “stalls for a minute sometimes”

- [x] **Tier budgets stack to ~105s worst case** (`routes/chat/setup.ts`): tier 1 = 30s (smart/code) + tier 2 = 25s + tier 3 = 25s + tier 4 = 25s. Add a total request deadline / tighter defaults / per-mode config.
- [x] **Per-attempt kill floors are too high for interactive chat** (`routes/dispatch/hedge.ts`): smart/code/reasoning `killFloorMs` 25s/25s/90s, `killCeilMs` 300s. Tune by mode; make configurable.
- [x] **No per-upstream body/read idle timeout** (`engine/dispatch/upstream.ts`): after headers/first token, `collectUpstream()` and the streaming tail can hang indefinitely on a stalled upstream. Add a read-idle timeout / total drain timeout.
- [x] **Streaming path has keepalives but no upstream abort on stall** (`routes/chat/stream.ts` + `idle.ts`): keepalive preserves the client connection but does not stop a hung upstream read.
- [x] **Buffered path keeps the connection alive but can still wait for a hung generation** (`routes/chat/idle.ts` `idleBuffered` sends spaces, no abort).
- [x] **Global timeout is extremely high** (`setup.ts`): 20 min smart/code, 30 min reasoning, 7.5 min fast. Expose as config and default to a safer interactive value.
- [x] **openUpstreamAdaptive has no per-rung connect/header timeout** beyond the dispatch kill timer; a slow TLS/connect can consume most of the tier budget.
- [ ] **Retry-after bench reset can sleep up to 60s repeatedly** (`BENCH_RESET_WAITS_MS` goes to 60s) — good for rate-limit recovery, bad for perceived stalls; needs user-visible status and cap.
- [x] **UI-level “why is it slow?” breakdown**: SSE deadline frames now carry a server `routing` snapshot (phase/mode, tier 1–4 + label, tier budget/elapsed/remaining, candidates, last failure kind + sanitized message, bench-reset retry attempt/lifted/wait). Dashboard shows it in the deadline line and records tier-exhaustion/bench-retry labels in the communication timeline. Buffered JSON still has no intermediate frames.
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

- [x] **Workspace replace across files** (safe preview + apply) — DONE, on main @ `a70ac47` (visibility-and-control packet): `ws_replace` tool (`toolbox/files/replace.ts`) — dry_run previews every match with before/after lines, apply needs explicit `match_ids` or `apply_all:true` plus the preview's `expect_sig` (refused on workspace change; per-file SHA re-checked), literal by default, `regex:true` expands `$1`. 5 tests in `tests/workspace_replace_test.ts`. Runnable from the tools workbench (form built from its schema) and by the agent in chat. Find-panel "replace in results" review UI still pending (see next line).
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
- [x] **No “apply/reject” UI for model-proposed patches** (agent executes directly) — DONE, on main @ `a70ac47` (visibility-and-control packet): real hold gate in `routes/chat/patch-gate.ts` — streaming chat previews `fs_patch`/`fs_write` calls with `dry_run`, shows the diff with Apply/Reject in the transcript (`ui/chat-patch-gate.js`, reusing the timeline diff rendering), executes only on Apply, never on Reject, decision logged visibly. Opt-in only (`kono_patch_approval: true`, sent when dashboard tools:auto is on); decision endpoint `POST /v1/chat/runs/:id/patch-decision` (owner-checked); decision wait originally 120 s timeout = reject; superseded Dec 14 `3d0c081`: parks indefinitely by default (`KONO_PATCH_DECISION_MS`, 0 = never). 14 tests (`tests/chat_patch_gate_test.ts`, `tests/chat_patch_decision_endpoint_test.ts`). Honest gaps: buffered (non-streaming) path never gates; `fs_patch_symbol` has no dry_run preview so it is out of the gate.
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

- [x] **No explicit “stalled / retrying / next tier” state machine in UI**; users see elapsed time but not cause — DONE, on main @ `a70ac47` (visibility-and-control packet): server derives `run_state` (`routes/chat/state.ts:deriveRunState` — routing / waiting_upstream / streaming / running_tools / verifying / awaiting_patch / stalled / retrying / done) from the real routing snapshot, deadline frames and silence budget, emitted on every status + keepalive frame; the live status header shows the state with its cause (`ui/chat-deadlines.js`). 10 tests in `tests/chat_run_state_test.ts`.
- [ ] **Streaming rendering re-renders whole message HTML on each frame** (`paint()` via `innerHTML`) — can jank on large messages.
- [ ] **Diff blocks are re-highlighted during stream** (good) but no incremental line append.
- [ ] **No copy-as-patch for whole assistant message** (only code blocks / tool diffs).
- [ ] **No “show raw SSE / debug stream” toggle**.
- [ ] **Reasoning/tool activity and answer can be hard to distinguish on long runs**.
- [ ] **No persistent cancel confirmation / partial-result marker** beyond “stopped”.
- [x] **No token/cost estimate** — DONE, on main @ `a70ac47` (visibility-and-control packet): per-turn usage in `routes/chat/usage.ts` — upstream `usage` frames are now captured (`engine/dispatch/sse.ts`, `upstream.ts`) and replace the 4-chars-per-token estimate where the provider reports it; otherwise the footer shows `~N tokens (est.)`. Cost is honestly `unknown` — no provider price table exists anywhere in the repo, so no price is invented. 5 tests in `tests/chat_turn_usage_test.ts`.

## P2 — Workspace / builder

- [ ] **Auto-fix has chain caps but limited explainability** (why it fired / why it stopped).
- [x] **No diff view between workspace checkpoints** in UI — DONE (server tool), on main @ `a70ac47` (visibility-and-control packet): `ws_checkpoint_diff` tool (`toolbox/files/checkpoint.ts:diffSnapshots`) — added/removed/modified files with unified diffs for modified text files, read-only. 3 tests in `tests/workspace_checkpoint_diff_test.ts`. Runnable from the tools workbench and by the agent in chat; no dedicated checkpoint-picker panel was built (none existed to extend).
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
- [x] **`docs/work-in-progress.md` refreshed** Dec 14 docs refresh (snapshot section added; Dec 8 body kept as history).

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

- [x] Fix AI code editor displayed over Tools → Forge/Evolution while closed:
  remove unconditional inline flex; only open dialogs use flex layout.
- [x] Keep Tools section tabs visible while page content scrolls; support
  horizontal tab overflow and dynamic viewport resizing. Open editor keeps
  Close outside its scrollable body. Browser verification still required.
- [x] Record the currently known bugs and test failures in `docs/known-bugs.md`.
- [x] Write `docs/next-arena-prompt.md` for the next active-branch session.
- [ ] Review every setting for relevance, default, scope, format, range,
  dependencies and help text; consolidate ownership and add shared validation.
- [ ] Redesign every screen in staged, verified slices; consolidate CSS and
  components, preserve navigation during scrolling, test keyboard/mobile/zoom.
- Verification after layout changes: check passes; 8 focused tests pass;
  full suite **445 passed, 5 failed, 22 ignored** (same five failure categories
  listed in known-bugs.md). `node --check` passes on adjacent Tools scripts;
  no JS runtime code changed. Real browser/provider checks remain outstanding.

## Known-regression / admin environment batch — 2026-12-10

- [x] Fix all five previously documented failing checks: cohesive setup
  extraction, generated index freshness, stale structured-match test, missing
  `i-cpu` icon. Architecture check also required cohesive splits of oversized
  chat rendering-settings and editor-find code; behavior/functions preserved.
- [x] Add explicit-admin-only, allowlisted live environment API and Settings
  editor with help, formats/ranges/units/defaults/sources, review confirmation,
  startup restore, revision conflicts and atomic floor/ceiling validation.
- [x] Document that edits affect only this process until restart, not deployment
  or replicas; exclude credentials, arbitrary env names and startup settings.
- [ ] Persist/replicate approved settings through a durable configuration layer
  if required; this editor intentionally does not mutate hosting configuration.
- [ ] Broader known reliability, settings inventory and browser/UI work remains
  as detailed in known-bugs.md; these are not all resolved by fixing regressions.


## Request-lifetime reliability batch — 2026-12-10

- [x] Start a shared deadline at chat handler entry, covering JSON parsing,
  hydration, context/ranking, dispatch, retries and tool/gate waits. Charge
  elapsed setup time when mode resolves; preserve all 33 admin settings/guards.
- [x] Bound idle SSE/buffered waiting on abort; cancel SSE immediately even
  during a pending generator read; clean timers/listeners/late rejections.
- [x] Prevent cancelled asynchronous work from resuming routing/tool rounds;
  abort RAG optional preflight and guard tool execution microtask scheduling.
- [x] Label failed/stopped output as partial and exclude it and related tool
  replies from outgoing model history; preserve visible/stored text and avoid
  final builder harvesting of partial output.
- [x] Live tier/attempt/failure/retry/wait/remaining-time SSE metadata and compact
  UI status: implemented via the `routing` snapshot in deadline frames (see P0 above).
- [ ] Audit every adapter's ability to stop side effects, ingress middleware
  limits and CPU-bound work; request cancellation is not transactional rollback.
- Tests and final verification counts are recorded in work-in-progress.md.

## Read-idle false-positive regression — 2026-12-10

- [x] Move the committed-body idle watchdog from parsed deltas to outstanding
  raw-byte reads; do not time parser buffering or downstream backpressure.
- [x] Recognize SSE [DONE]/finish_reason as completion without requiring HTTP
  EOF, and cancel the unused relay body.
- [x] Preserve genuine silent-read aborts and independent first-token/global
  deadlines; keep the env name/default/range stable and update admin help.
- [x] Add regressions for terminal-without-EOF, buffered tool text, heartbeat
  byte activity followed by true silence, and slow downstream consumption.
- [ ] Verify against the user's actual provider/trace; the pasted transcript
  does not establish which of the two reproduced paths caused that request.

## Main chat tool-response visibility — 2026-12-10

- [x] Include bounded actual tool responses in server-owned tool-round metadata
  for streaming and buffered chat; join by call ID, preserve errors and arguments.
- [x] Show response sections and intermediate quiet assistant messages directly
  in the main transcript, before the final answer. Display unavailable/pending
  states honestly for old/running cards; clearly label truncation.
- [x] Keep display copies out of outgoing model messages, preserve full server
  results, and escape untrusted tool/assistant display text.
- [ ] Real browser/mobile verification and per-call live completion events within
  parallel batches remain follow-ups (current updates are round-level).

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

## Fifteen-minute chat deadline — 2026-12-10

- [x] Set all chat mode global generation defaults and admin setting metadata to 900000ms (15 minutes), preserving explicit deployment/live overrides.
- [x] Document the existing Server environment → mode → Global generation deadline control and persistent environment configuration in README.
- [x] Add regression coverage for every mode default, explicit 120000ms overrides and invalid-value fallback. First-token/read-idle limits are unchanged.
- [x] Stop a stale short chat deadline from aborting a stream early: mode deadlines are raised to a five-minute floor (`KONO_CHAT_DEADLINE_FLOOR_MS`, default 300000, adjustable to 30 minutes), and the admin control's minimum is 300000 ms.
- [x] Reported `stream exceeded overall deadline 120s`: the exact string is not emitted by this checkout, but the router now exposes one master knob — `KONO_CHAT_OVERALL_DEADLINE_MS` (Settings → Server environment → Upstream → Overall stream deadline; explicit values bypass the floor, capped at 30 min) — and the dashboard recognizes overall-deadline phrasing from any layer and auto-continues text-only up to the **Deadline auto-continuations** preference (including retries when no text had arrived). If the message still persists, the limit sits in the client/proxy/provider in front of this router and cannot be changed here.

## Specific endpoint URL presets — 2026-12-10

- [x] Add provider/region URL dropdown to Specific endpoints, with editable exact URLs, no embedded credentials/models and no automatic admission or allowlist changes.
- [x] Clear model/key on provider selection to avoid carrying credentials across providers; document custom account URLs and probe requirements.
- [x] Load model ids from the endpoint through the router (`POST /v1/admin/specific-endpoints/models`, `GET <base>/models`, bounded to 256 KiB / 500 ids / `KONO_SPECIFIC_MODELS_MS`) so the key stays server-side; the picker fills the still-editable model field and admits nothing.
- [ ] Live-verify provider presets with the user's account/model/key combinations; URL suggestions are not validated preferred entries.

## Live verification harness — 2026-12-10

- [x] Add opt-in `scripts/live-verify.ts` (`deno task live:verify`): read-only
  probes by default (health/models/storage/dashboard/OpenAPI); chat, stream,
  images, MCP calls, A2A tasks and the admin specific-endpoints view each
  behind an explicit `KONO_LIVE_*=1` flag. Degraded completions and
  `still_processing` images are never counted as pass; skipped probes report
  `skip`. Secrets/credential URLs are redacted from output. Offline coverage
  in `tests/live_verify_test.ts` (7 tests). See [live-verification.md](live-verification.md).
- [x] Recorded local run passes all 14 probes across flag-gated runs against
  a locally started server with keyless upstreams (see runbook). A2A probe
  uses `message/send` (not `tasks/send`) per `routes/protocols/a2a.ts:270`.
- [ ] Still open (needs owner's deployment/accounts/devices, see runbook
  manual checklist): deployed-instance run, your provider keys/presets,
  Google Sheets live sync, the reported live `120s` deadline, Turso
  restart-durability, Safari/Firefox/real-phone/assistive-tech checks.
