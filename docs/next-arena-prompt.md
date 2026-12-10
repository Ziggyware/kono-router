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

## Selected next change set: finish P0 reliability in verified batches

1. Make the total request deadline include setup/preflight, rather than starting
   after ranking. Review routes/chat.ts, routes/chat/setup.ts,
   routes/chat/dispatch.ts, routes/chat/state.ts and buffered/stream lifecycle.
   Keep per-mode configuration and avoid leaking timers/listeners when setup
   fails, a request disconnects, a stream closes, or buffered work finishes.
   Define and document how the deadline is selected while mode is still being
   inferred; do not accidentally reset the clock after preflight.
2. Audit cancellation through preflight/RAG, provider reads, tools, runners,
   verification gates, retries and disconnect. Propagate signals to cancellable
   work and bound transport waiting on uncooperative operations. Be explicit
   when side effects cannot be stopped; a Promise race alone is not cancellation
   of the underlying operation. Preserve existing APIs/tool names and avoid
   duplicate tool execution after a timeout.
3. Make routes/chat/idle.ts honest. Keepalives and buffered whitespace must not
   keep a request alive indefinitely after the applicable deadline or client
   disconnect. Abort cancellable work, clean pending reads/intervals and return
   explicit sanitized timeout/stall errors. Cover early/late errors and prevent
   unhandled rejections or writing into an already-cancelled response stream.
4. Add backward-compatible live SSE routing-status metadata: current tier,
   attempt count, failure class, retrying/waiting reason, wait duration, next
   tier and applicable timeout/remaining time. Surface compact accessible chat
   status in the existing UI. Distinguish heartbeat traffic from model progress.
   Do not disclose provider credentials, raw error bodies or private URLs.
5. Verify partial-output behavior: an already-streamed response cannot be
   transparently restarted. Mark partial/timeout results clearly and avoid
   duplicating assistant text or poisoning later conversation history.
6. Add deterministic offline tests for hung preflight, headers, first token,
   mid-body stalls, heartbeat-only/trickled bodies, buffered failover, deadlines
   across tier/retry/tool rounds, client disconnect and cancellation cleanup.
   Preserve all existing upstream timeout, admin settings and UI source tests.

Complete and verify a bounded reliability batch before starting unrelated
retrieval or visual changes. If the whole scope is too large, finish a coherent
slice and explicitly list what remains rather than claiming P0 complete.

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
