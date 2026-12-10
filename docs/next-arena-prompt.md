# Next Arena session — copy/paste prompt

Work in Ziggyware/kono-router (Deno/Hono server, static index.html/ui/*, no
bundler). Use only the active branch supplied by Arena's current branch note.
Do not reuse or switch to an earlier session branch. Read README.md,
docs/TODO.md, docs/known-bugs.md, docs/stall-investigation.md,
docs/work-in-progress.md, docs/feature-cut-candidates.md and the previous PR
before changing anything. Confirm the merged reliability/Tools fixes are in
your checkout. Do not remove review-only features.

## Goal

Continue in small verified batches: finish chat reliability and establish a
professional, coherent settings/interface system. Redesign all screens in
stages, not a one-shot cosmetic rewrite. Preserve APIs, tool names and the
`ask_specialist` `{specialist, prompt}` schema. No secrets in client diagnostics.

## Batch 1 — regressions and remaining P0

1. Reproduce the failures in docs/known-bugs.md. Fix the missing i-cpu symbol
   and investigate the workspace-find exclusion assertion without weakening
   search semantics. Extract a cohesive helper from chat/setup.ts to restore
   the 24 KB architecture budget. Regenerate CODE_INDEX.md with the task and
   verify index:check, rather than hand-editing generated output.
2. Start a real total request deadline at HTTP acceptance, including setup;
   propagate cancellation through preflight, provider reads, tools, runners,
   gate rounds, retry waits and disconnect. Keep configurable per-mode caps.
   Bound uncooperative work and clean timers/listeners/readers. Do not silently
   treat a Promise race as cancellation of the underlying operation.
3. Make keepalive and buffered idle behavior honest: terminate or abort on
   the applicable deadline and return explicit timeout/stall errors. Ensure
   cancellation works before headers, before first token and during body drain.
4. Add backward-compatible live SSE routing-status metadata: tier, attempt
   count, failure class, retrying/waiting reason, wait duration, next tier and
   applicable timeout. Show a compact accessible status in chat; distinguish
   heartbeat traffic from generation progress. Do not restart already-visible
   text without explicit continuation/partial-result semantics.
5. Add fake/stub upstream tests for hanging headers, first token, partial body,
   trickle/heartbeat-only bodies, buffered failover, client disconnect and total
   deadline across tier/retry/tool rounds. Existing timeout tests must pass.

## Batch 2 — professional settings inventory and validation

Inventory EVERY configuration setting: UI params, local preferences, env-only
features, workspace/session overrides, media settings and legacy aliases. For
each, record purpose, relevance, owner, actual server behavior, default, scope,
persistence, type, format, units, valid range, dependencies and whether restart
is required. Verify ranges from implementation, not invented UI hints.

- Identify obsolete/duplicate/conflicting options. Consolidate with explicit
  migrations and backward-compatible aliases, not silent feature removal.
- Establish shared lightweight metadata/validators where suitable so labels,
  help, controls and validation do not drift. Keep browser/server boundaries
  and static script load order clear; do not introduce a bundler.
- Validate saved values and cross-field constraints (tools/tool choice,
  verification gate/runner dependencies, floor <= ceiling, request budgets,
  media capability/model constraints). Explain errors inline accessibly; do
  not silently claim invalid values were saved or applied.
- Present task-oriented groups, sensible modern defaults, progressive advanced
  disclosure and per-section reset. Explain what each setting does, when it
  applies, valid format/range/units, effective default and storage scope.
- Add read-only effective server configuration diagnostics for timeouts,
  probes, embed configuration presence and strict-error flags. Never reveal
  keys, bearer values, private URLs with credentials or admin secrets.
- Document and test the settings schema, migrations and validation boundaries.

## Batch 3 — screen-by-screen UI redesign

Create a short information-architecture/component plan, then implement in
reviewable slices: shared shell/navigation and Settings first, Tools (Dashboard,
Tools runner, Forge, Evolution) next, then Chat/workspace, Media and Traces.
Aim for an intuitive modern professional system, not merely new colors.

- Consolidate typography, spacing, semantic colors, forms, cards, tables,
  actions, empty/loading/error states and responsive layout. Keep light/dark
  and user theme settings working. Reduce conflicting CSS/inline overrides.
- Page content must scroll while global navigation stays on screen. Tool
  section navigation must remain reachable. Avoid nested-scroll traps and
  fixed elements covering controls; preserve specialized editor panes.
- Regression: AI code editor previously overlaid Forge/Evolution while closed
  because unconditional inline display:flex overrode the browser's closed
  dialog rule. Preserve explicit closed/open styling. Test initial load,
  tab changes, open, Escape/Close, focus restoration and reopening. Open dialog
  body scrolls while its Close action stays visible.
- Use real labels/help, semantic headings, keyboard navigation, visible focus,
  accessible dialog names and announcements, and touch-sized actions. Test
  desktop, mobile portrait/landscape, 200% zoom and virtual keyboard resizing.
- Prefer shared maintainable primitives over adding another global CSS patch
  layer. Keep plain JS/static assets and all existing features unless separately
  approved for removal. Clearly identify any screens left for another batch.

## Subsequent priorities (after the above is verified)

Follow TODO.md: cache workspace RAG by workspace signature/file hashes; bounded
session summaries and smarter queries; budget/top-k/auto-inject settings and
quiet sources/scores diagnostics; local hash embeddings must still work. Then
safe workspace replace preview/selective apply, grouped collapsible search and
history; wider/partial/multi-file tool diffs, mobile tool cards; specialist
empty/degraded/timeout tests. Do not skip reliability to do cosmetic work.

## Verification and deliverable

Run deno task check, deno task test, deno task index and deno task index:check.
If deno is absent, npm-distributed Deno was available in the previous session.
Run node --check on changed JS. Add focused unit/integration tests and browser
layout/focus/scroll tests where a browser is available; source-contract checks
alone do not establish visual correctness. Report exact pass/fail/ignored counts
and distinguish baseline failures from regressions with evidence.

Update TODO.md, known-bugs.md and work-in-progress.md; document env/settings
knobs, defaults and migrations. Summarize root causes, files/screen coverage,
verification, known limitations and the next bounded batch. Confirm no secrets
or unrelated changes. Do not claim that every screen/settings issue is fixed
unless each was actually reviewed and verified.
