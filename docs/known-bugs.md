# Known bugs and verification gaps

Snapshot: 2026-12-10. This is the known set from the current investigation and
suite, not a claim that every defect has been found. The complete unfinished
feature/quality backlog remains in [TODO.md](TODO.md).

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

1. Global request deadline starts after setup/preflight rather than at HTTP
   acceptance. Some preflight work is individually bounded, not the entire setup.
2. Keepalive/whitespace transport helpers do not independently abort arbitrary
   uncooperative tools. Upstream reads are bounded, but full request cancellation,
   client disconnect and tool/runner cancellation need an end-to-end audit.
3. UI lacks live tier/attempt/failure class, retry/wait reason, next-tier and
   remaining-time metadata. Trace events are not a substitute for user-visible
   progress. Do not display keepalive traffic as model progress.
4. Once assistant text is streamed, a failed tail cannot be transparently retried
   without partial-result/continuation semantics. Validate the user-visible error.
5. New defaults need controlled slow-provider and real-provider evaluation,
   particularly for long reasoning/build sessions; configure rather than
   silently weakening interactive deadlines.

## Known failing regression checks

Most recent full suite after the Tools layout fix: **445 passed, 5 failed,
22 ignored**. The five failures are:

- `tests/code_index_test.ts`: architecture size contract; `routes/chat/setup.ts`
  exceeds its 24 KB cohesive-file ceiling (baseline was already 25,795 bytes).
  Extract a cohesive module rather than raising the ceiling.
- `tests/code_index_test.ts`: CLI freshness assertion and committed generated
  `CODE_INDEX.md` freshness assertion (two failures). Regenerate with
  `deno task index` after source edits; do not hand-edit the artifact.
- `tests/workspace_find_test.mjs`: literal/case/whole-word/per-line exclusions
  assertion. Determine whether the implementation or expectation is wrong;
  preserve regex/literal/case/whole-word/file filtering contracts.
- `tests/workspace_studio_test.ts`: `index.html` uses missing SVG symbol `i-cpu`.
  Add a suitable symbol or replace the reference with an existing appropriate one.

The Tools source-contract tests and timeout tests pass (8 total).
Ignored tests, browser behavior and external provider integration are not
verified by those tests. Follow-up full-suite results belong in the PR and
work-in-progress log.

## Open settings and interface quality issues

- A comprehensive setting inventory and relevance review has not been done.
  Several env-only AI settings lack safe effective-config diagnostics; UI
  settings lack cross-field constraints and consistent descriptions of scope,
  persistence, default, accepted format, units and valid range.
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
