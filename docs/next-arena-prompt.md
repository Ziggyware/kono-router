# Next Arena session — copy/paste prompt

Work in Ziggyware/kono-router: Deno/Hono backend and static index.html/ui/*,
with no bundler. Work only on the active branch supplied by Arena's latest
branch note; never switch/create/rename branches or reuse a previous session's
branch. Read README.md, docs/TODO.md, docs/known-bugs.md,
docs/stall-investigation.md, docs/work-in-progress.md and
docs/feature-cut-candidates.md first.

## Baseline — do not redo completed work

The latest change set fixed the five documented regression failures, restored
cohesive file-size limits by extracting dispatch/settings/find modules, added
the missing CPU icon, and regenerated CODE_INDEX.md. Verification at handoff:
453 passed, 0 failed, 22 ignored; full type-check and index freshness passed.
Find results intentionally contain structured offsets/length/text, not just
numeric positions. Preserve that API.

Settings → Server environment now edits 33 allowlisted non-secret live-read
variables through GET/PUT /v1/admin/environment. It requires an explicitly
configured ADMIN_SECRET and matching admin header, rejects stale opaque
process-specific revisions and validates transactions/floor <= ceiling. Edits
are process-local and lost on restart, not persistent hosting-env changes.
Never expose arbitrary environment values, credentials, private endpoint URLs
or startup-only configuration. Preserve strict configured-URL handling with no
fallback for privileged requests. Do not loosen the configured-secret guard to
match legacy public-without-secret admin behavior.

The closed AI editor overlay on Forge/Evolution was fixed earlier: no
unconditional display:flex on a closed dialog. Tools tabs are sticky; dialog
body scrolls independently of its Close header. Browser verification remains
outstanding, so do not describe source-contract tests as visual verification.

## Latest handoff — request-lifetime slice completed

A subsequent reliability batch moved the shared deadline to chat handler entry
(before parsing/hydration/ranking), guarded asynchronous setup/tool/gate waits,
made idle transports terminate on abort, and made SSE body cancellation immediate
even with a pending generator read. Explicit/inferred mode selection charges
elapsed time, using the largest configured mode cap provisionally. Existing
ingress middleware and CPU-bound work are not covered by this boundary.
Partial/stopped replies remain visible but are excluded from subsequent model
history and final builder harvesting. Cancellation does not undo side effects
in already-started uncooperative implementations. Read current README and
work-in-progress for the error contracts and final verification counts.

## Selected next change set: live routing status and focused cancellation audit

1. Add backward-compatible live SSE routing-status metadata: current tier,
   attempt count, failure class, retry/wait reason, wait duration, next tier and
   remaining budget. Do not expose provider secrets, raw error bodies or private
   URLs. Keep heartbeat traffic distinct from model progress.
2. Show compact accessible status in the existing chat UI. Do not fabricate
   progress for buffered responses. Test SSE parsing and each state transition.
3. Add deterministic provider/adapter integration tests for request deadlines
   across setup, tier retries, tool rounds, partial bodies and disconnects.
   Expand the existing lifetime/transport and upstream-timeout tests rather
   than duplicating their fixtures. Test that terminal errors emit one [DONE],
   partial output is never transparently restarted, and no later tool starts.
4. Audit ingress middleware/body-limit behavior before chat handler entry and
   individual tool/runner adapters that can finish side effects after abort.
   Define any additional limits explicitly; never claim Promise races undo
   operations or preempt CPU-bound synchronous JavaScript.
5. Preserve the admin environment guard/allowlist and existing API/tool names.
   No unrelated settings, retrieval or visual rewrite in this bounded batch.

Complete and verify a coherent slice; explicitly list remaining work rather
than claiming the complete cancellation audit is finished.

## Subsequent priorities — retain these in the backlog

- Review every setting for purpose, relevance, default, actual server behavior,
  owner, type/format/range/units, scope/persistence, dependencies and restart
  requirements. Unify metadata/validation where practical; add explicit legacy
  migrations and cross-field checks. Build on the existing admin environment
  editor rather than creating another competing configuration surface.
- Professionally redesign screens in stages: shared navigation/Settings,
  Tools Dashboard/runner/Forge/Evolution, Chat/workspace, Media and Traces.
  Use shared maintainable components/tokens and consolidate CSS ownership,
  not another layer of global overrides. Preserve light/dark themes and all
  features. Keep page content scrollable with navigation/controls reachable.
- Browser-test desktop/mobile portrait and landscape, virtual keyboard,
  200% zoom, keyboard/focus behavior and dialog open/Escape/Close/reopen.
- Then follow TODO priorities: workspace-signature/file-hash RAG caching,
  bounded persistent session summaries, smarter queries, quiet sources/scores
  diagnostics and budget/top-k/auto-inject settings. Keep local hash embeddings.
  Safe workspace replace preview/selective apply, grouped/history search,
  wider tool diffs/mobile cards and specialist degraded/empty/timeout coverage
  follow. Keep ask_specialist's {specialist, prompt} schema and tool names stable.
- Do not remove review-only feature-cut candidates. Durable/replicated admin
  configuration requires a separate explicit design; never imply live Deno.env
  writes update hosting variables or other replicas.

## Required verification and deliverable

Run deno task check and deno task test; if deno is absent, npm-distributed Deno
worked in this environment (npx -y deno). Run node --check on changed JS.
Regenerate CODE_INDEX.md with deno task index after source edits, then run
deno task index:check. Do not hand-edit generated output or raise architecture
size limits to silence failures. Report exact pass/fail/ignored counts and
clearly separate browser/live-provider verification from unit/source tests.

Update TODO.md, known-bugs.md and work-in-progress.md; document settings,
defaults, error/SSE contracts and compatibility behavior. Summarize root causes,
files changed, tests, remaining bugs and the next bounded batch. Confirm no
secrets or unrelated behavior changes. Do not commit/push/open/merge a PR unless
requested in that session.
