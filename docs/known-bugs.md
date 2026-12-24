# Known bugs and verification gaps

Snapshot: 2026-12-14 (Dec 10 body below kept as history; reconciliation section first). This is the known set from the current investigation and
suite, not a claim that every defect has been found. The complete unfinished
feature/quality backlog remains in [TODO.md](TODO.md).


## Reconciliation — Dec 13 evening to Dec 14, 2026 (main @ `27e9c2b`)

Fixed since the Dec 10 snapshot (commit in parentheses):

- Backfill freeze at listed:100/scanned:1 — unbounded embed/KV/flush awaits + orphan job (`42dbbbb`, `9d5137d`); memory-bound (`d080b2b`), baseline lazy embedder idle 369 MB -> 115 MB (`4cbab96`).
- Resume 502/503/429 hammering — health-gated backoff, park-not-fail, SIGTERM drain (`f5488f3`, `b7716cd`, `15f8504`, `e2ca018`).
- Stream silent death — terminal error frames + checkpoint/resume (`e927804`).
- Generic tool labels ("task", "used fs_list") — per-tool descriptors (`5985090`); trace short screen/bare type names (`f5488f3`).
- Admin password save bare "error" — real `POST /v1/admin/password`, named errors (`f5488f3`); fail-closed guard (`3deaad9`).
- Disabled tools vanishing — `?include_disabled=1`, `GET /v1/tools/disabled` (`882581e`, `27195b5`).
- HTML-200 surfaced as content — `wrong_shape` failover (`e34ceb8`).
- Provider error before all tried — exhaustion engine (`c2f8faf`).
- Save&test "Non-JSON response (HTTP 503)" — health-gated retry, cause messages (`e4c458a`); arena lookup 833 ms -> 11 ms; traces list 15.5 MB -> 93 KB (same commit).
- Patch decision auto-reject on timeout — parks indefinitely by default (`3d0c081`).
- Rate limiting in `/v1` gate removed (`e2dd639`); cold-start ride-out (`443b75f`).

New residuals / known limitations:

- Scoreboard write coalescing: 250 ms flush window (`e4c458a`) — process death inside it loses last observations (telemetry only).
- Exhaustion tries up to 3 models/provider by default (`c2f8faf`, `MESH_SWEEP_MODELS_PER_ENDPOINT`); every provider attempted, not every catalog model.
- Hedge top-K=3 triples initial fan-out (`e34ceb8`, `KONO_HEDGE_TOP_K` env-tunable to 1).
- Abandoned WASM inference may burn CPU until it settles (`42dbbbb`); await freed, computation not killable.
- Resume lock is per-instance (`f5488f3`); cross-instance duplicates meet the 60 s claim fence.
- Buffered (non-streaming) path never patch-gates (`3d0c081` residual, unchanged).
- Host flapping/counter resets on Render free tier persist; mitigated, not eliminated.
- Pre-existing flakes: 2 backfill-hang timing + 1 tool_usage_admin disabled-enumeration reproduce on clean main; wall-clock tests flake under contention.
- In flight: error diagnostics + tools unreadable-200 second-time cache bug + cache self-disable (packet running Dec 14).
- Live backfill PAUSED at owner order (`16cfb9f`); completion counts outstanding.

## Fixed in the reliability / Tools layout PR

- **Upstream stalls:** header/first-token and committed-body waits could hang;
  fetch-aborting deadlines now bound both. Tier/attempt/global budgets are
  configurable with interactive defaults; bench recovery permits one capped wait.
- **Error-body cancellation:** cancelling a locked response body did not cancel
  its reader; the timeout now cancels the owning reader.
- **Already-aborted tier signals:** signal composition could miss an abort that
  occurred before listener registration. Composition now uses `AbortSignal.any`.
- **Specialist runtime/type error:** `toolCaps` referenced `runSpecialist` without
  importing it. Import restored without changing the public tool schema.
- **Tools → Forge / Evolution editor overlap (user-reported):** the AI code
  editor appeared over page controls even when it had not been opened. Its inline
  `display:flex` overrode the browser's closed-dialog display rule. Removed the
  unconditional display; explicit closed/open rules now hide it until opened.
  The open dialog has a named title, a non-scrolling Close header, a shrinkable
  scrolling body and wrapping action rows.
- **Tools navigation during long-page scrolling:** section tabs now stick inside
  the page scroller and overflow horizontally on narrow screens. The global
  navigation remains outside page scrollers. The shell follows the dynamic
  viewport height (with a `vh` fallback). Source-contract tests cover these
  invariants, but real desktop/mobile browser validation is still required.

## Open reliability defects / limitations

1. Fixed in the request-lifetime batch: global timing now begins at chat handler
   entry, before setup/preflight. Until mode inference it uses the largest
   configured mode cap; selecting a mode charges all elapsed time. Existing
   auth/rate/body-limit middleware runs before this boundary and still needs
   an ingress-limit audit; synchronous CPU-bound work cannot be preempted.
2. Fixed transport waiting: keepalive/whitespace responses now terminate on
   deadline/disconnect; cancelled setup/tool/gate waits cannot resume routing.
   Tool microtask scheduling checks cancellation before side effects. Signals
   propagate through existing tools/runners/gates and RAG preflight. **Not a
   rollback guarantee:** uncooperative operations may finish already-started
   side effects. Comprehensive per-adapter cancellation remains an audit item.
