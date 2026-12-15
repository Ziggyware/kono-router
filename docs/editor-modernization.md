# Modern editor palettes and parallel refactor planning

## Appearance

Settings → Editor → Editor color scheme now offers Aurora (midnight teal), Tokyo
(violet night), Graphite (neutral dark), and Paper (warm light). Existing Visual
Studio, follow-app, classic and custom schemes remain available; the default and
saved choices are unchanged. These palettes apply only to the editor, not the
app preview. Each supplied foreground/token color has a tested contrast ratio
of at least 4.5:1 against its background. Token styling does not change font,
line-height, or padding, keeping the textarea/highlight overlay aligned. Editor
theme changes now trigger the existing gutter measurement observer.

## Parallel refactor review

Open a saved file → Toolkit → Editor & refactor → Parallel refactor review.
Choose two or three reviewers in Settings → Editor. The preview describes the
correctness, structure and optional test-strategy lanes. **Stage review plan**
puts an inspectable agent_team brief in the composer. Sending remains a separate
user action; opening or staging a plan does not execute tools or consume models.
Existing draft-preservation behavior is reused.

The brief asks the existing chat tool plane to run read-only reviewers in
parallel, reconcile partial failures/conflicts, then use one coordinator for
writes. It requests current hashes, a checkpoint, conditional patches and tests.
This is an orchestration prompt, not a new transactional refactor engine: actual
execution depends on model compliance, available tools and permissions. Existing
agent_team role scoping supplies read-only review capabilities. Failure or lack
of agent_team must be disclosed, not presented as successful parallel work.
Unsaved/stale buffers and busy chat are blocked when opening/staging the plan;
workspace/session/endpoint/file changes invalidate the preview before staging.
No guarantee is made about user changes after sending; existing hash guards
remain essential. Reports and file contents are explicitly untrusted data.

## Verification

Full suite: 532 passed / 0 failed / 22 ignored. Full typecheck, architecture,
generated-index freshness, changed JS syntax and diff checks pass. Real browser
theme rendering and live-provider parallel execution have not been verified.

## IDE layer 2 + codegen repair + complex-app scaffolds (2026-12-15)

Editor actions menu (now filterable, scrollable) gained three command
families, all pure-core backed and unit-tested
(`tests/editor_ide2_test.ts`):

- `IDE:` outline, breadcrumbs, TODO markers, hotspots, duplicate
  blocks, unused imports/locals, magic numbers, complexity,
  identifier/string censuses, secret scan, JSON pretty/minify/sort,
  CSV<->JSON, HTML entities, Pascal/CONSTANT/slug case, align
  assignments, renumber, color/epoch convert, Emmet expand, JSDoc
  and test-stub generation, sort object keys.
- `Fix generated:` a safe repair pipeline plus per-defect fixes for
  model-written code: fences, prose, smart quotes, invisible chars,
  line endings, JSON repair, Python literals, console/debugger,
  var->const/let, strict equality, require/exports to ESM, closing
  brackets/HTML, entities, literal newlines, duplicate/unused
  imports, template concat, duplicate functions, any->unknown,
  TODO stubs.
- `Complex app:` blueprint, CRUD, routes, state machine, event bus,
  repository, service, errors, config schema, test matrix, bundle
  dependency/cycle/manifest/validation, API contract check, SQL and
  JSON to types/validator, routes to client, form generator, retry,
  pagination, TTL cache, job queue, health endpoint, permissions.
  Spec is the selection; output inserts at the caret.

UI fixes in the same packet: actions menu max-height/scroll/filter/
Home-End/focus, popup and sticky viewport clamping, inlay contrast,
square bookmarks, blinking extra carets (reduced-motion safe),
selection legibility, stats truncation, forced-colors support,
hover suppression while selecting, cached char width and word count.

## IDE layer 3 + caret alignment (2026-12-15)

`ui/editor-ide3-core.js` (pure, `tests/editor_ide3_test.ts`) adds, via the
editor actions menu: 11 IDE commands (wrap/unwrap, import grouping, CSS
property sort, link/email extract, buffer stats+checksum, regex test, ROT13,
reverse lines, pipe-table align, mutable-CONSTANT audit), 12 generated-code
fixes (JSON trailing commas/single quotes/unquoted keys/NaN-Infinity,
parseInt radix, optional chaining, nullish default, import `.js` extension,
await-fetch-json guard, arrow parens, template-single-var, empty-catch log),
and 12 complex-app generators (WebSocket client with backoff, rate limiter,
circuit breaker, feature flags, store, structured logger, SQL migration,
seed data, metrics, DI container, cron scheduler, i18n). UI: popup/report
scrollbar gutter + thin scrollbars, sticky shadow, tabular stats numerals,
coarse-pointer touch targets; editor.css comments stripped to stay under the
24 KB ceiling (25,312 B -> 21,739 B). Caret alignment: extra carets now use
highlight-layer glyph rects (tabs/wrap/wide glyphs), scrollbar-gutter pinned
on both layers, token spans forced regular weight/style.

Carry-over toward the 20/20/20/20 batch: ~9 IDE, ~10 UI, ~8 codegen,
~8 complex items remain for the next runs.