3. UI lacks live phase/attempt/failure class, retry/wait reason and
   remaining-time metadata. Trace events are not a substitute for user-visible
   progress. Do not display keepalive traffic as model progress. (The tier
   ladder was removed; the deadlines chip now carries phase, SLO countdown,
   last failure and bench-retry state.)
4. Partial replies are now labelled by the dashboard and excluded from future
   model context (including their related tool messages), while their stored
   text remains visible. No transparent restart or final builder harvest occurs
   for a partial turn. Real browser/provider validation and richer explicit
   continuation UX remain outstanding.
5. New defaults need controlled slow-provider and real-provider evaluation,
   particularly for long reasoning/build sessions; configure rather than
   silently weakening interactive deadlines.

## Regression failures resolved — 2026-12-10

The five failures from the previous PR are fixed:

- Extracted first-token escalation/bench recovery into `routes/chat/dispatch.ts`,
  bringing setup below the 24 KB cohesive-file ceiling. The architecture check
  then exposed two more oversized baseline JS files; extracted generation
  validation into `ui/chat-render-settings.js` and unified find into
  `ui/workspace-kit-editor-find.js`, preserving classic-script load order and
  function names. No size ceilings were raised.
- Regenerated `CODE_INDEX.md` using the task; both freshness tests pass.
- Corrected the stale find test to inspect positions from structured match
  records. Production behavior was correct; added explicit offsets/length/text
  coverage so replacement/rendering metadata cannot regress unnoticed.
- Added the missing `i-cpu` SVG symbol; studio DOM integrity now passes.

Targeted architecture/index, find, studio, admin route/validation and page/API
contract tests pass. Full-suite results for this batch are recorded in
work-in-progress.md. Browser/provider integration remains unverified.

## Open settings and interface quality issues

- A comprehensive setting inventory and relevance review has not been done.
  Settings → Server environment now edits an explicit allowlist of live-read
  timeout/budget/heartbeat/retry/strict-error variables, with formats, ranges,
  defaults, sources, scope and floor/ceiling validation. A configured admin
  secret and matching header are mandatory. Changes are process-local, not
  persisted to deployment env or replicated. Credentials, URLs and startup-only
  variables are intentionally excluded. Other UI settings still need shared
  cross-field validation and the broader diagnostics/relevance review.
- Generation/media defaults and legacy/local state have overlapping ownership;
  audit and migrate stored values deliberately. Never expose provider/admin
  secrets in diagnostics, examples, screenshots or browser bundles.
- Screen hierarchy, responsive layout and CSS ownership need a staged redesign
  across Chat, workspace/editor, Media, Tools (all tabs), Traces, Settings and
  dialogs. Existing styles cascade through multiple layers; do not add another
  universal override layer as a substitute for consolidation.
- Keyboard/focus management, 200% zoom, mobile landscape, virtual keyboard,
  long-content scrolling and dialog open/close behavior need browser coverage.
  Settings and navigation must remain reachable without covering content.

## Other tracked incomplete behavior

See TODO.md for granular items: per-query workspace RAG rebuilding, missing
persistent bounded chat/tool summaries and incremental hash invalidation,
shallow query composition and injection diagnostics/settings; missing safe
workspace replace preview/selective apply and grouped/history search; limited
multi-file/partial tool diff rendering; dense mobile tool cards; specialist
empty/degraded/timeout test coverage. Review-only feature-cut candidates must
not be removed without explicit approval.

## Verification timing risk observed in request-lifetime batch

One intervening full-suite run reported a stale runtime report in
`workspace_autofix_server_test.ts`'s pre-call/same-signature freshness test.
Its isolated suite passed 10/10 and the final complete rerun passed 466/466
(22 ignored), without changing that test. The bounded wall-clock browser-probe
fixture remains a possible flake; a deterministic clock/handshake investigation
is preferable to simply increasing its timeout. No live browser was used.

## Read-idle regression fix — 2026-12-10

A reported tool-loop failure ended with `TIMEOUT_UPSTREAM_READ_IDLE: 15000ms`.
Two reproducible false-timeout paths were identified in code (the exact remote
trace/provider was not available): the watchdog timed parsed deltas, including
parser buffering, and SSE `[DONE]` did not terminate an HTTP body left open by
a relay. Now the idle watchdog measures pending raw-byte reads after commit;
active heartbeat/tool-wrapper bytes reset idle, and `[DONE]`/finish_reason ends
parsing and cancels the unused body. Pull-driven decoding avoids watchdogs
during downstream pauses. Genuine silent reads and first-token/global caps
remain bounded. Regression tests cover both terminal markers, held tool-call
text, heartbeat activity followed by real silence, and downstream pauses.
No real provider/browser reproduction has been performed.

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

## Tool/file and configuration notes — 2026-12-10

- Fixed append_file resolving to overwrite mode; repaired/camel-case alias calls
  now append as well. Fixed alias-only schema selections and duplicate requests
  by canonicalizing projections. fs_patch now refuses ambiguous edits+patch input.
- Exact byte pages expose continuation offsets and hash checks, use base64 rather
  than corrupt split UTF-8, and bound storage reads. fs_write supports no-op and
  dry-run operations with optional syntax refusal. Preconditions are not a
  cross-process distributed file transaction; existing storage limits remain.
- Added output visibility/capture budgets and grouped timing controls. Hidden
  output is not erased/redacted from saved/exported chats. Browser/server scopes
  and existing interval/TTL behavior are documented. Platform cron and remaining
  policy exceptions are listed in tool-settings-audit.md; live browser/provider
  verification remains outstanding.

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
