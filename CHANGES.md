## 2026-12-25 — Editor gutter: line numbers and fold chevrons aligned

One class of bug, three layers: the fold gutter (18px) was never applied to
the offsets that were written when the gutter only held line numbers — the
editor adornments, the textarea and the IDE overlays all started 18px (or
45px) left of where the code actually starts, so decorations painted over
the number column. And the fold chevron buttons inherited the CLI's blanket
button minimums, rendering as full-size solid boxes between rows instead of
one-row transparent chevrons. Field report from 2026-12-18/19.

- **Indent guides struck through the line numbers.** `.wi-adorn` was inset
  by `var(--wi-gutter-width)` only; it now starts at
  `calc(var(--wi-gutter-width) + var(--wi-fold-width))`, exactly where the
  highlight layer starts — occurrence boxes, caret line and sticky scope
  header all align with the code instead of painting over the digits.
- **The textarea overlapped the gutter too.** `#wsp-ed textarea.wi-ed` kept a
  legacy `margin-left: var(--wi-gutter-width)` (specificity-beat its own
  calc rule), so the caret, selection and the hover popup landed on the
  numbers. Margin fixed; the hover column metric no longer subtracts the
  gutter (mouse x is textarea-relative); the hover popup converts back to
  wrap-relative coordinates; the sticky header starts at gutter + fold and
  its `max-width` agrees; the fallback overlay x-metric includes the fold
  width.
- **Fold chevron buttons were 32px solid boxes spilling into neighbouring
  rows.** Buttons are pinned to one row tall (inline `!important`
  height/min-height/min-width) and a `#wsp-ed`-scoped polish rule defeats
  the CLI button minimums; the collapsed state keeps its accent tint and
  inset accent edge (from dashboard.css). The fold paint also fixed two
  latent defects: `rowsLive` compared the mirror row count against the
  *full* line count (so it silently fell back to line-height math exactly
  when folds were collapsed, losing soft-wrap placement) and queried rows
  by full-text line number while the mirror numbers view rows — both now go
  through `viewLine()`; the mirror lookup itself uses the folded view total.
- **A full-height teal bar crossed the line numbers.** Cause: the global
  `:focus-visible` double ring (overhaul.css `--focus-ring`, 2px `--bg` gap +
  4px `--acc` at 70% in oklab) was painted *outside* a flush textarea, so its
  left strip showed as a solid sage-teal column over the number column whenever
  the editor had focus. `textarea.wi-ed:focus` now drops `box-shadow` (the
  outline was already suppressed); the wrap fills the pane edge to edge so a
  clipped ring there was never visible except as this bar.
- **Phantom diff markers over every collapsed region.** The IDE overlay diffed
  the saved text against the folded *view*, so collapsing a fold painted
  red/orange "deleted" triangles into the fold rail. The diff is skipped
  while any fold is active (resumes on expand).
- **Tests.** `view_polish_test.ts` asserts the adornment layer and the
  textarea start after gutter + fold gutter (its "no border/outline/shadow-ring
  over 1px" failure pre-exists on main — identical offender list);
  `editor_line_numbers_test.mjs` runs again (its source slice excluded
  `editorPendingChanges` — stale since that function landed);
  `editor_fold_region_test.ts` pins `setProperty(..., "important")` sizing;
  `deno task check` passes. Verified live in headless Chromium against a
  locally built NSS: line numbers/chevrons/code share one column math,
  chevrons anchor to their mirror rows, click/Ctrl+Shift+[ collapses and
  Ctrl+Shift+] expands, collapse-all/expand-all restore the text exactly,
  sticky header starts after the gutter, the teal bar is gone, and folded
  regions paint no phantom diff markers.

## 2026-12-24 — Exhaustion prevention: provider 429 bench + ONNX fallback auth fix

- **Provider rate-limit bench (`PROVIDER_RATELIMIT_BENCH`, `KONO_PROVIDER_RATELIMIT_MS`, default 120s, cap 15min, 0 disables).** A 429 / anonymous-quota failure now benches the *whole provider* (all sibling tuples share one quota bucket) instead of just the one tuple — previously every retry of every model behind an exhausted free-tier bucket re-fired into a 429 and the request ended in “all providers exhausted”. The effective bench is max(setting, upstream Retry-After) so a long server-side wait is never shortened; benches persist to KV (`provider_ratelimit_v1`) and rehydrate at learning boot. Ranked pools skip benched providers; the exhaustive sweep re-admits them only when *no* un-benched provider remains (try-all-before-error preserved). Health coverage reports `providers_rate_limited`. Registered under Reliability · Bench & breaker (214 server settings).
- **ONNX local fallback 401 fix.** `@huggingface/transformers` sends `HF_TOKEN` / `HF_ACCESS_TOKEN` as a Bearer header for *any* huggingface.co file — an invalid/stale token in the host env turned every model-file fetch into 401 “Unauthorized access to file”, and the “every provider exhausted” path found the last-resort local model unloadable too. On a 401 the loader now retries once with the hub token scrubbed (all fallback models are public repos) and restores the env afterwards; valid-token and anonymous setups are unaffected.

## 2026-12-24 — Connectivity: quieter wire, KV-persistent benches, registry prune

- **Fewer status frames while hunting a connection.** Quiet-wait deadline snapshots only
  emit when their signature changed (transport keepalives still flow); `stream_attempt`
  bursts coalesce into one `stream_attempt_batch` SSE frame (client renders identically);
  `: routing attempts=N` comments only when N moves; countdown still interpolates client-side.
- **Credential-fatal benches survive redeploys.** auth/credits/WAF provider benches persist to
  KV and rehydrate at learning boot; bench-reset lifts `PROVIDER_FATAL` too.
- **Registry 53 → 28 endpoints.** Removed 18 G4F/GPT4Free scraped proxies (dummy-auth, CVE-2026-156570),
  DuckDuckGo ephemeral-token relay, BlockRun x402 payment flow ×2, Puter guest-session relay,
  OVHcloud (6.3s/warn), OllaBridge pair. See docs/connectivity-20-improvements.md.
- **Z.AI GLM-4.7-Flash** ($0, 200K ctx) added to the key pool (`zai`); activates once a free Standard key is configured.
- **Docs**: docs/connectivity-20-improvements.md lists the 20 improvements (7 implemented, 13 documented with pointers).
- Also fixes the 2026-12-28 date slip from PR #120 in CHANGES / work-in-progress / redesign docs.

## 2026-12-24 — Routing v2 only, admin settings screens, UI overhaul

- **The four-tier routing ladder is deleted.** Routing v2 (admit → widen →
  sweep under one first-token SLO) is the only path; `KONO_ROUTING_V2` no
  longer exists and neither do the `KONO_CHAT_TIER*_MS` knobs. SSE deadline
  frames and the live UI report phase, SLO countdown, bench-retry and
  last-failure instead of tier budgets.
- **Extensive live configuration.** New admin-gated `/v1/admin/settings`
  (GET/PUT/DELETE) with revision guarding and all-or-nothing validation.
  Three dedicated Settings → Router screens: Routing · Phases & SLO,
  Performance · Timeouts & Heartbeat, Reliability · Bench & Quarantine.
  Restore returns the process to its deployment configuration.
- **UI overhaul.** Design-system refresh (v3 tokens, elevation scale, one
  focus ring, refreshed header/settings/toast/live-strip), keyboard
  navigation in the options categories, reduced-motion honored.

## 2026-12-21 — Diff windows that don't fight, tools that say what's wrong

Two field reports, one reader-facing fix and one operator-facing one:

- **Diff views have one scrollbar again**: the unified-diff grid caps and
  scrolls as ONE container (`max-height` + `overflow-y: auto`), the
  line-number gutter never scrolls on its own (`overflow: hidden`), and the
  code column wraps instead of clamping (`.tl-diff-grid pre:not(.tl-gutter)`).
  The gutter no longer grows its own bar next to the code's — numbers stay
  glued to their lines. Brutalist theme no longer re-enables horizontal
  scroll on the gutter either.
- **Shader check stops flagging valid GLSL**: `vec4(color, 1.0)` and
  `vec4(a_position, 1.0)` (vec3 + float) are legal constructors — the check
  now counts actual components (declared vector widths, swizzle lengths,
  literals, GLSL builtins) instead of raw comma-split arguments. Unknown
  expressions stay silent; genuine mismatches (`vec3(1.0, 2.0)`, `vec4(vec2)`)
  still error. No more fake `[check]` diagnostics in the preview console.
- **Stub-code refusal names the offenders**: the complete-code guard used to
  say "the file contains stub code (an empty function body)" on a 300-line
  real file — the author couldn't tell WHICH function. The refusal now lists
  every empty/comment-only function (`… — onMouseMove`) and how to fix it.
- **Failed tool envelopes carry only real errors**: `/dry_run filled from
  schema default` and friends (repair notes) no longer appear under
  `issues:` in error results — those notes describe what the router
  already fixed, not what's wrong.
- **The router tells the model the way out**: unknown `fs_mkdir` points at
  fs_write (it creates parent folders); fs_patch with a text-valued `edits`
  says to pass the parsed array (or use fs_write / the patch argument);
  a diff without `@@` hunks names the three correct shapes.

## 2026-12-21 — Calm tool calls: one line, one fold, small windows

The task/tool display was a wall of open JSON panels with an expand edge
under every section. Now a finished call is one header line; the screen
shows state, not machinery.

- **One control per fold**: panels toggle through their label line only —
  the per-section expand-edge dashes and doubled controls are gone.
- **Settled calls fold to their header**: only a running call (or a
  failure's reason) shows its body open; everything else is one line
  (`✓ add · Create deep 3d … · 3s`) until you ask for more.
- **Small scroll windows**: a call's sections show ~8 lines each and a
  closed call shows a short preview — full text stays reachable by
  scrolling, never dumped at full height.
- **Empty sections absent**: no more empty STDERR/STDOUT boxes.
- **Readable result titles**: `result · + Create deep 3d ultra…` instead
  of `stdout · truncated (24,103 chars)`; single-call round blocks carry
  the call's descriptor, not a bare "tool calls".
- **Clip fix**: clipping at a cap no longer eats the last character when
  the text has no newline (fixes two long-failing display tests).

## 2026-12-21 — Chat display rework: live data first, router chatter folded

What the system is doing and the data it is receiving, in real time.

- **Live turn strip** under the message meta while a turn streams: the
  server-derived state + elapsed seconds, the model receiving the data,
  a live char counter, the growing tail of the streamed text (content +
  reasoning in true stream order, pastel-fading as it lands), and the
  tool/round line for requests being executed right now.
- **Wire view readable**: the received side of each transmission shows
  the streamed data as it arrives plus a compact one-line-per-fact router
  log (attempts, tool rounds, routing summary) — no raw `data:{...}` walls,
  no keepalive/trace comment noise (folded into a counter). The complete
  raw stream stays byte-exact in a nested “raw stream (as transmitted)” fold.
- **Backend stream-attempt rows folded**: per-provider hedge churn moves
  into a collapsed “routing details” fold; only the failure summary stays
  as a one-liner. The display answers state + work + data at a glance.

## 2026-12-21 — Compact chat tasks, live wire view, readable editor, slim toolset

Chat view, code editor, message actions, and the model's toolset.

- **Task rows are one line**: the name shows alone (ellipsis), and the
  title/notes plus every nested result block (evidence, calls, messages)
  fold into the click-open detail — one scrollable rectangle, shown exactly
  once. Header/pinned previews clip to one short line (raw JSON never leaks
  into the summary). The live updater nests blocks in the detail and its
  assignee insert no longer throws on rows that carry one.
- **Wire view per message**: every request/response transmission of a turn
  is displayed as it happens — the sent body and the raw SSE stream, one
  block per attempt/retry, each shown exactly once, panes scrollable, folded
  by default so the chat stays compact.
- **Full text everywhere**: clamped sections are scroll windows (~44vh) with
  a fade + expand edge instead of 4-line cuts; scrolling reaches every
  character of every message and panel.
- **Editor fixes**: selected text is readable on every palette (Chromium's
  white selected-text foreground no longer vanishes on light tints), the
  caret renders in the editor's text color instead of near-white, the
  line-number column carries a quiet vertical separator, brace folds are a
  hover-revealed rail (no button chrome), and the editor action buttons are
  compact.
- **Message copy**: the closing message of each turn carries
  `Copy patch · N files · M updates` (every patch since your last message,
  as one patch series) and `Copy response` (the whole response with thinking
  left out).
- **Slimmer toolset**: the model's default tools drop from 57 to 28 — the
  workflow sprawl, the eleven code_* navigation duplicates, and the long
  tail (clipboard/crypto/data/embed/eval_*/text/time/…) are no longer
  shipped on every request (everything stays registered for explicit
  calls). fs_list teaches list-once/reuse; task titles must be short
  descriptive names; generated code must null-guard DOM/canvas lookups and
  never call kono-internal endpoints.

Four upgrades to how the router talks to upstreams and how the user's keys
reach it.

- **Never open every endpoint at once**: a process-wide connection governor
  (`engine/conn-gate.ts`) bounds live upstream sockets (global + per-host
  caps, `KONO_MAX_UPSTREAM_CONNS` / `KONO_MAX_CONNS_PER_HOST`) with priority
  lanes — chat attempts outrank user probes, which outrank background catalog
  sync. The tier-3/4 "burst the whole catalog" hedges now fill a bounded
  launch window (4/6, refilled on failure) instead of 12/24 sockets at once,
  and catalog sync runs `KONO_SYNC_CONCURRENCY` (default 3) discoveries at a
  time — keyed providers first — instead of one connection per provider
  simultaneously. The connection budget no longer empties before the first
  chat can dispatch.
- **Intelligent endpoint selection**: every pick is provider-diverse and
  cool-down aware — a provider whose endpoint just hard-failed (refused /
  timeout) is deferred while fresher candidates exist, then reached again
  later. Exhaustive-sweep semantics are unchanged and locked by tests: every
  configured endpoint is still attempted, just paced behind the window.
- **Google sign-in (Settings → Google account)**: sign in with Google
  (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`; setup message names the exact
  redirect URI). Sessions are KV-backed HttpOnly cookies with state-bound
  OAuth; sign-out revokes.
- **Use my keys when logged in**: with a Google session, "Use my keys from
  Google Sheets" reads your own "API keys" sheet and provisions the provider
  key pool where applicable — LLM keys pooled per provider (multi-account
  rows, comma lists and credential pairs folded and deduped), endpoint URLs
  (e.g. ZeroLimitAI) stored as base-URL overrides with automatic default-model
  discovery, and hosting/service tokens (Val Town …) recognised and never sent
  to a model. Key values go to the server key store only; every response
  carries counts and provider names only. Manual paste in the key pool still
  works without Google.

Tests: `conn_gate_test` (6), `hedge_window_test` (7), `sheet_keys_test` (4),
`google_auth_test` (3).

## 2026-12-19 — Save-flush fix, placeholder-code ban, fold controls, task names

Four fixes: the conversation-save net error, the no-placeholder-code rule,
the source-code brace fold controls, and the task list's name/description
display.

- **`/v1/conversations/current: net error (PUT) Failed to fetch` fixed**:
  keepalive saves never send a body over the browser's 64 KB keepalive cap
  (which rejected the PUT on every page hide and saved nothing — the local
  copy and the queued retry cover it); a hidden-but-alive page flushes over
  a normal retryable fetch instead; and net-watch no longer reports keepalive
  teardown drops or the app-handled save queue (retried/backed off, with the
  data-risk toast intact).
- **No placeholder code in output files**: the codegen "placeholder-stubs"
  fix refuses placeholder comments instead of rewriting them into
  not-implemented throws; the IDE test generator writes real
  characterization tests (locked observed results) or refuses; the test
  matrix generates real per-case assertions (throw-contract, idempotence,
  locked results) or refuses; "implement" generates real super-forwarding
  bodies and refuses interface stubs; "surround" prompts for the real
  condition/iterable/name and its catch wraps and rethrows. The fs_write
  completeness guard now also refuses placeholder throws anywhere in a
  file, so workspace projects cannot keep stub code in place.
- **Brace fold controls fixed** (location, size, display): the expand/
  collapse buttons for { } blocks get their own column left of the line
  numbers (no longer covering them), anchor to the mirrored line rows (so
  they land on the right line even in soft-wrap mode), fill the editor's
  line box as the click target, and show clear chevrons with hover and
  folded-state styling.
- **Task list names**: every task name renders on exactly one line with
  ellipsis overflow (all themes); clicking the name/ellipsis opens the full
  text of the description (title + notes) in a rectangle under the task row,
  and an opened description survives repainted rows.

## 2026-12-19 — Context view, and a chat that shows everything

Two things from the user: a real look at what the chat sends, and a cleanup
of how the chat view reveals its output.

- **Context view on the "context" control**: the chat-topbar "context" button
  (and the dock's context chip) open a panel that lists the request's content
  as segments — system prompt, settings directive, each user/assistant/
  thinking/tool part, attachments, and a grey note for the router-injected
  policies and tool schemas — each row color-coded by origin (GitHub-style
  hues, one legend), with a stacked proportional bar above the list and
  estimated token counts. Segment previews clamp to 4 lines like every other
  section and expand through the same bottom edge.
- **All output displayed as it is available**: streamed text and tool results
  show in full as they arrive; the DOM scrubber that hid short "building…"
  output is gone, tool results are no longer display-truncated (storage caps
  stay), and a clamped live section follows its own tail so the newest text
  is always the visible line.
- **No data hidden as received**: fold mechanics everywhere are the shared
  clamp — 4 lines plus fade plus a small bottom edge — never `hidden` or a
  fixed-height recut window. Collapsed sections still show their preview.
- **Automatic collapsing only over untouched sections**: reasoning clamps at
  turn end only when the reader has not expanded it (and an expanded
  reasoning view keeps the reader's scroll place), user/tool-result
  expansions are reader-owned and persist, and timeline rows/panels remember
  what the reader opened (`_tlUser`, `tlOpen` `panel:` keys) so paint and
  auto-fold never re-close them.
- **The bottom edge**: every collapsible section — message text, tool
  results, thinking, timeline call rows and detail/command/stdout/stderr/
  warnings panels, work blocks, and context segments — carries the same
  small edge handle that expands it further; edge-expanded sections stay
  visible when the next section appears.

## 2026-12-19 — Files list, task/stream and source-completeness pass

Eight fixes from the workspace UI review, from builder streaming feedback,
and from the source-completeness direction:

- **"changed" section removed** from the files pane: the recently-changed
  chip row is gone (the tree plus activity feed already show it), with its
  markup and listeners fully retired.
- **Right-aligned counts and sizes** with spacing that absorbs different
  digit lengths (fixed 40px column, tabular numerals), applied to the
  other numeric labels in the UI (key/value inspector values) as well; the
  per-folder child count no longer carries the actions glyph next to it.
- **Tree children indent under their parent** at 4px per depth across every
  files-row stylesheet, so nesting reads at a glance.
- **Terse task text**: titles collapse whitespace, drop trailing
  punctuation, and are scored for wordiness (≤12 words naming the outcome,
  no filler); plan guidance says the same and puts detail in notes.
- **File bodies stream live** while a write streams in: a text argument is
  treated as a file body even before its path argument arrives, so the
  workspace surface shows content as it streams instead of dead text.
- **Source writes must be complete**: `fs_write` refuses truncated files
  (unbalanced brackets/strings in code) and stub bodies (empty,
  `pass`/`...`, `throw not-implemented`, comments standing in for code) —
  the scanner checks the raw text as well as the comment/string-stripped
  form so `throw new Error("not implemented")` is caught; append chunks
  and binary encodings are exempt. A `SOURCE_COMPLETENESS` preamble tells
  agents up front, and the refusal is a real gate (`refusal.kind`), never
  a weakened check.
- **Context byte count fixed**: the estimate counts the whole serialized
  conversation — message text, reasoning, and tool call/result payloads —
  not just the visible prose, which read far low on tool-heavy turns.
- **Stream messages land under their task**: every message streamed while
  a task ran nests under that task's row (durable across saves and
  repaints), alongside the nested tool calls.

Test fixtures that deliberately wrote broken source now append it (the
completeness guard is for real writes and is never weakened for tests).

## 2026-12-18 — Tasks show their tool calls and results

Each task row now nests the tool calls (and their results) that did the
work, right under the task: one line per call using the same
"what happened" descriptor the timeline rows show (`fs_write (src/x.ts) …`),
with failed calls marked and their error text kept. A call belongs to a
task explicitly when its arguments name the task (team/workflow
`task_id`) and otherwise to the task(s) active while it ran; task-tool
rows are the board's own bookkeeping and stay out, and calls after a
task closed do not attach. Calls carried from earlier turns stay on
their task across saves and repaints.

## 2026-12-18 — Task board: fix duplicated rows, run-on row text, over-broad task text

Three task-board display/creation defects reported from a builder run:

- **Duplicated task rows.** A provisional `stream:<callId>` row (folded from
  an in-flight `task add`) lingered in the persisted snapshot after the
  call's result assigned the real task id — the same task then rendered
  twice, with the stream row's stale request text beside the real task.
  Stream rows now exist only while their call is in flight: any stream
  entry a derivation pass does not regenerate is dropped. The claim race
  that can double-create under KV latency is narrowed too: the contended
  stale-reclaim path now adopts a late-put duplicate (fresh scan) before
  claiming a second identity.
- **Run-on row text** ("● runningCreate … simulation@@builder✕"). Task rows
  separated status/title/assignee with CSS gaps only, so selection, copy
  and screen readers read one run-on string; the renderer also prepended a
  "@" to assignees that already carried one. The row markup now carries
  literal separators (invisible to flex/grid layout) and renders a single
  "@"; `normalizeAssignee` stores bare names ("@builder" → "builder").
- **Too-broad task text.** A task title is one line naming the outcome:
  past 240 chars it is refused with where the detail belongs (notes), and
  the quality lint flags paragraph titles, file lists in titles, and
  acceptance criteria that bundle several outcomes into one line. The
  plan discipline states the same rules for creating agents — titles keep
  the user's words, criteria are observable pass/fail outcomes that never
  restate the injected engineering standards.

## 2026-12-18 — Task board: faster completion chains, creation-quality guidance, real sub-tasking

Updates that make tasks finish faster and come out sharper, with the
guidance grounded in current requirements practice: SMART outcomes
(specific + measurable), INVEST (Wake 2003 — small, testable work),
Given/When/Then observable criteria, and the Definition-of-Ready vs
Definition-of-Done split.

- Completion speed — auto-advance (`activated_next`): finishing a task
  auto-starts the pending work that was waiting on it (chained feature
  phases, dependency queues) in the same call and the same KV round trip.
  Multi-dependency tasks activate once, when the last blocker clears;
  `blocked` stays a human signal; completion gates are untouched (a
  released task still needs real evidence to settle). `list.next` now
  carries `kind` and the first criteria so agents can start without a
  `describe` round trip.
- Better task creation — a `quality` block on add/update: creation-time
  lint that flags vague titles (SMART: Specific), placeholder or
  unmeasured criteria ("works well", "fast" — with the numeric rewrite),
  and 6+ criteria that read as several tasks (INVEST: Small → split into
  sub-tasks). `suggested_acceptance` offers ready-to-paste observable
  criteria (Given/When/Then where behaviour depends on state) — never
  auto-inserted, because every added criterion gates completion on real
  evidence.
- Sub-tasks — `add parent=<id> subtasks=[…]` decomposes a feature into
  sub-tasks in one call: one task per entry, `chain:true` links each on
  the previous (then auto-advance rolls the chain), and an acceptance
  array of the same length pairs by order. Phase rollups keep their
  `progress` (done/total/pct).

## 2026-12-18 — Task board: one scan per op + batch updates and a parallel-ready queue

Performance and multi-tasking upgrade for the task board, aimed at
concurrent multi-agent runs (the `timeoutMs: 120_000` escape hatch existed
because board list/cancel under load routinely exceeded the 4s default).

- Every task op now works off ONE KV board scan. The old path re-listed the
  whole board per parent rollup, per response rollup, and per identity-claim
  attempt — up to five scans per `add` and three per `update`. The op's
  snapshot is spliced with its own writes and reused for every rollup and
  claim (tests count the store calls).
- Feature-cascade cancels and `clear` batch their KV writes (`putMany` /
  `delMany`) instead of one round trip per task.
- Multi-tasking: `update`/`assign`/`cancel` accept `ids` — one call moves up
  to 50 tasks with the completion gates enforced per task. Successes land in
  `updated[]`, failures (gates, blockers, unknown ids) in `failed[{id,error}]`;
  a single task's gate no longer sinks the whole batch. Shared fields (status,
  assignee, priority, notes, due, evidence) apply to all; `title`,
  `depends_on`, `acceptance`, `verification` stay one call per task.
- `list` returns `ready` next to `next`: the parallel queue of open tasks with
  no unmet dependencies (first 10, `ready_count` for the full slice) for
  dispatching work to concurrent agents. Single-task responses keep their old
  shape; the tool-result/task-row UIs fold batch results too.

## 2026-12-18 — Task board: update flows stop failing with unactionable errors

Cause (from the pasted agent-team trace): agents marking phase tasks done
flailed across four retries — `update ... done` with evidence kept failing
`cannot mark task done: acceptance evidence missing: …` while `update` with a
blank `title` failed `title is required` — and the errors never said how to
record evidence or why a supplied proof did not match.

- **Blank title on update/assign/cancel keeps the current title**
  (`toolbox/task.ts`): vendors that fill every schema key with `""`/`null`, and
  untouched edit forms, no longer fail with `title is required` (displayed
  clipped as "tle is required") or erase the title. `add` still requires a
  title. `notes: null` no longer writes the literal text "null".
- **Evidence matching is forgiving where the key is mechanical**
  (`toolbox/task-features.ts`): `verification` entries match their acceptance
  criterion case/quote/punctuation-insensitively and by unique restatement
  (clipped head or extended key), so re-typed criterion keys stop reading as
  "no evidence at all".
- **Errors say how to fix them**: a missing-evidence blocker now names
  `evidence="…"` (recorded against every unverified criterion) and
  `verification=[{"criterion","evidence"}]`; `evidence=""` on a gated done is
  refused up front as `evidence is empty — describe what was observed …`; and
  evidence keyed to no real criterion is surfaced
  (`verification evidence keyed to "…" matches no acceptance criterion`)
  instead of leaving the caller to guess. `settleBoardTask` (agent-team
  reports) matches checks the same way and carries the hint in the blocked
  note.
- **`evidence=` works on `add status=done` too** (the schema advertised it but
  only `update` honoured it).
- Tests: new `tests/task_update_flows_test.ts` (6 regression cases incl. the
  pasted starfield flow). Stale expectations repaired — all red on the base
  commit: `tests/tools_workspace_test.ts` (blank title contract),
  `tests/build_loop_test.ts` and `tests/chat_builder_test.ts` +
  `tests/tool_plane_gate_test.ts` (sign-off ladder grew file tasks, readme
  gate, section review since these were written), `tests/tool_plane_gate_test.ts`
  call-guard fixture (runtime-registered tools are mutating via `dynamic`, not
  an `fs_` name prefix), `tests/execution_protocol_test.ts` (policy wording
  case + 4k budget), `tests/chat_tasks_questions_persistence_test.ts`
  (evidence cap is 4000, matching `TASK_EVIDENCE_CHARS`).

## 2026-12-18 — Stop redundant calls (client polling and model tool rounds)

Cause (from the pasted trace): the dashboard re-listed the whole workspace
(`fs_list {limit:1000}`) on every watch tick, focus, visibility change and queued
test job even when nothing changed; the same conversation was re-PUT on every
flush; and the model, in rounds 30-32, ran a smoke test of ~25 unrelated tools
with throwaway arguments, plus repeated `fs_patch` / `app_debug` / `ws_check` /
`app_test` with no change in between.

- **Workspace refresh is change-gated** (`ui/workspace.js`): `wsRefresh(quiet,
  {ifChanged:true})` asks for a one-row `fs_list` and compares its workspace `sig`;
  the 1000-row listing only runs when the sig moved. Used by the watch timer, focus,
  visibility, `app_runner` jobs (`wspRunJob`) and turn completion. A quiet watch polls
  every 15 s, then 30 s, then 60 s, and resets on change. Explicit user actions still
  always list. Counters: `wsRefreshStats`.
- **Conversation saves** (`ui/chat-persistence.js`): a PUT whose messages match what
  the server already has (pagehide / visibility flushes, timestamp-only saves) is
  skipped; the body is serialized once. Counters: `convPutStats`.
- **Runs banner** (`ui/runs-banner.js`): one listing in flight and a 2.5 s floor, so
  back-to-back callers share a request.
- **Runner cadence unchanged on purpose**: the 25 s `app_runner` long-poll plus 10 s
  idle gap keeps the heartbeat inside `KONO_RUNNER_FRESH_MS` (15 s); a longer gap would
  make `app_test` / `app_debug` report the browser as disconnected.
- **Lookup replay** (`tool-plane/guard.ts`): an identical successful `web_search`,
  `web_fetch`, `rag_search`, `workspace_rag_search`, `memory_recall`, `memory_graph`
  or `embed` call replays its result until a mutating call succeeds (same guard as
  deterministic tools and observers; both chat and REST entries).
- **Tool-sweep refusal** (`KONO_TOOL_SWEEP_MIN`, default 6; 0 disables): a round with
  6+ distinct tools, 3+ explicit placeholder argument sets (`"test"`, `"2 + 2"`,
  `"hello"`, `example.com`) and >=70% empty/placeholder calls is refused whole with
  `SWEEP_REFUSED` — nothing runs. A second sweep in the same request ends the tool loop.
- **Idle-round stop** (`KONO_TOOL_IDLE_ROUNDS`, default 3; 0 disables): rounds where
  nothing new executed (all replays, repeats of failures, refusals) end the loop with a
  "stop calling tools and answer" note, through the same path as the read-loop stop.
- **Prompt** (`CALL_DISCIPLINE`, in every tool preamble): call only what the task
  needs, no probing or throwaway arguments, no repeating a call whose result is already
  known, do not re-run `ws_check` / `app_debug` / `app_test` without an edit.
- Docs regenerated (`docs/tool-settings-reference.md`). Tests: new
  `tests/call_dedupe_test.ts` (6); `tests/workspace_watch_test.ts` repaired (its stub
  predated `document.addEventListener` and the open-idle polling rule) and extended.

## 2026-12-18 — Parallel shader compile and WebGL2 performance defaults

- **Reference starter** (`ui/studio-webgl-starter.js`, studio template "Raw WebGL2
  (no libraries)"): GLSL ES 3.00, all shaders created/compiled/linked before any
  status is read, `KHR_parallel_shader_compile` polling (bounded), instanced cubes,
  std140 camera UBO, VAO, DPR-capped resize with `ResizeObserver` + resolution query,
  context-loss recovery, shader logs printed as `name(line): error: msg` with context,
  and a hand-computed projection self-test. Verified in Chromium (renders, no console
  errors; shader typo reports `cubes.vert(18)`).
- **Prompt** (`WEBGL_PRACTICE`): new performance section (parallel compile,
  instancing/UBO/VAO, no per-frame allocation, immutable textures, compressed and
  float formats behind feature detection, frame pacing, robustness).
- **Fix in the frame diagnostics**: the parallel-compile flag was set whenever an app
  *asked* for the extension, even when the driver lacked it, delaying shader reports by
  ~5 s; it now requires the extension, and a null completion status counts as done.
  An app's own `name(line): error: msg` print of a log we already reported is dropped.

## 2026-12-18 — Console diagnostics, raw WebGL2 guidance, hang guards

- **Shader logs as `file(line): error: message` + source** (`ui/shader-log.js`,
  `ui/sbx-diag.js`): the preview frame wraps `compileShader`/`linkProgram`
  (WebGL1 and 2), reads the info log for errors *and* warnings even when the app
  never does, and sends the log with the exact GLSL. The parent resolves the
  workspace file (whole-file / template-literal match, else line-text match),
  prints `shaders/lit.frag(123): error: 'x' : undeclared identifier` followed by
  three lines ending on the offending one (`>` marks it), groups messages for the
  same line, and adds a hint for the costly mistakes (`#version` not first,
  `gl_FragColor`/`texture2D` in ES 3.00, implicit conversions). Warnings stay
  warnings. An app's own `console.error(getShaderInfoLog())` is not shown twice.
  ANGLE, NVIDIA and Mesa log formats parse. `ws_check` flags a leading newline
  before `#version` and warns on three.js imports.
- **More errors reach the console**: unhandled rejections read like the browser
  (`Uncaught (in promise) InvalidStateError: …`); `fetch`/XHR failures and HTTP
  >= 400 (`Failed to load resource: … 404 <url>`); failed module graphs re-request
  their absolute imports to name the failing URL; WebGL context creation failure
  and loss; the Canvas2D `getImageData`/`willReadFrequently` warning (reported at
  the `getContext` call). The built-in visual probe no longer reads back from the
  page's own canvas (it caused that warning). Router calls (`/v1/...`) that fail
  at the network layer or return 5xx show in the console (`ui/net-watch.js`) but
  never trigger auto-fix.
- **View transitions**: `ui2-nav.js` no longer starts one in a hidden document and
  handles `ready` / `updateCallbackDone` rejections.
- **No three.js**: removed the three/react-three importmap advice; new
  `WEBGL_PRACTICE` prompt (raw WebGL2, GLSL ES 3.00, handedness, column-major
  math, depth range/direction, reversed-Z only with float depth + clip control,
  linearizing depth, DPR/viewport, shader log checking).
- **Hang guards**: workspace tool calls now have deadlines (they share one
  serialized queue; a silent connection used to block it for 30 min, and a hung
  runner poll left the runner busy forever); `wspBuild` is released after 120 s
  with an error row; the turn-end probe wait is capped at 45 s; the task gate asks
  about an unchanged open set at most twice, then parks leftovers as `blocked`
  with a note so a run can finish.
- Tests: `tests/shader_log_test.ts`, `tests/hang_guards_test.ts`.

## 2026-12-18 — Granular task board: features with phase sub-tasks

- **One task per feature, five sub-tasks each** (`toolbox/task-features.ts`,
  `toolbox/task.ts`): `task add kind:"feature"` creates the feature plus chained
  *scope → design → implement → test → complete* sub-tasks (`parent_id`, `kind`,
  `traits` on `BoardTask`). `parent:<id>` adds a custom sub-task; `phases:[…]`
  picks a subset. A feature's status is rolled up from its sub-tasks, cancelling
  a feature cancels its open sub-tasks, and a cancelled phase never wedges the
  chain. The client planner (`ui/chat-queue-tasks.js`) now turns "X with A, B and
  C" into one feature per feature.
- **Smarter completion**: evidence must be specific (placeholders like "done"
  and echoes of the criterion are refused); implement evidence names files or
  functions; test evidence shows a test run; a feature is done only when every
  sub-task is done/cancelled. `update … evidence:"…"` records one piece of
  evidence against every open criterion. Unfinished request rows are no longer
  marked *done* when a turn ends (they become *blocked* with the reason).
- **Calculations and graphics**: work that mentions calculations/graphics gets
  `traits`; calculation tests must cite expected values/tolerance, graphics
  design must cover screen size, DPI, projection, view transform and unit scale.
  `ENGINEERING_STANDARDS` (tool preamble) and the Studio build phases ask for
  tested calculations, DPI/projection-aware graphics math and unit-suffixed
  names/comments (`_mm`, `_um`, `_m`, `_km`, `_nm`, `_px`).
- **README**: prompts require `README.md` for every project, and the build gate
  sends a project without one back once per content version
  (`KONO_README_GATE=0` disables).
- **Task UI** (`ui/task-board-ui.js`, `ui/task-board.css`): the pinned Tasks bar
  is height-capped with a scrolling list, per-feature expand/collapse plus
  expand/collapse all, colour + glyph status pills (○ ● ✗ ✓ ⊘), per-feature
  progress, and manual create / edit / sub-task / cancel (server-judged, errors
  shown inline).
- Tests: `tests/task_features_test.ts`.

## 2026-12-18 — Chat flow: modern thinking and transmission display

- **Thinking card** (`details.rs`, `ui/chat-flow.css`): rounded card with a
  breathing status orb, shimmering "thinking" label, a top-edge sweep while
  live, a fading 6-line window for the streaming text, and the cue legend
  only once the thought is finished. Reasoning/thinking is now one display —
  the duplicate raw `#cli-drop` panel (RSVP / lanes / heat modes) is removed
  (`ui/cli-drop.js` deleted).
- **Transmission cards** (`.stream-rows`): each provider stream is a card —
  status orb, provider chip, `head ... tail` live snippet, `name:(chars)` tag,
  a sweep bar while bytes move; failed attempts fold into one quiet pill that
  expands. The row text format (`head ... tail    name:(chars)`) is unchanged;
  only the presentation moved.
- **Status dock** (`ui/cli-meta.js`, `#cf-dock`): the `● transmitting · rows …`
  line, the `chain:` breadcrumb and the context text line are replaced by one
  pill above the composer: stage (Thinking / Writing / Running tools), lead
  provider, chars, ch/s, elapsed, failover count, error count, and a context
  gauge sized to the selected model's window. Idle = just the gauge.
- Removed the stray per-message `NN ch` float and per-tool-row char chip that
  were injected by polling.
- Mode summary is a single pill; tool-call rows are rounded cards. All colors
  derive from the active theme's `--ui-*` tokens (dark, light, pastel);
  borders stay 1px; `prefers-reduced-motion` disables the animation.

## 2026-12-17 — Research-grade history compression and adaptive router thinking

- **Chat-history compaction** (`engine/history-compress.ts`): token-budgeted
  transcripts with importance scoring (recency decay, role priors, error/
  code/file-path/decision landmarks), a rolling extractive digest of dropped
  turns, head+tail elision of oversized messages (labeled omission), atomic
  assistant-`tool_calls`+result groups, and exact-duplicate collapse.
  Runs at chat setup and before every tool round; system prompts, the first
  user turn and the newest turns are pinned. Under budget = byte-for-byte
  no-op. Settings: `KONO_HISTORY_COMPRESS` (default `1`),
  `KONO_HISTORY_BUDGET_TOKENS` (`40000`), `KONO_HISTORY_RECENT_TOKENS`
  (`8000`), `KONO_HISTORY_MESSAGE_TOKENS` (`4000`). Trace events:
  `history_compress` (setup) and `history_compact` (per round).
- **Adaptive router thinking** (`engine/router-think.ts`): deterministic
  pre-dispatch difficulty deliberation — escalates `reasoning_effort` to
  `high` only for hard non-workspace turns the caller left at provider
  default (never below default, never on artifact/builder turns, never
  over an explicit caller value), lifts auto `fast` → `smart` when tool
  plane / gate / verifier / acceptance-check structure says the turn is
  heavier than its surface reading, and emits a `router_think` trace event
  with signals and rationale.
- **Tests**: `tests/history_compress_test.ts` (8), `tests/router_think_test.ts`
  (4). Code index regenerated (the committed `CODE_INDEX.md` was already
  stale at the base commit).

## 2026-12-13 evening – 2026-12-14 — Provider exhaustion/intelligence, parallel tools, park-don't-discard, CLI

- **Try ALL providers before any error** (`c2f8faf`): exhaustion engine,
  sweep waves over the unattempted remainder, every failure class
  retryable-elsewhere, mid-stream checkpoint+continue, structured
  exhaustion error naming every provider tried. Residual: up to 3
  models/provider by default (`MESH_SWEEP_MODELS_PER_ENDPOINT`).
- **Provider intelligence** (`e34ceb8`): `wrong_shape` failover (HTML-200
  never surfaces), dynamic per-tuple scoreboard ordering, arena.ai prior
  blend, hedged top-K first-correct-token race (`KONO_HEDGE_TOP_K`,
  default 3), Tools-tab scoreboard.
- **Provider stream display** (`abef2ce`):
  `first8 ... latest24    relative_path+name:(total)` rows per attempt,
  pastel solidify animation, winner/loser outcomes.
- **Parallel tool execution** (`67aeb73`): `parallelizable` marking (39
  read-only tools), segment scheduler with serial barriers, cap
  `KONO_TOOL_PARALLEL_MAX`, `parallel xN` timeline grouping.
- **Tool-row descriptors** (`5985090`): `add 3 pending <title>` + notes
  panel, `fs_list (path) N folders, M files`, op color-coding.
- **Resume resilience + trace view + admin password** (`f5488f3`):
  health-gated backoff, park-not-fail, SIGTERM drain, idempotent resume;
  full-height traces with chat descriptors; `POST /v1/admin/password`
  bootstrap/change (scrypt KV).
- **Backfill pause/cancel + chat yield** (`16cfb9f`):
  `POST /v1/rag/jobs/:id/pause|cancel`, boot sweep holds paused, backfill
  yields while chat is active. Live job paused at owner order.
- **Backfill memory/hang fixes** (`d080b2b`, `4cbab96`, `42dbbbb`,
  `9d5137d`): heap guard, lazy embedder (idle RSS 369 MB -> 115 MB),
  hard timeouts + 90 s watchdog, orphan-proof job index.
- **Bandwidth + cache** (`4611828`), **tools page** (`882581e`),
  **stream silent-death** (`e927804`), **ultra-lavish UI** (`584d043`),
  **resume-502** (`b7716cd`, `6116d68`), **never surface 429/503**
  (`15f8504`, `e2ca018`), **cold-start ride-out** (`443b75f`).
- **Fix all failing messages** (`e4c458a`): save&test health-gated retry
  + cause messages, arena lookup 833 ms -> 11 ms, traces list
  15.5 MB -> 93 KB, scoreboard write coalescing, regression suite 10/10.
- **Remove all rate limiting** (`e2dd639`): no bucket/free-tier in the
  `/v1` gate.
- **Timeouts park, never discard** (`3d0c081`): patch decisions park
  indefinitely by default, ask_user parks, `docs/timeouts.md` audit.
- **Test CLI** (`27e9c2b`): `cli/kono.ts` + `cli/kono.ps1`
  health/chat/providers/tools/traces/rag/test/bench, env-only secrets.

## 2026-12-10 — Large-application capacity: 128 tool rounds, deeper context, bigger plans

- Tool-round ceiling 32 → 128 everywhere it was enforced: server
  `maxToolRounds` clamp (`util.ts`), dashboard validation and input
  (`ui/chat-render-settings.js`, `index.html#ptool-rounds`). A 50-file
  build plus reads, patches and test/fix loops no longer exhausts rounds.
- Chat RAG context injection (`routes/chat/setup.ts`): hits 6 → 12,
  character budget 3200 → 16000, per-hit text 900 → 2000 chars, so the
  model sees materially more of the existing codebase before editing.
- Host/agent orchestration defaults: maxChunks 16 → 32, maxModelCalls
  24 → 48 (already-raised request/message/output caps unchanged).
- Scaffold builder directive now prescribes dependency-ordered writes
  (shared types/contracts → core modules → entry points/UI), complete
  files with no placeholder stubs, then ws_check + tests + fix loop.
## 2026-12-12 — Scope remaining tool listings to the caller's namespace (router_capabilities + audit)

Same leak class as the wire-projection fix (d4c0951): the wire projection was
scoped, but the listings were not. `router_capabilities` built its `tools`
listing from the global `listTools()`, so a caller in one namespace saw
another namespace's forged-tool descriptions (and its forged tool names in
`auto_tools`); `forge_tool` reported the global `tools_total`. The audit of
every no-namespace `listTools()` / `resolveTool()` call site found two more
live listings: the agent compiler (`retrieveTools` BM25-indexes descriptions
into the planner's catalog and `parsePlan` validates args against the resolved
schema) and the per-request call guard (deterministic-replay flag read from
the global listing, so another namespace's deterministic def could replay
this namespace's non-deterministic tool).

- **Listing (`engine/mesh/tools.ts`).** `router_capabilities` lists from
  `listTools(ctx?.caps?.namespace)` with `defaultAutoToolNames` scoped the
  same way; `forge_tool` reports the scoped `tools_total`. No-namespace
  callers keep the old global view.
- **Guard (`routes/dispatch/guard.ts`).** The deterministic-replay spec map
  is built from `listTools(opts.caps?.namespace)`.
- **Compiler (`compiler/retrieve.ts`, `plan.ts`, `sample.ts`, `index.ts`,
  `types.ts`, `routes/compile.ts`).** `CompileOptions.namespace` threads the
  request's session namespace through `retrieveTools` (pool + explicit /
  fallback resolution) and `samplePlans` → `parsePlan`; the compile route
  passes `toolNamespace(c)` and scopes `fallbackTools` the same way.
  All parameters are optional; absent, every site keeps the old global view.
- **Audited and safe as-is (no change).** `routes/dispatch/verdict.ts`
  (its `normalizeToolCalls` defaults to shared scope, so the global find can
  only ever return the shared def); `engine/dispatch/sse.ts` (`owns()` only
  tests membership in the already-namespaced declared set, reads nothing from
  the resolved tool); `engine/mesh/forged.ts` (`assertForgedNameAvailable`
  reads non-dynamic built-ins only, identical in every namespace view);
  `tool-plane/projections.ts` `toolPreamble` no-names branch (names only, and
  no production caller invokes it without names); `util.ts`
  `toolPlaneTotals` and `engine/mesh/status.ts` auto-tools count (counts
  only, no names or descriptions). `routes/tools.ts`, `tool-plane/partition.ts`,
  `tool-plane/projections.ts` `toToolSpecs` and `tool-plane/execute.ts` were
  already scoped. Store-layer enforcement, registry keying, the
  shared-fallback rule and delegation logic are unchanged.
- **Tests.** `tests/namespace_isolation_test.ts` gains three tests, all
  written first and observed failing: `router_capabilities` shows only the
  caller's def (plus scoped `tools_total` and the flavour projection),
  compiler retrieval / plan parsing resolve in the caller's namespace, and
  deterministic replay uses the caller's def. Full suite: 623 passed /
  5 failed / 22 ignored — the 5 are the deterministic pre-existing failures
  reproduced identically on the base commit (code_index size ceiling,
  tool_execution_hardening non-finite limits, tool_plane x2, view_layout).

## 2026-12-12 — Fix wire projection namespace leak: thread tenant namespace through toToolSpecs

Reviewer-blocker on Packet 3: the store and registry were namespace-scoped,
but the wire projection was not. `toToolSpecs` used the global `listTools()`
and `resolveTool(name)` with no namespace, so a same-name forged tool in
another namespace won the projection by sort order (shared first, then
alphabetical namespace). With `leakprobe` forged in both `alpha_ns` and
`beta_ns`, `listTools("beta_ns")` correctly returned BETA's def while
`toToolSpecs({names: ["leakprobe"]})` returned ALPHA's description and
parameters — another namespace's tool, on the wire for `GET /v1/tools` and
chat `declaredTools`.

- **Projection (`tool-plane/projections.ts`).** `toToolSpecs` takes an
  optional `namespace`. When given, listing and name resolution use the
  registry's local-then-shared rule: the namespace's own def wins, other
  namespaces' defs never appear, the shared fallback stays visible to
  namespaces without their own def. When absent, behaviour is exactly the
  old global view, so un-updated callers keep working.
- **Merge (`tool-plane/partition.ts`).** `mergeToolDeclarations` threads
  the namespace through to `toToolSpecs`.
- **Call sites.** `GET /v1/tools` passes the caller's session namespace;
  chat setup passes the tenant namespace (delegation token's, else the
  session's) into `resolveAutoToolNames`, `autoToolsForClass`,
  `mergeToolDeclarations` and the admin `retire_tool` projection, so a
  namespaced forged tool is both declared in chat and projected as its own
  def; `router_capabilities` passes the caller's `ctx.caps.namespace` for
  its wire-projection flavour. Store-layer enforcement, registry keying
  and the shared-fallback rule are unchanged — projection-only fix.
- **Test.** `tests/namespace_isolation_test.ts` forges the same name in two
  namespaces over a shared def and asserts each namespace's listing and
  projection shows its own description and parameters, the fallback
  namespace sees the shared def, the no-namespace call keeps the global
  view, and `GET /v1/tools` as beta returns BETA's def in both `data` and
  `wire.tools`.

## 2026-12-12 — Real namespace isolation: store-layer enforcement, namespaced tool lookup and skills

Namespaces used to be a string prefix and a convention: `toolbox/store.ts`
`store()` prefixed keys with `t:<namespace>`, the tool registry was one
global map, forged defs lived under one global key, and tool-skill records
lived under global `[mesh_tool_skills_v1, tool]`. A tool in one namespace
could read another's state whenever a caller stopped behaving. The prefix
convention stays as the naming scheme; enforcement no longer depends on
callers behaving.

- **Refusal, not silent-empty.** A cross-namespace access is refused with
  a clear error: tool level `{ok:false, code:"NAMESPACE_DENIED", error:
  "..."}`. Named-resource tools (`workflow_status`,
  `durable_workflow_status`, `ws_restore`) probe the miss path with a
  bounded foreign-owner scan and return `NAMESPACE_DENIED` when the
  resource provably belongs to another namespace; a genuinely missing
  resource still returns "not found". List operations over your own
  namespace (`ws_checkpoint_list`, `skill_catalog`) still return empty
  when that namespace has nothing — that is a legitimate own-namespace
  read, not a cross-namespace access.
- **Store layer (`toolbox/store.ts`).** `store()` validates every key at
  construction: a segment that looks like an absolute/foreign namespace
  address (`t:<other>`) is refused with `NamespaceDeniedError` (code
  `NAMESPACE_DENIED`). `systemStore(kv)` is the explicit, declared
  system scope for engine-internal global reads (hydration); there is no
  ambient bypass, and admin routes that need cross-namespace access use
  it per route. The forged `api.kv` surface keeps its Packet 1 contract
  (absolute-looking keys are re-scoped and read null) — its tests pin
  that, so refusal lives in `store()`, not in `scopedKv`.
- **Tool registry (`tool-plane/registry.ts`).** Keyed by
  `<namespace>\0<canonical name>`; built-ins live under "shared" and are
  visible everywhere. Lookup order is namespace-local first, then the
  shared fallback. `resolveTool` reports `namespaceDenied` when a name
  exists only in another namespace, and `executeTool` turns that into
  `NAMESPACE_DENIED`. `listTools(namespace)`, `defaultAutoToolNames(ns)`,
  `autoToolsForClass(..., ns)` and `resolveAutoToolNames(..., ns)` only
  advertise the caller's namespace plus shared.
- **Forged tools (`engine/mesh/forged.ts`, `types.ts`).** New forges are
  namespace-keyed `[mesh_forged_tools_v1, namespace, name]` with the
  namespace taken from the forging admin's session header
  (`POST /v1/tools/forge` records it; `GET /v1/tools` lists only the
  caller's namespace plus shared). Pre-existing global defs
  `[mesh_forged_tools_v1, name]` stay exactly as they are and remain the
  shared fallback visible to all — no migration, no purge, no rewrite. A
  tool forged with no session header lands in "shared". `ForgedToolDef`
  gains an optional `namespace` field (absent = shared).
- **Tool skills (`engine/dispatch/skills.ts`).** `atomicUpdateToolSkill`
  keys are `[mesh_tool_skills_v1, namespace, tool]` (legacy global rows
  read as "shared" at read time, no rewrite); the `TOOL_SKILLS` L1 map is
  keyed likewise — bare tool name for shared records (the pre-packet
  shape, so existing shared lookups keep working), `<ns>\0<tool>` for
  namespaced ones. Variant skills follow the same rule under variant id +
  namespace (`engine/speciation/dispatch.ts`, `store.ts`, `select.ts`:
  lineage/variant keys carry the namespace, legacy keys read as shared).
- **Global-by-design rows untouched:** `mesh_catalog_v1`,
  `mesh_models_v5_2`, `mesh_learning_*`, `mesh_lessons_v1`. Conversations
  and checkpoints (owner-keyed) are untouched.
- **Known limitations (documented, not fixed here).** The namespace is a
  self-asserted session header, not authenticated identity; the boundary
  guarantees isolation between distinct normalized namespaces, it does
  not authenticate identity. `normalizeToolName` collisions
  (case/punctuation folding, the 48-char truncation in `toolNamespace`)
  still apply. The store prefix itself is verbatim (folding it would move
  existing data); the 48-char truncation lives only at the HTTP header
  layer. The foreign-owner probe is a bounded scan (2000 entries, ranged
  to `t:` keys on Deno KV); backends that ignore start/end ranges may
  miss, which degrades to plain "not found", never to a leak.
- **Tests.** New `tests/namespace_isolation_test.ts` (5 tests): same tool
  name resolves independently per namespace; direct cross-namespace
  `store()` access refused; forged tool invisible cross-namespace except
  the shared fallback; namespaced skill records; global rows unaffected
  and prior state resumes. Silent-empty tests updated to the refusal
  shape: `tests/workflow_test.ts` (`workflow_status` now asserts
  `NAMESPACE_DENIED`), `tests/durable_workflow_test.ts` (same),
  `tests/tools_test.ts` (`ws_restore` of another namespace's checkpoint
  asserts `NAMESPACE_DENIED`; the empty `ws_checkpoint_list` stays — it
  is a legitimate own-namespace read), `tests/skill_observations_test.ts`
  (direct cross-namespace `store()` read asserts `NAMESPACE_DENIED`;
  the empty `skill_catalog` stays for the same reason).

## 2026-12-12 — Scoped delegation: minted per-delegation tokens replace credential forwarding

- Sub-agent forwarding no longer passes the caller's credentials verbatim.
  `engine/mesh/subagent.ts` `runSubagent` and `engine/mesh/specialist.ts`
  `runSpecialist` used to forward `x-kono-session`, `x-session-id`,
  `authorization`, `x-admin-secret`, `x-api-key`, `x-forwarded-for` with
  only `x-kono-depth` bumped — any sub-agent (or model exfiltrating those
  headers) held the caller's full credentials, including the admin secret.
  Each delegation now mints a fresh token (`engine/mesh/delegation.ts`,
  new) and carries that token as the Bearer instead. Only the session
  headers (`x-kono-session` / `x-session-id` — the workspace identity the
  delegation is explicitly scoped to) are forwarded.
- Token format: `kono_del_<tokenId>.<macHex>`. `tokenId` is 16 crypto-random
  bytes, base64url; the MAC is HMAC-SHA256(serverKey, tokenId), hex. Scope
  is stored in a KV row, never in the token — nothing to tamper with. KV
  row `[delegation_tokens_v1, tokenId]`: `{ tokenId, namespace, roleToolList,
  depth: 1, createdAt, expiresAt, status: live|revoked, kind, role?,
  parentRunId? }`, TTL 3600s. Minted fresh per delegation, revoked
  explicitly when the delegation ends — success, failure, or parent abort
  (revoke in a `finally` in `runSubagent`/`runSpecialist`; a caller-supplied
  token is never revoked by the runner).
- Server key: 32 random bytes, persisted in KV at first mint if absent
  (atomic create-if-absent), cached in memory. It is INDEPENDENT of
  `ADMIN_SECRET` (`ADMIN_SECRET` may be unset — that must not weaken this).
  If KV is unavailable the key and rows live in memory only, so revocation
  does not survive a restart; that bound is documented in the module, not
  silently assumed.
- Validation is two-stage. (1) The HTTP gate does a MAC check only — it
  proves the server minted the token and lets the request in as a delegated
  principal with no `ROUTER_API_KEY` needed (`main.ts` `/v1/*` gate;
  `routes/protocols/shared.ts` `authGate` for `/mcp` and `/a2a`, sync MAC
  against the cached key). (2) Chat setup does the async row check (row
  live + unexpired) and builds the scoped `ToolCaps` from the token's
  stored scope (`routes/chat/setup.ts`); a missing/expired/revoked row is a
  401. The gate also row-checks `POST /v1/chat/completions` so a revoked
  token 401s before any model or tool work — chat setup re-checks the row
  to build the scope, which closes the revoke-between-gate-and-setup race
  (a throw there fails the request without running tools, though it
  surfaces as a degraded response rather than a 401 because the chat
  handler cannot return a 401 from setup — see below). Direct
  `/v1/tools/execute` calls resolve the row in `runTracedTool` and refuse
  with `DELEGATION_REVOKED`. In-flight calls after revocation may finish;
  NEW requests with a revoked token are refused.
- Scope: namespace = the caller's namespace (the shared-workspace behavior
  pinned by `tests/tool_plane_test.ts:1347` — a sub-agent write is visible
  to the caller — keeps working); tool subset = the role's tool list
  (`toolsForRole`); session scope = the same session. Admin scope is
  STRIPPED: `isAdminContext` returns false for any delegation-token bearer
  (even when `ADMIN_SECRET` is unset — delegation is fail-closed where
  ordinary requests are fail-open), the registry hides admin tools from
  delegated listings, `retire_tool` is never injected, and admin routes
  still require `x-admin-secret`, which a delegation never carries. Admin
  forged tools therefore break inside sub-agents; that is accepted and
  documented. Scope is enforced at three layers: setup intersects the
  declared tools with the row's role list, the agent loop refuses
  out-of-scope calls with `DELEGATION_SCOPE` (`routes/dispatch/guard.ts`),
  and `runTracedTool` refuses them on the direct execute path.
- Depth: the token carries depth=1. `toolCaps` takes depth from the token,
  never from the `x-kono-depth` header alone — a delegated request never
  gets `subagent`/`specialist` injected, even with a spoofed depth header
  — and the build gate's test pass is skipped for delegated requests.
  `ownerKey` for a token-bearing request derives from the shared session
  header (falling back to the token id), so tasks a sub-agent creates stay
  owned under the caller's session instead of being orphaned under a
  single-use token.
- Replay bound: a token replayed after revocation/expiry is rejected
  (tested). A live token replayed while the delegation runs is bounded by
  design — narrow role scope, no admin, no nesting, 3600s TTL — rather
  than bound to in-process transport; no attempt is made to bind the token
  to a connection. The token never appears in traces/logs: no trace or log
  call in this repo captures request headers (`root.io` records only the
  JSON body, which never carries the token), verified for this packet.
- OUT OF SCOPE, unchanged: `internalCall` / `internalChat` /
  `internalResumeCall` forwarding — they keep forwarding whatever headers
  are present. After this packet, delegated calls carry the token, not raw
  credentials, so the leak class shrinks without touching those paths.
- Out-of-scope files touched (coordinator sign-off requested): the
  execution layer had no delegation-scope enforcement point — declared
  tools are graded, not enforced, at execution — so the `DELEGATION_SCOPE`
  refusal needed a small additive branch in `routes/dispatch/guard.ts`
  (`executeOwnedToolCalls`, denied-plan branch; no behavior change when
  `caps.allowedTools` is absent) and two codes added to the
  `ToolExecutionErr` union in `tool-plane/registry.ts`
  (`DELEGATION_SCOPE`, `DELEGATION_REVOKED`).
- Known limitation: a token revoked between the `/v1` gate's row check and
  chat setup's row check is refused before any tool runs, but the chat
  handler renders that refusal as a degraded response, not a 401
  (`routes/chat.ts` cannot return a 401 from setup). The common case —
  token already revoked when the request arrives — 401s at the gate.
- `tests/delegation_token_test.ts` (new, 9 tests): mint/validate/tamper/
  revoke round-trip; sub-agent write visible to the caller with the token
  (not credentials) on the internal request; delegated admin route (403)
  and admin tool refused; out-of-scope tool refused at declaration and
  execution (and never lands); token dead after the delegation ends, both
  by direct revoke and by replaying a token captured from a real team run;
  tampered token 401s; depth-1 enforced against a spoofed header; a
  specialist token admitted on streaming chat; revoked token refused at
  `/v1/tools/execute`.

## 2026-12-12 — Sandbox forged tools: scoped per-tool KV + SSRF-guarded fetch + api hardening

- Forged tools no longer get the raw shared KV or an unguarded fetch
  (`engine/mesh/forged.ts` `compileForgedRun`, now `compileForgedRun(code, toolName)`).
  Definitions stay global — only runtime state is sandboxed.
- `api.kv` is now a scoped Deno KV handle (`toolbox/store.ts` `scopedKv`,
  new; `prefixStore` cannot express atomic/check/CAS, so the helper wraps
  the raw handle directly): keyspace `t:<caller-namespace>:forged:<toolName>`
  (one key part, matching the `store()` `t:<namespace>` convention). Full KV
  surface inside the scope — get/set/delete/list/getMany/atomic incl.
  `check()` with keys rewritten under the prefix — so versionstamp/CAS
  semantics are preserved by delegating to the real KV; `get`/`getMany`/
  `list` strip the prefix from returned keys so entries fed back into
  `check()` are not double-prefixed. List supports prefix and start/end
  selectors, limit/reverse/cursor (cursor delegates to the underlying
  iterator). `watch`/`enqueue` throw `Deno.Kv …() is unsupported in the
  forged sandbox`; `close` is a no-op so a tool cannot close the shared
  handle. Atomic `sum`/`min`/`max`/`mutate` delegate when the backend
  supports them and throw the same clear error when it does not (the
  memory and Turso backends have check/set/delete/commit only).
- `api.fetch` now goes through the same SSRF guard every other tool uses
  (`toolbox/web/fetch.ts` `httpFetch`: `guard()` + redirect re-guard,
  private-network blocking, non-HTTP refusal), with GET caching landing in
  the tool's own keyspace via a scoped namespace. The result is wrapped
  back into a `Response`, so forged code keeps the fetch-like surface.
  No guarded fetch was installed globally in toolCaps — this packet is
  forged-api only. Out of scope, named as follow-ups: `toolbox/peers.ts`
  `peer_rpc` and `engine/specific-endpoints.ts` raw-fetch paths.
- Function-surface hardening: every function on `api` (fetch, all kv
  methods, atomic builder methods, list-iterator methods, event) is a
  frozen null-prototype wrapper with an explicitly undefined `constructor`,
  and the `api` object itself is frozen with a null prototype — so
  `api.fetch.constructor("return Deno")()` and the `api.kv.*.constructor`
  equivalents throw instead of yielding `Deno`/`process`/`Function`.
- Speciation variants (`engine/speciation/dispatch.ts` `compiledFor`) and
  gauntlet probes (`engine/speciation/gauntlet.ts`, namespace
  `speciation-probe`) run through the same sandboxed api, scoped to the
  tool they belong to — a probe can never read or poison the live tool's
  state.
- Breaking change, intended: forged tools that relied on raw top-level
  keys now see empty scoped state. No migration — definitions are
  untouched, runtime state just starts fresh inside the scope.
- Known limitation (needs a real VM/worker sandbox, not this packet):
  `({}).constructor.constructor` inside forged code can still reach
  `Function`, as can `.constructor` on any exposed class instance (e.g.
  `api.signal`). Documented in the forge docs (`routes/pages.ts`) and here.
- `forge_tool` description (`engine/mesh/tools.ts`) and the `/forge-docs`
  copy table updated for the scoped kv / guarded fetch. `index.html`
  Forge-tab copy was left alone — it never promised raw kv/fetch.
- Tests: `tests/forged_sandbox_test.ts` (9 tests — per-tool persistence,
  cross-tool isolation, scope escape via list/get, SSRF refusals incl.
  302-to-private redirect, public fetch + scoped cache, atomic/CAS/
  getMany/list cursor, `.constructor` escape attempts, probe-vs-live
  scoping).

## 2026-12-10 — Code generation capacity: bigger budgets, rounds, and planner limits

- Dashboard automatic output cap 4096 → 32768 tokens and builder max tokens
  16384 → 32768 (`ui/config.js`); default tool rounds 16 → 32 (the
  validated maximum). Server `KONO_TOOL_ROUNDS` fallback 8 → 32 and the
  artifact output floor (`KONO_MAX_OUTPUT_TOKENS` default) 8192 → 16384.
- Actual tool-result budget (`KONO_TOOL_RESULT_BYTES`) 65536 → 262144 bytes
  per call (display caps unchanged), so large files/tools reach the model
  in fewer pages.
- Host/agent orchestration defaults (`host/support.ts` DEFAULT_LIMITS):
  maxRequestChars 96000 → 384000, maxMessageChars 24000 → 96000 (large
  instructions/code are no longer middle-elided at 24k), maxModelCalls
  10 → 24, maxChunks 8 → 16, maxChunkOutputChars 8000 → 32000.
- Planner (`host/decompose.ts`): goal context cap 4000 → 12000 chars,
  chunk prompt cap 600 → 2000 chars, and guidance now tells the planner
  to split large code generation one file/module per chunk with explicit
  interfaces and dependencies.
- Builder length-continuations 2 → 4 (`ui/chat-complete.js`), so a single
  Generate can emit roughly 5×32k tokens across continuations.

## 2026-12-10 — Semantic editor replaced by local adornments; editor loose ends finished

- The TypeScript-worker semantic inspector, global dock, and token bands are gone
  (`editor-semantic*`, `editor-analysis`, `editor-token`, `editor-worker` deleted;
  `editor-semantic.css` → `editor.css`). In their place: DOM-free scanners
  (`ui/editor-scan.js` — tokenize, bracket matching, context-aware word occurrences,
  safe numeric evaluation without `eval`), overlay adornments
  (`ui/editor-adorn.js` — caret line, indent guides, ruler, `Ln/Col` status readout;
  the line-number mirror moved here from `workspace-editor.js`), a local rules engine
  (`ui/editor-rules.js` — trailing whitespace, long lines, mixed/tab indentation,
  TODO markers, final newline, plus a bounded per-key `.editorconfig` subset), and
  smart actions (`ui/editor-actions.js` — extract-to-const at statement boundaries,
  toggle quotes, wrap try/catch, duplicate/move lines, smart paste).
- Follow-up fixes: extract-to-const refuses mid-expression selections and duplicate
  names; the actions menu closes correctly with Escape and arrow navigation;
  EditorConfig specificity is per key; the ruler preference `0 = off` always wins;
  zero-width findings render; preference toggles repaint immediately; the
  `editorStringAt` global wrapper no longer recurses into itself.
- `docs/editor.md` rewritten; browser editor checks now run via
  `deno task browser:editor` (`scripts/browser-editor.ts`).

## 2026-12-10 — Model ids come from the server, and no chat stream dies at 120 s

- **Specific endpoints: pick a model instead of guessing it.** The admin form's
  model field was free text, so operators of OpenAI-compatible endpoints had to
  know (or hunt for) exact provider model ids. *Load from server* now asks the
  router to call `GET <same base>/models` with the entered key and lists what
  came back. The browser never contacts the provider and the key is never
  returned: the new `POST /v1/admin/specific-endpoints/models` route reuses the
  advertisement-free admission validation (HTTPS, `KONO_SPECIFIC_ENDPOINT_HOSTS`,
  no credentials/query/port, private-address denial), requires `ADMIN_SECRET`,
  reads at most 256 KiB, and normalizes at most 500 ids from `{data:[{id}]}`,
  `{models:[…]}` or `{data:[string]}` shapes.
- Picking a reported id fills the still-editable model field; endpoints that
  report nothing leave manual entry in charge, and nothing is admitted until
  **Test & add** probes the triple. Provider bodies, keys, parser messages and
  redirect targets are never surfaced — failures stay generic. Loading routing
  no longer discards the typed key, which it did for the GET path.
- **Five-minute chat deadline floor.** The reported `stream exceeded overall
  deadline 120s` is not emitted by this checkout (mode deadlines default to 900000
  ms), so the remaining in-repo cause is a stale `120000` deployment or live
  override. Mode deadlines are now raised to a floor of 300000 ms
  (`KONO_CHAT_DEADLINE_FLOOR_MS`, adjustable up to 30 minutes) and the admin
  control's minimum is 300000, so no configuration can cut a stream off at two
  minutes. The floor is explicit and lowerable rather than silent, and it applies
  to every routing mode including the provisional auto-mode budget.
- Covered by `tests/specific_endpoints_test.ts` (URL derivation, validation,
  normalization, bounds, redirect/leak behaviour, admin gate, JSON-only,
  allowlist short-circuit) and `tests/specific_endpoint_presets_test.ts`
  (picker wiring, manual fallback, credential stays until submit, URL change
  clears foreign ids) plus `tests/chat_lifetime_test.ts` (default, floor,
  above-floor override, ceiling, invalid values, configurable floor).

## 2026-12-10 — Tool calls nest under the response that made them

- Chat painted `.md` (the answer) and `.tcalls` (the tool cards) as siblings, so
  every call was a full card at the same level as the answer and every result
  was expanded by default. The transcript read as a flat list of machine
  traffic instead of a conversation.
- Each assistant turn now renders one collapsed disclosure under its answer:
  `▸ 2 tool calls · fs_read, fs_write`. Opening it lists one collapsed row per
  call (name, round, status, duration, `failed`/`running` marker); opening a row
  shows the request and response as code blocks, with the diff preview and the
  round's assistant note inside the same body.
- Saved `role:"tool"` results are no longer separate cards: `renderThread` skips
  the ones a preceding assistant turn owns and paints them inside that turn.
  Unanswered calls still open themselves so the "send N results" flow stays one
  click away, and an orphaned tool message still renders on its own.
- Open/closed state is stored per message (`_m.tcOpen`, `_m.tcRows`) so a live
  repaint never collapses a row the reader opened. New preference
  `toolCallsExpanded` (default off); `toolOutputExpanded` now defaults off and
  means "open every call row inside the list"; `toolOutputChars: 0` hides
  request bodies too, since a write call carries the file text.
- The rendering moved to `ui/chat-render-tools.js` (loaded right after
  `ui/chat-render.js`) to stay under the 24 KB cohesive-file ceiling.
- Covered by `tests/chat_tool_display_test.ts`: nesting and order in the card
  markup, closed-by-default groups and rows, preference overrides, a reader's
  toggle surviving a repaint, pending calls opening for their result box, saved
  results feeding the request/response pair, escaping, and the output bounds.

## More informative workflow status — 2026-12-08

- Remove inherited editor overlay borders and size the line-number gutter from actual digit metrics, keeping numbers visible with custom fonts and larger text.

- Add an opt-in KV-backed workflow journal with explicit continuation, conservative interrupted-step reconciliation, and operator-controlled deletion. No background scheduler or exactly-once side-effect guarantee.

- Create and list pre-restore safety checkpoints, with explicit recovery from an unreadable partial workspace; restores remain non-atomic.
- Report Boost transport failures and skipped files accurately, refund interrupted model attempts, and surface no-valid-candidate outcomes.

- Source Boost is now explicitly initiated: the workspace button runs once on the selected or open file, and legacy continuous settings cannot schedule runs. The configured batch remains available in settings; candidates require review. Model requests use the chat inactivity timeout rather than the general total timeout. Live provider success has not been verified.
- Tightened the editor line-number gutter and refreshed shared light/dark surfaces, navigation, chat and workspace styling.

- Workflow snapshots now show scheduled running steps before each wave and report the age and uncertainty of old running records. Stale detection is advisory: it neither proves failure nor retries or modifies work.
- Cancellation observed after the final wave is recorded as cancelled rather than success. Status remains best-effort and in-request execution is not durable; side effects are not rolled back.

# Tool-usage improvement round — 2026-12-07

## 2026-12-07 — Tool usage: guard normalization, no silent drops, execute timeout cap, per-tool disable, spec drift test

- REPEATED_CALL guard normalization: the per-request call guard now treats
  repeats consistently across the dispatch paths, so a model that retries the
  exact call that already failed gets the escalated REPEATED_CALL error
  instead of a re-execution (or a different verdict depending on the path).
- No more silent drops past the batch cap: calls beyond the /v1/tools/execute
  batch cap are reported back to the caller instead of being silently
  discarded, so a model can see what did not run and retry it.
- Server-side timeout cap on POST /v1/tools/execute: a client-supplied
  timeout is clamped server-side, so one request cannot hold a worker
  indefinitely.
- Per-tool disable admin routes: an admin can disable a tool plane-wide
  without redeploying; disabled tools are hidden from the registry and
  refuse execution with a machine-readable error.
- OpenAPI drift test (tests/openapi_drift_test.ts): the static openapi.json
  is now diffed against the live registry and routes — $ref resolution,
  ToolSpec field shape and counts from GET /v1/tools, the flavor enum
  against the live wire projections, and the kono_rounds bounds/default
  against maxToolRounds(). The suite fails if a tool or route changes
  without a matching spec update.
- Docs correction: the builder-profile note in CHANGES.md said "tool rounds
  default to 24" — that was the builder-profile override, not the router
  default (util.ts maxToolRounds, openapi.json kono_rounds; since raised
  to a 32 default with a 128 ceiling).


## Configurable generation defaults and resilient workspace edits — 2026-12-07

- Centralized virtual model lanes and default model/temperature settings; browser defaults now mirror the server constants, with generation controls and resettable preferences in a redesigned Settings panel.
- Tool argument repair handles fenced and double-encoded JSON arrays/objects. `fs_patch` can merge unique high-confidence stale anchors, safely re-anchor shifted unified-diff hunks, and reports how each edit matched; ambiguous/conflicting edits still fail explicitly.

## Better AI workspace debugging and tests — 2026-12-07

- `app_debug` now returns the last 20 structured browser console entries (level, message, and source location) instead of only a log count, and includes the latest `app_test` pass/fail summary with explicit current/stale status. Current test failures make `ok` false and `next` recommends a rerun after the fix.
- `app_test` UI assertions can verify exact/present/absent HTML attributes, required CSS classes, and live `checked` / `disabled` state. The unit assertion API adds inclusive numeric comparisons, deep item containment, own-property checks, instance checks, finite-number and NaN matchers. Invalid assertion shapes fail before a browser job is queued.
- Updated the tool instructions, tester role, and example payloads so chat models can discover and use the richer assertions. Added server and UI regression coverage.

## Execution and orchestration modernization — 2026-12-07

- Tool execution now refuses pre-aborted work (including the signal-registration race), caps serialized and native arguments, normalizes hostile timeout/result budgets, and reports every over-limit batch call explicitly instead of silently dropping work.
- Tool batches are bounded to 8 concurrent executions and 32 calls, preserve response order, and retain serialization for tenant-stateful tools. Result serialization now distinguishes shared references from cycles, clips on UTF-8 byte boundaries while preserving valid JSON, and reports the emitted byte size accurately.
- Prototype-like model keys are treated as data in argument salvage, alias rewriting and result shaping. Host phase deadlines now fit the overall request budget, report retention has a finite ceiling, and chat setup’s text/tool projections are split into focused helpers.
- OpenAPI now documents the public storage-status route. Added regression coverage for cancellation, input/output caps, serialization, concurrency ordering, stateful serialization, bounded context and report/budget bounds.

## Repository code intelligence is available to agents — 2026-12-07

- **Eleven local code tools**: exposed `code_overview`, `code_feature`, `code_file`, `code_query`, `code_symbol`, `code_routes`, `code_split_plan`, `code_dependencies`, `code_tests`, `code_audit`, and `code_cycles` to the router's chat tool plane, backed by the repository's existing AST/embedding index. Outputs stay within 4 KiB and carry `stale` plus the index fingerprint. Fresh caches are reused after hashing current source bytes and derived OpenAPI input; stale/missing caches use a live build, and vector hashes reject corrupt or interleaved cache generations. Cached overview commit metadata is refreshed from the current checkout.
- **Access is intentional**: tools are included in auto selection and class-preserved core, and granted only to builder/debugger/reviewer/tester team roles. Researcher access stays read-only and repository-blind.
- **Acceptance coverage**: tests assert the known `buildModelList` symbol location, `/v1/models` → `routes/catalog.ts:32` plus its implementation location, response budgets, cache freshness/corruption handling, registration and role reachability.
- **Check task**: scope `deno task check` to TypeScript tests; the optional browser harness is `.mjs` and has an intentionally external `playwright-core` dependency.
- **Verification**: `deno task check` and `deno task index:check` pass. Protocol (17/17), stall (24/24), host-routing (12/12) pass; code-index suite is 11/12 because `routes/chat/setup.ts` is 24,316 B against its 24,000 B architecture limit. Full suite: 250 passed, 4 failed, 20 ignored. Other observed failures: offline compiler fixture expects a JSON plan but gets `ok`; OpenAPI omits `GET /v1/storage/status`; a tool-plane test expects `kono_preamble:false` to suppress the standing policy.

## Workspace diagnostics reach the AI fix loop — 2026-12-07

- **Warnings are now actionable**: the workspace console, Fix with AI, toolkit, and bounded auto-fix include static and runtime warnings, including TypeScript type diagnostics. The fix prompt carries file excerpts and explicitly says to fix real issues or explain server-only/external warnings; unchanged warning sets remain deduplicated and retry count stays bounded.
- **Build feedback**: `app_debug` now counts warnings and says when they remain; the build gate includes warning details and grants one warning-review round, then records unresolved warnings without blocking forever.
- **Resource-load diagnosis**: absolute workspace resource paths (for example `/src/main.ts`) map back to the source file; runtime failure details include source imports so nested CDN/module failures are more actionable.
- **Runner calls clarified**: dashboard `fs_list` refreshes and admin-only `app_runner` long-polls are background workspace UI traffic, not direct model tool calls.
- **Verification**: workspace auto-fix UI suite 12/12 through Node/JSDOM; direct runtime smoke checks passed for warning-aware `app_debug`, gate output, and resource-import excerpts. Deno server integration tests were not run in this sandbox.

## Workspace safety and verifiable task planning — 2026-12-07

- **Workspace checkpoints (`ws_checkpoint`, `ws_restore`)**: tenant-scoped byte snapshots for text/binary files, seven-day TTL, newest-five retention and integrity hashes. Restore requires a fresh `fs_list.sig`, refuses stale workspaces, validates the full snapshot before mutation, and reports old/new signatures. The final KV remove/write sequence is not atomic; concurrent writers or storage failures can still leave a partial restore.
- **Acceptance evidence**: task steps may declare acceptance criteria; marking them done requires a non-empty evidence record for every exact criterion. `agent_team` settlement applies the same gate against the agent report's structured checks and leaves unmet steps blocked. Evidence is caller-supplied and recorded, not independently executed or proven by the task board.
- **Dependency-aware task readiness**: tasks can depend on existing tasks; cycles/self-links are rejected, unfinished prerequisites block completion and are shown as `blocked_by`; `task list` selects the next dependency-ready step. This orders plans but does not schedule agent teams automatically.
- **Verification**: added toolbox tests for checkpoint/restore, signature conflicts, binary content, dependency cycles and evidence gating. Deno is unavailable in this sandbox, so these new Deno tests remain unrun here.

## Tool-first policy and reasoning boundary — 2026-12-07

- **Removed the impossible ordering conflict**: the execution contract now records concise task-board items before execution and keeps the plan out of the response preamble. Multi-step work then calls `agent_team`; one-step work acts directly. The former rule demanded both a first tool call and first visible plan, causing models to spend time debating sequence instead of acting.
- **Stopped exposing workspace-task deliberation**: tool-enabled artifact requests require an initial router tool call when the caller did not specify `tool_choice` (then restore the normal choice), default unspecified reasoning effort to `low`, and no longer stream or return `reasoning_content` to the client. Reasoning-only upstream completions are rejected in buffered mode and retried in streaming mode; they are never promoted to assistant answer text or replayed as assistant content. Other reasoning traces retain prior behavior.
- **Added regression coverage** for the shorter execution contract, hidden workspace reasoning, task-board/delegation ordering and the existing deliberation stall recovery.
- **Limit**: if all configured upstream endpoints are unavailable, no code in the router can complete the requested work. The router now returns its existing degraded status without displaying or saving the model's private deliberation.

## Ultra-modern agent and sub-agent runtime — 2026-12-07

- **Capability-scoped sub-agents (`toolbox/team.ts`, `engine/mesh/subagent.ts`)**: each team role now declares a fixed tool set through `kono_tools`, and declaration is the permission — the tool plane refuses a call to an undeclared name, so a `reviewer` or `researcher` has no write tool to misuse, a `tester` keeps `app_test`, and a `builder`/`debugger` keeps the full `fs_*` set. Unknown roles fall back to the builder set, and every declared name is proven to be a real builtin by test.
- **Per-role lanes**: builder/debugger/tester default to `free:code`, reviewer to `free:smart`, researcher to `free:fast`; an explicit `model` on an agent still wins.
- **Machine-readable agent reports**: every role prompt carries a `REPORT_CONTRACT` ending in a fenced ```report block (`files`, `checks`, `open`, `done`). `parseAgentReport` reads that block (fenced JSON or a bare trailing object, capped lists, never prose) and returns it on `SubagentResult.report`, so the parent integrates structured facts instead of parsing paragraphs.
- **Self-verification**: `agent_team` gains `verify` (default true) — a builder team without a reviewer gets an automatic reviewer pass, briefed from the builders' own reported files, checks and open items, and the verdict comes back on the team result as `verification`.
- **The plan survives the turn**: `task` is now the durable plan surface (the preamble and policy tell the agent to write each step with `task add` and advance it with `task update`), and `agent_team` accepts `task_id` per agent — each bound step is settled to `done` or `blocked` from that agent's report, with the checks or failure recorded in its notes.
- **Isolation and budgets per agent**: every agent gets its own 300 s wall clock combined with the caller's abort signal, and start/end events (`agent_team.agent`) so a trace shows each agent separately; teams still cannot nest (`agent_team` is filtered out at depth ≥ 1).
- **Verification**: `tests/execution_protocol_test.ts` is now 17 tests, adding role capability scoping, builtin-name validity, per-role lanes, report parsing (fenced/json/bare/prose/capped), the reviewer brief, and the tool's `verify` + `task_id` schema. `tests/stall_test.ts` 24/24 and `tests/host_routing_test.ts` 12/12 still pass under `node --experimental-strip-types`; `hono`-dependent suites remain unverified in this sandbox.

## The agent decides the workspace once, plans, and delegates — 2026-12-07

- **Execution protocol (`engine/request-policy.ts`)**: the standing policy now opens with X1–X6 at highest precedence for any request that touches files, code or more than one step. Using the workspace is stated as already decided — no asking, weighing, hedging or explaining whether to use it, no announcing file writes, no restating the request; the first move is a tool call. The first output is a numbered plan (one line per step, twelve words or fewer), executed in the same reply, and two or more independent steps are assigned through `agent_team` in that same reply with one self-contained task per agent; only a single-step job is done directly with `fs_*` tools. Budget: at most one preamble line, a plan no longer than the steps it lists, stop at the acceptance check.
- **Retired the scaffolding that caused the long preambles**: rule 11 no longer demands part-count/unit/resume-point announcements, rule 13 no longer demands a provenance line, rule 14 no longer demands a Δ opener, and rule 20 only states a done-criterion when it is not already visible in the plan or the checks. The notation rules (C, T, F, U, A, V, Δ) still bind technical claims; X6 says explicitly that they never license process narration. Rule numbering, rule 44 and the memory-first instruction are unchanged.
- **Tool preamble (`tool-plane/projections.ts`)**: new `PLAN_DISCIPLINE` precedes `WORKSPACE_DISCIPLINE`; the workspace is described as "a fixed convention, never a decision to debate or narrate"; `TEAM_DISCIPLINE` makes delegation the default rather than a judgement call ("the reply after the plan is an `agent_team` call"); `NO_NARRATION` now also forbids opening with wonderings about whether the workspace or a tool is the right move. The mechanics of using the workspace (read first, `fs_patch` with the exact `old` plus `expect_sha256`, `ws_check`/`app_debug`, `app_test`) are unchanged.
- **Deliberation is a stall (`engine/stall/*`)**: new `deliberation` stall kind. When an answer's closing lines debate whether to use the workspace, ask whether to write files, or describe writes it has not made — and the closing lines are about the working surface (workspace/files/fs_*/agent_team/tools/plan) — the router treats it as a pause, spends the bounded round, forces `tool_choice: required`, and sends a nudge that settles the question ("using the workspace is not a question… call the fs_* tools or agent_team now"). Finished answers and genuine which-file questions do not fire.
- **Verification**: `tests/execution_protocol_test.ts` (11 tests) locks the policy sections, the retired scaffolding, the preamble order, `agent_team` reachability, the four deliberation shapes (stall + forced tool choice + nudge), and three non-firing controls. `tests/stall_test.ts` 24/24 and `tests/host_routing_test.ts` 12/12 pass unchanged under `node --experimental-strip-types`. `tests/tool_plane_test.ts` and `tests/dispatch_test.ts` need the `hono` package and remain unverified in this sandbox.

## Research-grade observability visualizations — 2026-12-05

- **Zero-dependency scientific plot engine (`ui/viz*.js` + `ui/viz.css`)**: custom SVG + Canvas2D primitives (no CDN) with gamut-mapped OkLCh color scales (Okabe–Ito categorical, viridis-family sequential, blue↔vermillion diverging), linear/log/symlog axes with minor ticks, snapped crosshair readouts, viewport-clamped tooltips, CSV export, 2× PNG export, collapsible accessible data tables, `ResizeObserver` reflow, and automatic repaint on `data-theme` changes. Numerical kernels include Acklam+Halley normal quantiles, log-normal predictive densities/survival, Lanczos + Lentz regularized incomplete Beta with safeguarded Newton–bisection quantiles, Wilson score intervals, and Fritsch–Carlson overshoot-free monotone splines.
- **New Learning view (`#v-learning`)**: task-class filter rescored server-side (`GET /v1/learning?task_class=…`), cumulative pseudo-regret with fitted `a·t^β` exponent (linear / log–log) against `O(√t)` and `O(t)` references, reliability diagram with 90% Wilson CIs, marginal histogram, exact ECE & Brier score, pooled/per-class strategy-arm Beta densities + 90% credible intervals, doubly robust (AIPW) vs IPS counterfactual policy-value forest with influence-function 95% CLT SEs and Kish ESS, model×class posterior forest (click to route Chat to a model), class×arm contextual heatmap, 100% traffic-share bars, compute-escalation Δreward-per-extra-token frontier (click to open trace), propensity-logged decision table, and lesson ledger.
- **Lanes**: Kalman log-normal TTFT density / survival / CDF with 90% predictive bands, quantile ruler, adjustable first-token SLO slider, and the router's exact ASCK `hedgePlan` survival-based hedge trigger + p99.9 kill thresholds; latency×reliability / latency×IQ Pareto frontiers; cross-lane p50→p95 dumbbell.
- **Traces**: zoomable temporal icicle **flamegraph** with exact union-clipped self-time hotspot coloring, critical-path underlines, breadcrumbs, and a self-time span inspector; **latency** tab with per-trace and cross-trace e2e log-binned histograms and cross-trace span-kind p50→p95 distributions; waterfall gains critical-path badges and a critical-path-only filter.
- **Tools & Ops**: Tools Dashboard adds a fleet competence × p95 Pareto frontier; a new **Evolution** tab renders the tool-variant lineage DAG (pan/zoom, operator-colored edges, champion rings) with variant inspector/source, gauntlet-explained promote, retire, pin/unpin, and manual evolve-cycle actions, variant Pareto, operator yield forest, and recent evolution cycles. Ops renders a log-time probe TTFT dot strip with canary-failure rings.
- **Verification**: `tests/viz_contract_test.ts` (7 tests) validates statistical kernels against closed forms, exact parity with `math/stats.ts hedgePlan`, union-clipped flamegraph self-time, off-policy SE/ESS identities, and ≤24 KiB slice wiring. Full Deno suite: 225 passed / 8 ignored (only the pre-existing offline `compiler_test.ts` fixture failure); `request_policy_test.ts` 8/8, `stall_test.ts` 24/24, 29-check jsdom boot/interaction/theme harness, and live HTTP boot smoke all pass.

## Agentic code index + zero-cycle modular split — 2026-12-05

- **Code index & local embeddings engine (`code-index/`)**: `deno task index` parses every TS/JS module and classic UI script with the TypeScript AST (exact UTF-8 byte spans across emojis/non-ASCII source), resolves re-export barrels, HTTP route → handler edges (including named handlers registered inside `register*()` functions), classic-script global load-order hazards, Tarjan runtime SCCs, unused imports, and 24 feature hubs linking files ↔ symbols ↔ routes ↔ tests. `CODE_INDEX.md` is generated for humans and `deno task index:check` fails CI if it goes stale; the fingerprint hashes both source files and the indexer rules themselves.
- **Budgeted agent CLI & MCP tools**: `deno task idx overview|features|feature <id>|query "<q>" [--source]|symbol <file#name>|file <path>|routes|cycles|split-plan` and `deno task idx mcp` (11 tools: `code_overview`, `code_query`, `code_feature`, `code_symbol`, `code_file`, `code_routes`, `code_split_plan`, `code_dependencies`, `code_tests`, `code_audit`, `code_cycles`) return UTF-8-safe ≤4 KB briefs (text and `--json`) with exact `file:line` spans. Hybrid local search needs zero network/keys: field-capped 512-d feature hashing with suffix/agent-noun stemming + 1-hop call-graph smoothing, Okapi BM25 over matching lexical terms, feature-hub and route-ownership priors, top-score-normalized MMR diversification, and a gitignored `.code-index/` Int8 cache (`QUANT_SCALE = 127`, clip-free for unit vectors).
- **UI monoliths → 51 ordered classic scripts**: `workspace-kit.js` (102.0 KB), `workspace.js` (98.8 KB), `chat.js` (54.5 KB), `tools.js` (46.6 KB), `studio.js` (45.1 KB), `core.js` (34.1 KB), `library.js` (26.2 KB), `ui2.js` (25.6 KB), `community.js` (18.4 KB) and `catalog.js` (17.6 KB) split at section seams into 51 scripts loaded in dependency order in `index.html` (largest now 20.9 KB, 0 TDZ hazards; `wspKit` hooks registered before listeners attach). All existing import/test contracts and `wspKit` markers are preserved.
- **Server monoliths → cohesive stage modules (all ≤ 22.7 KB, well under the 80 KB Val Town cap)**: `routes/chat.ts` (67.2 KB) becomes a 3.2 KB orchestrator over `routes/chat/{state,idle,setup,buffered,stream}.ts`; `tools.ts`, `learning.ts`, `tools-schema.ts`, `math.ts`, `engine/{dispatch,mesh,providers,speciation,stall}.ts`, `routes/{agent-protocols,agent-run,chat-dispatch}.ts`, `toolbox/{compute,web,files,check,memory,testing}.ts` and `host/execute.ts` split into `dir/part.ts` modules behind barrels that re-export the identical public API (`toolbox/compute` further splits one file per tool spec).
- **Zero runtime import cycles**: `types.ts`, `constants.ts`, `hydrate.ts`, `catalog-sync.ts`, the `services.json` loader in `engine/registry.ts`, and `engine/providers/catalog-rows.ts` become acyclic leaf modules, collapsing the 19-module `main ↔ mesh ↔ providers ↔ sync` runtime SCC to **0 cycles** and fixing cold-boot TDZ risk during `hydrateForgedTools(true)`. `main.ts` is now 5.8 KB of app assembly with full backward-compatible re-exports.
- **Verification**: `tests/code_index_test.ts` (9 tests) locks in index coverage, UTF-8 spans, 0 cycles / 0 UI hazards / ≤24 KB modules, feature→symbol→route→test links, top-5 retrieval precision on 6 repo questions, Int8 quantize round-trip, ≤4 KB CLI/MCP/`--json` budgets, zero unused imports, and `index:check` staleness. Full Deno suite: 218 passed / 8 ignored / only the pre-existing offline `compiler_test.ts` plan fixture failure; `request_policy_test.ts` 8/8, `stall_test.ts` 24/24, jsdom UI harness 14/14, HTTP smoke serves all 51 UI bundles.

## Raw HTTP headers and HTML pages can no longer leak into chat — 2026-12-05

- Upstream `200 text/html` / `application/xhtml+xml` responses (proxy login pages, WAF challenges, SPA fallbacks) are rejected in `openUpstream` before the TTFT race can commit them. `detectWireBlob` also catches raw `HTTP/1.x`/`HTTP/2` status-and-header wire dumps, transport header blocks, and unfenced HTML documents/pages (`<!doctype>` + markup, `<html>`, `<head>`, `<body>`, head-only proxy pages) even when mislabeled `text/plain` or `application/json` or delivered inside SSE deltas.
- The guard runs before head commit, across the streaming tail (holding an ambiguous trailing `<!DOCTYPE html>` / partial document tag for one chunk so split-chunk pages are cut before any tag reaches the client), and at `collectUpstream`. Legitimate plain-text upstreams, short answers, inline `<header>` mentions, single-tag answers (`<!DOCTYPE html>`, `<meta charset="utf-8">`), two-header request examples (`Authorization:` + `Content-Type:`), 4-space indented code, and fenced ```html blocks still pass byte-for-byte and still feed Workspace Studio harvesting and Run in Sandbox.
- `UPSTREAM_ERR`, degraded notices (`degradationMessage`), SSE `{error}` frames, and strict 502s pass through `sanitizeUpstreamError`, which preserves machine prefixes (`UPSTREAM_ERR:`, `HTTP_...`, `POISON_...`) while stripping embedded HTML tags and raw HTTP header dumps.
- Dashboard: `renderMd` now escapes unfenced HTML tokens in `marked` (matching the offline fallback) and DOMPurify additionally forbids `style`/`title`/`head`/`meta`/`form`/`iframe`/etc., so a user paste or stray fragment can never mount live `<style>` rules, `<header>`/`<h1>` chrome, or dead `<form>` controls inside chat bubbles. Fenced code blocks are untouched.
- Degraded replies (`X-Kono-Degraded: 1` / `kono.degraded: true`) are treated as status-only in Chat, Parallel mode, Architect, Plugins SDK, and the inline field assistant: the `[kono-router] No upstream model endpoint…` notice is no longer painted as an assistant answer, saved into history, or replayed to models on later turns — the empty placeholder is dropped while its status card keeps a working Retry button, and `wireHistory` also excludes older saved `[kono-router] No upstream model endpoint…` turns from outgoing model context without deleting stored/exported history. HTML responses on raw streams and raw HTTP headers from custom Router URLs are rejected with clean error footers, clearing any accumulated wire text before painting.

## Docked drawers, full-size views, and predictable brand navigation — 2026-12-05

- Tools Integration, Project & Sync, and App Builder drawers no longer render as `<dialog class="sheet">`: browser dialog centering and the global `dialog` width rule had shrunk them into centered boxes on desktop and rounded/clipped them on mobile. All class-toggled sheets are now modal `<section role="dialog">` surfaces pinned edge-to-edge on phones, proportioned bottom sheets on desktop, and truly full-viewport for App Builder; App Sandbox becomes a non-draggable full-screen sheet at ≤860px.
- The header N v6 brand button now routes through the app on primary click (no duplicate `#chat` history entries): from any view it opens Chat; from an immersive mobile Studio tab it returns to the Agent chat; already on Chat it scrolls the thread to the top (or focuses the composer at the top on pointer devices). Modified/middle clicks still open `#chat` natively, and `aria-current="page"` reflects when Chat is active.
- Drawers and Settings move focus inside on open, trap Tab, restore focus to their trigger on close, and close on Escape even when an input or textarea has focus. ARIA tablists (top nav, Tools, Community) support arrow/Home/End keys with roving tabindex.
- Tools view merges its duplicate tab panels into one `tabpanel` per tab, removes the nested `<main>` landmark, switches from Dashboard to Tools when a registry row is clicked, and scrolls the workbench into view when picking a tool on a phone. Community chat gains a scoped mobile Channels drawer (previously unreachable at ≤860px) and updates the composer placeholder on room switch; narrow grids no longer overflow small phones.
- Settings' Changelog dialog now fetches `/CHANGES.md` from a public route (checking HTTP status instead of rendering a 404 body) and drops the vertical slide animation and bottom-sheet drag handle from the desktop right-hand Settings panel.

## Unreachable Router URL no longer breaks the dashboard — 2026-12-04

- A saved Router URL that dies at the network level (stale host, wrong scheme, mixed content) no longer wedges every dashboard request with the browser's bare "Failed to fetch": the first network-level failure remembers the URL and finishes the request against the origin serving the page, with a toast naming both hosts. The fallback is keyed by the URL string, so editing it in Connection settings re-arms the original target.
- Network failures now surface as `Cannot reach <origin> (<cause>) — check the Router URL in settings or that the server is running.` instead of the bare browser message — in chat bubbles (via the existing error path), toasts, the Inspector and the connection dialog.
- Connection settings' save test probes the configured URL as-is (strict, no fallback), so a dead URL fails the test with the message above and a red indicator instead of silently passing; saving a URL that answers disarms any fallback. The connection indicator always shows the host actually in use.
- Direct fetches outside `req()` (conversation save, live trace tail, plugin `base()`) use the same resolved base, so they follow the fallback too. Verified in a real browser: dead URL → send succeeds with no error bubble, fallback toast fires, strict save fails red; fixed URL → save passes, no further requests hit the dead host.

## Request sizes and workspace polling — 2026-12-04

- Allow up to 5 MB for chat, tool execution and conversation requests (other routes retain the 512 KiB limit); 413 responses now explain how to reduce request size. Upstream providers can still impose their own limits.
- Store conversations in versioned KV-safe chunks with atomic manifest swaps and backwards-compatible reads, so larger saves work with Deno KV as well as the external store. Older autosaves cannot overwrite newer ones.
- Stop idle workspace `fs_list` polling; refresh on edits/tool rounds and poll only while streaming in a visible workspace. Coalesce overlapping refreshes and retain a trailing refresh for writes in flight.

# Speed: forged-tool hydration no longer blocks requests — 2026-11-12

## 2026-11-12 — KV storage optimization: packed catalog rows, lazy model rows

- mesh_discovery_meta_v5_2 (one row per provider holding a single timestamp), kono_images (one row per provider) and the per-model seed rows are replaced by ONE packed row per provider under mesh_catalog_v1: { at, models: [{id, context}], images }. A warm restart rebuilds the whole L1 catalog from ~102 rows with no network.
- Catalog sync no longer writes a KV row per discovered model. seedVirtualRecords seeds L1 only (VIRTUAL_TUPLES in state.ts, carried across refreshL1Cache cycles); a mesh_models_v5_2 row is created lazily by the first real observation via atomicUpdateModelOrCreate (recordTupleSuccess / recordTupleFailure / learnToolVerdict). Sync also stops rewriting every record each cycle.
- One-time migration runs inside the catalog sync: legacy providers get their packed row built from existing records (meta timestamps and image lists folded in), then UNTOUCHED seed rows (isUntouchedSeed: no successes, failures, probes, errors, cooldowns or tool stats — priors are deterministic from the model id) are deleted in batches. Telemetry-bearing rows are never touched. Verified against a real KV: 3 legacy rows + meta + images → 1 catalog row + the 1 telemetry row; a first success then created exactly one new row.
- Net effect on the live store: ~4,806 model rows + ~204 meta/image rows collapse to ~102 catalog rows plus one row per tuple that has actually been used.


## 2026-11-12 — Rebrand: NOKEY → KONO across the whole tree

- Every NOKEY/Nokey/nokey identifier, string, env var, body parameter, header, KV prefix and doc reference is now KONO/Kono/kono (394 substitutions, 49 files) — including the engine banner (kono-sovereign-v6-asck2-toolbox), the chat response envelope key (kono), NokeyPlugins → KonoPlugins, and NOKEY_* env vars → KONO_*.
- Dead defaults now point at the live deployment: the settings placeholder, the OpenAPI server URL and the dashboard's file:// ORIGIN fallback use https://kono-router.onrender.com instead of the retired Deno Deploy host.
- Back-compat is deliberate, not accidental: KONO_* env getters fall back to the NOKEY_* names; the chat route aliases legacy nokey_* body fields onto kono_*; x-kono-session/-depth/-tools reads fall back to the x-nokey-* headers. Dashboard localStorage was already nk.-prefixed and is untouched, so saved settings survive.


## 2026-11-12 — Dashboard polling fix: long-poll runner, quiet watch, clean telemetry

Live-log report: the dashboard was POSTing /v1/tools/execute every ~1.7 s forever (app_runner takes + fs_list refreshes), flooding the request log and tool telemetry. Three fixes:
- app_runner take now long-polls: new wait_ms parameter (≤25 s) holds server-side, re-checking the job queue every 750 ms, and returns the moment a job appears (tool timeout raised 6 s → 30 s to fit). The dashboard takes with wait_ms 20000 and re-takes ~4 s after an empty hold — idle polling drops from ~40 calls/min to ~2/min, and a queued job still wakes the held call within a second.
- The workspace watch (fs_list) keeps its 2.5 s cadence only while a reply streams; idle it refreshes every 12 s and never while the tab is hidden.
- app_runner executions no longer record skill telemetry in runTracedTool — it is internal housekeeping, not a model-chosen tool, and its polls were drowning the signal the router learns from.
- Tests: build_loop suite 6/0 incl. a long-poll round-trip (job queued mid-wait is handed out; empty wait returns null after ~wait_ms).


## 2026-11-12 — Functionality pass: smarter tool use + bench-reset retry

- Per-request call guard (routes/chat-dispatch.ts): an exact repeat of a call that already failed — with no successful stateful call since — is no longer re-executed; the model gets an escalated REPEATED_CALL error. Successful calls to `deterministic` tools replay their first result until a stateful call changes the world; identical calls in one round execute once. The third failure of a tool in a request appends a router note with its measured top failure mode. Replays/blocked repeats never double-count skill telemetry.
- INVALID_ARGUMENTS feedback now includes `already_auto_fixed` — the repairs the ladder already applied — so the model's next attempt targets what is actually still wrong.
- Tool-verdict lessons wired: invalid verdicts (undeclared tool / schema damage) now write the learning-loop lessons whose correction texts existed but could never be written; the lesson injector can finally surface tool discipline per task class.
- Intent-shaped tool exposure: a bare `tools:"auto"` request now ships the subset its task class can use (chat/qa/math/json/etc.) instead of all ~30 schemas (~7.5K tokens) on every attempt; forged tools always ride along; explicit lists, "all", and builder requests are untouched; the `tool` class also gains router_catalog/router_capabilities.
- Speciation `specialize` operator implemented: when sampled arg-key patterns (≥20 samples, ≥2 shapes) show a dominant shape (≥50%), the mutator builds a fast-path variant for that shape under the same probe gauntlet; one specialize variant per lineage at a time.
- Bench-reset retry (routes/chat.ts + engine/learning.ts): when dispatch dies on a rate-limit wall (every endpoint 429'd onto the bench), the router now lifts every bench (tuple cooldowns + provider breakers via resetBenchedEndpoints), waits, and re-runs the full tier race — up to 10 retries at 1s, 5s, then doubling to a 60s cap. Non-429 failures with nothing benched still throw immediately; the client abort cancels the wait.
- Tests: 177 passed / 0 failed (call guard, specialize eligibility, autoToolsForClass, resetBenchedEndpoints).


`hydrateForgedTools` was the last hydrator still returning its refresh
promise to callers when the TTL expired — and the chat route awaits it on
every request. Every ~30 s, one chat request therefore waited out a full
`kv.list` rescan of every forged tool, code bodies included (measured
locally: 200 tools × 8 KiB bodies ≈ 1.6 MB scanned, 4–13 ms against a
local store; against the external Turso store that same scan is a network
transfer sitting in the request path). It now uses the house
stale-while-revalidate shape, exactly like `hydrateToolSkills` and
`hydrateLearning`: a warm isolate serves instantly and refreshes in the
background; only a cold isolate (or an explicit force, e.g. boot) pays
the scan. `hydrateSpeciation` follows the same pattern. Benchmarked the
rest of the hot path before touching it: candidate ranking is ~1 ms per
call warm (49 ms only on the very first cold call), tool-skill hydration
~3 ms — neither needed work.

# Tool Speciation P1 + <|tool_call> dialect lift — 2026-11-12

**Tool Speciation (P1)** — forged tools are now populations, not singletons
(spec: tool-speciation-spec.md). New `engine/speciation.ts`: every forged
tool gets a lineage (generation-0 snapshot of the champion on first touch;
re-forges join as manual variants instead of erasing history). Challengers
enter only through a probe gauntlet whose assertions check effects
(`result_includes`, `result_path`, `max_ms`), take a canary slice of live
traffic (champion keeps a configurable floor, default 70%; the rest is
Thompson-split), and are scored on their own Bayesian skill records
(`mesh_variant_skills_v1` — a separate store, so canonical tool totals
never double-count). Promotion requires ≥30 calls, a strictly better
Wilson floor than the champion, and no >25% p95 regression; the deposed
champion stays on as a canary. Operators: `rewrite` (a mutator model aimed
at the parent's measured error codes), `param` (timeout follows measured
p95), `harden` (retry/clamp shell, pure template). An hourly
`tool-evolution` cron (plus an on-demand admin route) runs the cycle with
a bounded budget; admin tools never speciate; kill switches are per-tool
pin, per-tool disable, and `KONO_SPECIATION=off`. Admin surface:
`GET /v1/tools/speciation`, `GET /v1/tools/:name/lineage`,
`POST …/evolve`, `…/variants/:id/promote|retire`, `…/pin` (+ OpenAPI), and
a non-admin `tool_lineage` meta-tool so models can inspect a population
before re-forging. First live cycle behaved as designed: the mutator's
rewrite failed the syntax gate and was held in shadow with the reason
recorded; the champion never blinked. Deferred to P2: `compose` (needs an
`api.invoke` capability forged code does not have yet) and `specialize`
(the dispatch wrapper now samples arg-key shapes into the lineage as its
fuel). Tests: tests/speciation_test.ts (5).

**Text tool-call lifter: the `<|tool_call>` dialect** — a model's
`fs_patch` call leaked into chat prose verbatim because the lifter knew
the XML and JSON dialects but not this one:
`<|tool_call>call:NAME{…}` with strings delimited by `<|"|>` instead of
quotes. `tools-text.ts` now extracts that dialect first (brace-matching
that is string-delimiter-aware, segments re-quoted and passed through the
existing JSON repair normaliser, so truncated blobs still lift), blanks
the spans, and runs the existing dialects over the remainder; the opener
also joins `TEXT_CALL_OPENERS`, so streaming holds the content back
instead of flashing raw markup. Regression tests carry the leaked
payload's exact shape, including braces inside string content.

# Dependency resolution hardened: nodeModulesDir auto — 2026-11-12

`deno.json` now sets `"nodeModulesDir": "auto"`, and the Dockerfile
builds with `deno install` instead of `deno cache`. Before this, any
environment where a foreign `node_modules` existed (an `npm install`
on a dev machine, an uploaded folder, a build context that carried
one in) made Deno resolve npm packages from that directory and die
with "Could not find a matching package for 'npm:hono@…'". With
auto, Deno manages the directory itself and auto-installs what's
missing. Verified in a hostile fixture — a bogus npm-style
node_modules and a cold cache — the server installs its real
dependencies and boots; the full suite stays green.

# External KV store: state survives disk-less hosts — 2026-11-12

The router's state no longer has to live in Deno KV. `kv-store.ts`
implements the exact store surface `state.ts` exposes
(get/getMany/set/delete/list/atomic) against a hosted libSQL database
(Turso), selected when `TURSO_DATABASE_URL` (or `KONO_TURSO_URL`) is
set, with `TURSO_AUTH_TOKEN` / `KONO_TURSO_TOKEN` for the token. With
no external URL configured, selection is unchanged: Deno KV where it
exists, the volatile in-memory fallback elsewhere. A
configured-but-unreachable external store logs an error at boot and
falls through to those local stores rather than pretending.

Mapping: one table, `kono_kv(k, kj, v, ver, exp)` — an
order-preserving key encoding as the primary key (prefix list = an
indexed range scan), the JSON key and value beside it, a per-row
version counter standing in for Deno's versionstamp (atomic `check()`
compares it inside a write transaction; multi-key commits apply all
or nothing), and an expiry timestamp for TTLs (expired rows read as
absent, like the memory fallback). All callers are untouched — the
swap happens behind the single `kv` export.

Why: free container/serverless hosts give the process no durable
disk, so Deno KV either doesn't exist there or evaporates with the
container. With state external, the same build runs on any Deno host,
and conversations, forged tools, workspace files and learning state
survive restarts and host moves. Turso's free plan (no credit card:
100 databases, 5 GB, 500M row reads / 10M row writes a month) covers
this router's durable state at personal scale with orders of
magnitude to spare; row reads are indexed point/range lookups, never
table scans.

Verified: `tests/kv_store_test.ts` exercises the contract against a
real libSQL server (CAS match/stale/absent, multi-key atomicity, TTL
expiry, prefix order/limit/reverse/isolation, getMany ordering) — it
self-skips unless `KONO_TEST_TURSO_URL` points at a server
(`turso dev` locally). Also verified end-to-end against a real Turso
cloud database (`kono`, aws-us-east-1): boot, conversation write and
read-back, then a full process restart with the conversation still
served from the cloud store. All operations retry transient transport
failures with backoff — safe because reads are reads, set is an
upsert, and a commit whose response was lost re-checks and reports
{ ok: false } if its first attempt landed. Setup: create a Turso
database, set the two env vars on the host, boot. Nothing else
changes.

# Builder profile + component split — 2026-11-11

App Builder requests (`kono_builder: true`) now run a deterministic,
quality-first profile instead of the chat lottery: strategy-arm
(Thompson) selection is skipped entirely — no variant prompt, no
temperature delta, the request temperature reaches the upstream as
sent; tier-1 ranking is deterministic (posterior means, no UCB/Gumbel
noise) and verified-only; the winning tuple is moved to the head of
every later dispatch in the request; the build gate is forced on
(budget 10) even if the client disabled it; tool rounds default to 32
(the builder profile sets 24 when the client sends no
`kono_rounds`);
and builder implies the tool plane (`tools: "auto"`) when the client
sent none, so the fs_*-first preamble always applies.

The dashboard's Generate flow now builds in phases — spec to
`.appbuilder/spec.md`, implement with fs_write/fs_patch into the
workspace, verify with app_debug/app_test — includes the selected
technology's starter template in the prompt, sends an explicit
16384-token budget at temperature 0.2 on a fresh context, and
auto-continues (up to 2×) when a reply is cut off at the length limit.

The codebase is split into components for piecemeal editing: the
dashboard is an 86 KB shell plus `ui/*.js` / `ui/dashboard.css` served
from `/ui/<file>`; `tools-schema.ts` (schema engine) left `tools.ts`;
`engine/{capabilities,registry,ranking}.ts` left `engine/providers.ts`;
`routes/{chat-learning,chat-dispatch}.ts` left `routes/chat.ts`. All
extractions are verbatim moves behind re-exports — no importer changed.

# Conversation persistence: chat and library move server-side — 2026-11-11

Chat used to live only in the dashboard's localStorage, as one
unbounded JSON blob whose save failures were swallowed — app-building
chats (whole files in tool calls, long reasoning, up to 30 full
library snapshots sharing the same ~5 MB quota) crossed the quota and
every later save failed silently and permanently. The router now
stores conversations in KV, scoped per caller by the sha256 of the
session id (`x-kono-session`, fallback `x-session-id`):

- `PUT /v1/conversations/current` / `GET /v1/conversations/current` —
  the live conversation (`{saved, messages}`; ≤2000 messages, ~5 MB
  body cap, validated message shapes).
- `POST /v1/conversations` / `GET /v1/conversations` — the snapshot
  library: create (id generated when omitted) and list the index
  (`{id, title, saved, count}`), capped at 30 snapshots with the
  oldest evicted.
- `GET /v1/conversations/:id` / `DELETE /v1/conversations/:id` — read
  or delete one snapshot (delete is idempotent).

Missing session header → `400 missing_session`; unknown ids and
foreign sessions read as `404 not_found` — no existence leak across
sessions.

# Agent protocols: MCP, A2A, Responses API, AG-UI multi-agent runs — 2026-11-10

KONO now speaks the modern agent protocols natively, as an adapter
layer over the existing chat and tool plane — no engine surgery. All
execution flows through in-process dispatch (`honoApp.request`, the
`routes/ops.ts` precedent) with the caller's identity headers
forwarded, so auth, free-tier accounting (attributed to the real
caller IP), session scoping, tracing, and the `x-kono-depth`
anti-nesting guard all apply exactly as they do on `/v1/*`. No
self-URL, no ambient server credentials.

- `POST /mcp` — MCP Streamable HTTP (protocolVersion 2025-03-26):
  initialize, ping, tools/list (the tool plane's own admin-filtered
  registry), tools/call. Tool failures return as `isError` content,
  never transport errors; JSON-RPC batches are rejected (-32600);
  notifications never execute.
- `POST /a2a` + `GET /.well-known/agent-card.json` — A2A agent card
  (public discovery; push notifications honestly declared off) and
  JSON-RPC tasks: message/send, message/stream, tasks/get,
  tasks/cancel, tasks/resubscribe. Tasks persist in KV for 24h,
  owner-hashed — a foreign task id returns TaskNotFound (-32001),
  no existence leak. Terminal states are sticky; cancel aborts the
  in-flight call. Degraded upstreams produce a *failed* task, never
  a degradation notice dressed as an answer.
- `POST /v1/responses` — OpenAI Responses adapter: string or item
  input, instructions, streaming (response.created /
  output_text.delta / completed / failed), and a
  `previous_response_id` chain persisted in KV for 24h.
- `POST /v1/agent/run` — bounded multi-agent orchestration: plan
  (≤4 subtasks) → parallel workers → verify (one retry) →
  synthesize, ≤11 internal chat calls worst case. With
  `stream: true` it speaks AG-UI: RUN_STARTED, STEP_STARTED,
  TOOL_CALL_START/RESULT, TEXT_MESSAGE_CONTENT, exactly one
  terminal RUN_FINISHED or RUN_ERROR.
- `openapi.json` documents all six new operations (lockstep test
  enforced) under a new `agents` tag.

Suite: 156 passed, 0 failed. Live boot probes verified in the
sandbox with real completions: agent card, MCP initialize /
tools/list / tools/call (get_time), A2A message/send completing via
cohere/north-mini-code:free, Responses completing, and a full
streamed agent run ending in RUN_FINISHED.

# Fix: chat leaked raw `<Function ...>` markup instead of calling tools — 2026-11-06

The text-format tool-call lifter only recognized the Hermes/Qwen
shapes (`<tool_call>`, `<function=NAME>`) and matched them
case-sensitively. Models answering in the element form
(`<Function name="x">{...}</Function>`, parameters as
`<parameter name="k">` children or an `arguments` attribute) or the
Anthropic XML form (`<function_calls><invoke name="x">...</invoke>`)
matched nothing: the markup streamed into the chat as prose and no
tool ever executed.

- TEXT_CALL_OPENERS gains `<function_calls>`, `<function ` and
  `<invoke `; the stream lifter now searches a lowercased copy
  (partial-tag holding was already case-insensitive).
- parseTextToolCalls: case-insensitive throughout; new element,
  wrapper and bare-invoke forms; `<parameter name="k">` spelling
  accepted alongside `<parameter=k>`.
- New parser test covers all new forms plus the regression that bare
  `<function>` prose is not a call. Suite: 140 passed, 0 failed.

# Fix: workspace would not open — wspLayout name collision — 2026-11-06

Two different functions were both named `wspLayout`: the editor/preview
pane-mode getter (returns the #wsp-layout select value) and the
workspace layout applier (sets the chat CSS vars, then calls
wspPanes()). The later declaration wins in JS, so wspPanes() called
the applier expecting a mode string, and the applier calls wspPanes()
— unbounded mutual recursion (RangeError: Maximum call stack size
exceeded) the moment the workspace opened.

Fix: the getter is renamed `wspPaneMode` (definition + its three call
sites in wspPanes and the layout change handler). The applier keeps
the name `wspLayout`; every other caller (splitters, live/viewport
handlers, wspShow) already wanted the applier. Verified in the jsdom
harness: boot clean, workspace opens, tab/vertical/horizontal modes
apply and persist, zero errors.

# Semantic checks and ordered workspace batches — 2026-11-05

- **Semantic pass.** `ws_check`, `app_debug` and the build gate now run the TypeScript 5.9 checker over the project's JS and TS, including HTML inline scripts mapped back to page lines. It checks against the DOM and ES2022 libraries and reports only codes that are bugs in any program: assignment to a const, misspelled names and properties (with did-you-mean), undeclared identifiers, redeclarations, use before declaration, calling a non-function, wrong argument counts, impossible comparisons, and an always-true Promise condition.
  - In `.ts`/`.tsx`, type errors are reported as warnings.
  - Untyped DOM lookups in plain JS (`el.value`) stay quiet.
  - Bare imports type as `any`, and the app_test unit-test globals are declared.
  - An undeclared name is downgraded to a warning when the page loads external scripts.
  - Type libraries load once per isolate from jsDelivr; if they can't be fetched, the pass is skipped and reported as skipped.
  - Found on production: a free model's tip calculator passed every earlier check while reassigning two consts.
- **Ordered batches.** `ws_*`, `app_*` and `agent_team` now keep call order with `fs_*` in one batch, so `fs_write` followed by `ws_check` sees the write. The check used to run concurrently and could report an empty workspace.

# Build loop: keep building until clean and tested, browser tests, agent teams — 2026-11-05

- **Build gate.** An agent turn that changed the workspace is not finished when the model says it is. The router checks, in order:
  1. Static errors (`ws_check`).
  2. Runtime errors the live preview saw in the current files.
  3. Failing tests.
  4. With a browser test runner present, whether any test run has passed against the current files.

  The first unmet condition goes back to the agent as a `[build gate]` user turn with located findings, and the round budget is extended. This happens up to `kono_gate_rounds` times (default 6). Streams emit a `build_gate` status frame, which the chat shows as "build gate N: … — continuing". Sub-agents are held to static and runtime cleanliness only. `kono_gate: false` opts out; `"always"` (used by **fix errors →**) checks even when nothing changed.
- **`app_test`: open the app and test it.** Tests run in the user's browser, in a fresh hidden sandboxed copy of the preview per case, so the visible preview is untouched. The router queues a job; the dashboard takes it while a reply streams (or every ~4 s with the workspace open) and posts the results back.
  - **UI cases** live in `*.test.json` files. Their steps are `click`, `dblclick`, `type` (works with React-controlled inputs), `press` (Enter submits forms), `select`, `check`, `wait`, `wait_for` and `expect` (text, equals, count, visible, value, exists; retried for up to 2 s), plus `eval`.
  - **Unit tests** live in `*.test.js|ts|jsx|tsx` files and use `test`/`it`/`describe`, `expect` (toBe, toEqual, toContain, toThrow, …) and `assert`.
  - **Failure reports** give the step, the message and the page text and HTML at that moment. Any uncaught error fails the case.

  The last result is part of the workspace brief. Requests declare a runner with `kono_runner`; without one, `app_test` answers `no_runner` within seconds rather than hanging.
- **`agent_team`: multi-agent work.** Up to 4 sub-agents run concurrently, each a full tool-using agent loop through the router, in the caller's session (shared workspace, sha-guarded edits) and with the caller's credentials. Roles are builder, tester, reviewer, debugger and researcher, and each comes with its own instructions. Each agent's report returns with its tool log. Teams are one level deep: sub-agents never see `agent_team`.
- **Everywhere.** `app_test` and `agent_team` are in the default tool set. The tool preamble asks for tests of the requested behaviour and for parallel work through teams. App Builder workspace modes plan builders, a tester and a reviewer and end in debug → test → fix. The editing discipline ends with "a build is finished only when it is clean and its tests pass".

# Keepalives: no response goes silent — 2026-11-05

- **Streams.** Streams send `: keepalive` comments whenever nothing has been sent for `KONO_IDLE_MS` (default 15 s). That covers quiet upstreams and long server-side tool rounds.
- **Buffered completions.** A buffered completion still running after that window commits its 200 and sends whitespace (valid before JSON) until the body is ready.
- **Fix.** `GET /v1/community/posts?voter=…` failed once there were more than 10 posts, because Deno KV's `getMany` reads at most 10 keys. It now batches.

# Chat panel: fold the chat, resizable input, controls panel, tinted tabs — 2026-11-05

- **Chat folds, not the workspace.** With the workspace open, the notch now belongs to the chat. It sits inside the chat's edge, clear of the thread's scrollbar, and folds the chat to a rail so the workspace takes the full width. Closing the workspace unfolds the chat. The workspace no longer folds; ✕ closes it.
- **Thread | input split.** A drag handle between the thread and the composer sets the message input's height (content still grows it). Arrow keys step, double-click resets, and the height persists.
- **Chat controls panel.** Menu, model, parallel run, expand and settings sit in one panel above the input, which folds with its notch. The input row keeps only send/stop.
- **Tabs.** Top tabs are smaller (11.5px, tighter padding), and each group carries one hue: build in the accent, routing in blue, observe in violet. Each tab gets a dot, and the selected tab is tinted in its group's hue.

# Workspace: exact edits, project checks, live debugging loop — 2026-11-05

- **Edits land exactly or explain why not** (`fs_patch`, new `toolbox/edit.ts`). Replacement text is inserted literally (a `$&` or `$1` in new code was previously expanded by `String.replace`). `expect_sha256` (any 8+ character prefix of the hash from `fs_read`/the last write) refuses edits to a file that changed underneath the caller, naming the current hash; `fs_write` takes it too, plus `"new"` for create-only. Anchors that miss exactly are retried, and each recovery is reported in `applied[].match`: LF anchors in CRLF files (`crlf`), then a unique whitespace-insensitive match whose replacement is re-indented to the file's scheme, so a 2-space anchor edits a 4-space file correctly (`whitespace`). A real miss says where the anchor's first line matched and which anchor line diverged from which file line, or the closest line; an ambiguous anchor lists its line numbers. Line-range edits (`start_line`/`end_line`) are available but require `expect_sha256`. An edit that would introduce a syntax error into a file that parsed before is refused with the location and surrounding lines (`force` overrides).
- **Syntax feedback on every write.** `fs_write` and `fs_patch` return `check: ok|errors|warnings` with located diagnostics for JS/TS/JSX (parsed by Sucrase exactly as the preview transpiles), JSON, CSS and HTML (inline scripts, missing referenced files). `fs_list` returns `sig`, one hash of the whole workspace.
- **`ws_check`** checks the project the way the preview loads it: syntax, unresolvable imports (with the preview's extension and `/index.*` rules and a "did you mean"), imports of non-module files, named imports a file does not export (following `export *`), missing default exports, Node built-ins, HTML `src`/`href` to missing files, inline `<script>`/`<style>`, JSON, CSS braces. Each diagnostic carries the surrounding lines.
- **`app_debug`** combines static diagnostics with what the browser preview observed running the app — uncaught exceptions, rejections, `console.error`/`warn` (with call site), failed script/style/image loads — each located at workspace `file:line:col` with an excerpt, and `runtime.status` `current`/`stale`/`none` by comparing the run's sig with the workspace's. `wait_ms` waits for the preview to run the current files. The preview posts its runs with the admin-only `app_report`.
- **The chat uses the workspace.** On agent turns the router adds a workspace brief to the system prompt: the file tree with line counts, the preview's entry point, and the preview's last errors (marked current or stale). The tool preamble adds the editing discipline (read, patch with copied anchors and `expect_sha256`, check, fix every error, confirm). `ws_check` and `app_debug` are in the default tool set; App Builder workspace modes end in the debug loop.
- **Preview runs for the agent.** After a tool round that touched files, the dashboard refreshes and runs the app even if the workspace panel is closed or showing the editor, so `app_debug` has a current runtime report seconds later. Saving in the editor re-runs it too.
- **Debugging in the workspace.** Console entries link to `file:line:col` (module stacks via `sourceURL`; inline page scripts are named after their starting line, so their errors map back to the page; missing resources point at the referencing line; `console.error` records its call site); a click opens the file with the line selected. Stack frames show workspace locations. `ws_check` results are listed under each run as `[check]` rows. The console sits below both tabs, so errors stay listed while their files are edited. "fix errors →" sends the chat every runtime and static error, located, with instructions to fix and confirm with `app_debug`.
- **Projects that just work.** Module JSX that never imports React compiles with the automatic runtime (`react/jsx-runtime` via esm.sh), so `return <App />` without `import React` renders. Editor saves carry `expect_sha256`; if the agent changed the file meanwhile the save is refused and the tab is flagged instead of silently overwriting.

# Panel notches: fold any control panel to a rail — 2026-11-05

- **Model.** A panel declares the side it sits on (`data-fold="left|right|top|bottom"`), its name (`data-fold-label`) and optionally the splitter beside it (`data-fold-split="prev|next"`). Folded, it shrinks in place to a 12px rail with a seam and keeps only its notch. The splitter hides, and the neighbouring content takes the space. The notch sits on the edge facing the content. It is faint until the panel is hovered, solid when folded, and its chevron points the way it will move. Hovering or focusing the notch shows the panel's name in a top-layer popover (never clipped, works inside sheets). A click or Enter/Space toggles. `aria-expanded`/`aria-controls` and a "Show/Hide <name>" label track state. Fold state persists per panel, and each panel gets a "toggle <name>" command in Ctrl+K.
- **Panels.** Workspace (beside chat; folding it stops its preview, unfolding rebuilds), Files and Inspector inside it, Trace list, Lane metrics, Tool metrics, Tool list, Community channels, the four detail panes (Request, Endpoint, Model, Search results; selecting a row unfolds its pane, and the notch replaces their ✕), Image controls, Harvester input, the App Builder's Generation mode / Build technique / Technology stack sections, and the Project drawer's Workspace intelligence / Conversations.
- **Not to collide with** the ✦ AI field notches (`data-notch`): this system is `data-fold` / `.pnotch`.

# Split panes: tabbed editor/preview panel, list | detail views — 2026-11-05

- **Workspace.** The panel is files/inspector | one tabbed panel: the open file and the live preview are tabs in the same place. A single click on a file opens it in its tab (images open in a viewer); arrow keys in the tree select without closing it. The file tab carries the name, an unsaved dot, a changed-on-disk note and a close ×; ←/→ switch tabs. Save (Ctrl+S) and revert sit above the editor; the inspector keeps metadata and actions. Renaming a file or its folder keeps it open under the new path with its current text. The drawer opens files in the docked panel on desktop; phones keep the drawer editor.
- **Preview tab.** The preview only builds, and its app only runs, while its tab is showing; its reload/live/viewport controls appear with it. Closing the file returns to the preview and rebuilds. The pop-out (⧉) works from either tab: it assembles the current page on demand.
- **Splits.** Every boundary drags, steps with the arrow keys (Shift = coarse), jumps with Home/End and resets on double-click; widths persist.
- **List | detail panes.** One `pane2` primitive (on the existing `splitter`) replaces inline row expansion. Inspector shows the request/response tree beside the request list, refreshed in place as calls finish. Endpoints shows the endpoint with its model hints (click → use in chat). Catalog shows the model detail; double-click or "use in chat" switches to chat. Source puts all-files search hits beside the code; a hit opens the whole file scrolled to the flagged line. Phones stack list over detail.

# Agent compiler: `POST /v1/agent/compile` — 2026-11-05

The server-side loop runs ReAct: one sequential LLM round trip per tool step. The compiler emits the whole plan as a DAG in a single planner round trip and runs it in parallel (LLMCompiler, Kim et al. 2023). A DAG of depth *d* costs one plan plus one join instead of *d* + 1 sequential calls.
- **Retrieval.** Okapi BM25 over each tool's name, aliases, description and parameter text picks the *k* (default 12) relevant tools. The planner sees compact TypeScript-style signatures, not raw JSON Schema. `tools: [...]` skips retrieval.
- **Plan grammar.** `{"nodes":[{"id":"n1","tool":…,"args":…}]}`. `"$n1.path"` substitutes the typed value and `"${n1.path}"` interpolates text. Parsing is Kahn's algorithm, so a cycle, a dangling `$nK`, an unknown tool (reported with the registry's nearest names), a duplicate id or a self-reference is a reported error, not a crash. Reasoning models leak deliberation into `content`, so the reply is the *last* balanced JSON block with the plan shape, read through the plan's own repair ladder. Prose alone is not an empty plan.
- **Selection.** `samples` (default 3) plans are drawn concurrently at spread temperatures, rotating across the free lanes. The executed plan is the minimum-Bayes-risk choice (Kumar & Byrne 2004): it maximises expected utility against the other samples. The utility is half multiset Jaccard over id-free call signatures and half over tool choice. It is weighted by the share of nodes whose literal arguments pass their schemas. Self-consistency is the exact-match special case. Pairwise agreement is reported as `consensus`.
- **Execution.** List scheduling by upward rank (HEFT, Topcuoglu et al. 2002). Each node is weighted by its learned p50 from tool skill memory. Concurrency is bounded (default 6). Stateful tools (fs/memory/rag/task/clipboard) are chained in plan order by ordering-only edges. A failed node skips only its data dependents. Each node reports rank, start/end, result or error. Each round reports makespan, work, critical path, parallelism and depth.
- **Join / replan.** A joiner answers or requests a replan with a reason, up to `rounds` (default 2, max 3). Later rounds see every result and may reference earlier ids. A verdict-less joiner reply is retried once on another lane.
- **Plumbing.** Planner and joiner calls go in-process through `/v1/chat/completions` as the caller, with the caller's key, session, IP and quota. Tool nodes go through the same traced, skill-recording path as `/v1/tools/execute` (factored into `runTracedTool`). Everything nests in one `agent.compile` trace. `startTrace` no longer wipes the spans of a trace it joins.
- Measured on the live free mesh: four independent tool calls ran in 14.8 ms of makespan against 52.4 ms of work (parallelism 3.54). A bad reference in round 1 was repaired by a joiner-requested replan in round 2.

# Images honour the selected model — 2026-11-05

A named backend fell through silently to Pollinations on any failure, and
picking AI Horde still put Pollinations ahead of it. A specifically chosen
backend now runs alone. If it fails, the response is the honest placeholder
with the backend's error, and the Media view shows that error. `kono-image`
(the default), an unknown id, or `fallback: true` still walk the whole chain.
Discovered backends that answer 401/402/403 are marked as needing a key for
24 h (shared through KV) and drop out of the list and the chain. The new
`POST /v1/images/probe` (admin; "probe images" in Ops) classifies them all in
one pass. Measured locally: 474 discovered backends, 0 work without a key
(370 need payment or a key, 64 are rate-limited, the rest error).
gen.pollinations.ai also requires a key, so it was removed. The working
keyless generators are Pollinations and AI Horde.

# Eighteen-item pass: tool calls, IQ/lanes, images, traces, tools, community, chat — 2026-11-05

**Router.**
- Tool timeout cap 120 s → 10,000 s, and an explicit `timeout_ms` now overrides the per-tool deadline (it was clamped to it, so the cap did nothing).
- Text-format tool calls (Qwen3-Coder `<tool_call><function=…><parameter=…>`, Hermes `<tool_call>{json}</tool_call>`, bare `<function=…>`) are lifted into real `tool_calls` when the request declared tools, in every path (buffered, streaming head, late tail), so they run instead of showing as text.
- New `fs_move` tool (aliases `fs_rename`, `mv`, `rename_file`…; `oldpath`/`newpath` accepted) moves files or folders byte-exact. Tool argument synonyms are a generic `argAliases` hook.
- **IQ** was prior × trust starting at 0.55, so an unverified frontier model read ≈0.54. It is now the prior shrunk toward the population mean (0.56) by earned trust: unverified keeps 40% of its distance, full trust keeps all of it.
- **Lanes:** coding specialists are code-tuned models only (generalists had been flagged and the code lane collapsed into smart). Image, video and audio models are excluded from chat (Bria and friends were in the fast lane) and evicted on sync. Lanes show 8 rows. /health reports ranked vs configured providers.
- **Images:** discovered image models on configured providers (481 locally: Cloudflare Workers AI, DeepInfra, BlockRun, Gemini image…) are tried through the OpenAI-standard `POST {v1}/images/generations`, ordered by learned success. `gen.pollinations.ai` is added as a backend. Responses name the winning backend, and /v1/models lists them.
- Traces keep capped request/response bodies (chat, images, tool executions), in memory only and never exported to OTel.
- Community posts (KV): create, one vote per voter applied atomically (flip and clear), comments, stats.

**Dashboard.**
- Source: one search box with "this file" / "all files" buttons; matches highlighted.
- Traces: list above, draggable split, request / response / spans tabs below, both panes scroll, highlighted JSON. Live tail no longer resets your scroll.
- JSON highlighting was broken everywhere (it matched `&quot;`, which the escaper never produces); keys and strings now colour.
- Tools: Dashboard (usage, competence, latency, failures, categories, error codes, untested) · Tools (78 loadable examples across 34 tools, each verified against the live plane) · Forge. The form ↔ JSON round trip is exact: it used to emit every field (`""` for arrays and objects, enum defaults), flatten multi-line strings and stringify untyped fields, which caused the `text` tool's INVALID_ARGUMENTS. Seeds for text, fs_patch, task and clipboard used wrong argument names. Lighter type, category colours.
- Community: renamed; Dashboard / Posts (hot/new/top, votes, comments, markdown) / Chat.
- Chat composer: one menu (App builder, Workspace, Upload image, Upload file, New chat) replaces the chips and four buttons. Uploads go byte-exact into the chat's workspace.
- The durable workspace is per chat: a new chat starts empty, saved conversations carry theirs, and existing files stay with the current chat.
- App Builder is full-page; Project Files and the created/updated feed are removed.
- A quick-search browser extension's injected `dse-quicksearch` box is hidden.

# Tool calls never land on the user — 2026-11-04

With `tools: "auto"` the dashboard declares no client tools, yet two
paths handed tool calls back to it, where they surfaced as a
"result" box + "send results" button. **Undeclared names**: a call
that was neither built-in nor caller-declared made the whole batch
"the client's"; ownership is now strictly caller-declared, so a
hallucinated name executes in-plane, returns `UNKNOWN_TOOL` with
suggestions, and the model self-corrects. **Spent budget**: when the
last allowed round executes and the caller declared no tools, the
next turn runs with `tool_choice: "none"`, so it answers instead of
emitting calls nobody will run. Callers that declare their own tools
keep the OpenAI contract unchanged. Tests: partition unit cases,
both client-handoff tests now declare their client tool, new e2e
test for the auto path.

# Tool calls never land on the user — 2026-11-04

With `tools: "auto"` the dashboard declares no client tools, yet two
paths handed tool calls back to it, where they surfaced as a
"result" box + "send results" button. **Undeclared names**: a call
that was neither built-in nor caller-declared made the whole batch
"the client's"; ownership is now strictly caller-declared, so a
hallucinated name executes in-plane, returns `UNKNOWN_TOOL` with
suggestions, and the model self-corrects. **Spent budget**: when the
last allowed round executes and the caller declared no tools, the
next turn runs with `tool_choice: "none"`, so it answers instead of
emitting calls nobody will run. Callers that declare their own tools
keep the OpenAI contract unchanged. **Dashboard backstop**: if calls still reach the
chat page (a model ignoring `"none"`), it runs them through
`/v1/tools/execute` and continues automatically (≤4 turns per send);
the manual "send results" box remains only as the failure fallback. **Late streamed calls**: a streaming model that emits more than
`COMMIT_CHARS` of text before its tool call committed the head as plain
text, and the call was passed straight through to the page. Calls that
arrive in the tail are now held, executed in-plane, and the loop
re-dispatches; only client-declared calls are handed over. Tests: partition unit cases,
both client-handoff tests now declare their client tool, new e2e
test for the auto path.

# Backlog knock-off: Save to Workspace from the sandbox — 2026-11-04

An app running in the sandbox used to live only in the chat message
it came from. The sandbox header now has **💾 Save to workspace**:
the assembled document carries its origins in `data-sbx` markers, so
it splits back into the files it came from — marked style/script
blocks become their own files again and the remainder becomes the
page (`index.html`, or the sandbox title when that names an .html
file; a single unmarked block saves as one file). Saving works from
the pre-wrap, pre-transpile source, so the console bridge is never
saved and TypeScript saves as TypeScript. Verified with the jsdom
harness (new run10: split correctness, bridge exclusion, single-file
naming; run8/run9 still pass).

# Backlog knock-off: rename/move and folders in the workspace — 2026-11-04

The file tree was display-only for structure: folders existed only as
path prefixes and a file could not be renamed. The workspace editor
now has **Rename / Move** (an inline path row — write-new + delete-old
through the fs tools, using the editor buffer so unsaved edits move
with the file; the activity feed reports the create + delete pair),
and **+ Folder** creates a folder explicitly via the `.gitkeep`
convention. Verified with the jsdom harness (new run9: rename moves
content and repoints the editor, folder appears in the tree).

# Backlog knock-offs: /v1/probe honors its mode; workspace Run assembles the project — 2026-11-04

**Probe.** The dashboard has been sending `{ mode }` to POST /v1/probe
all along (command palette + api helper) and the server silently
probed the smart lane's top 4 regardless. The endpoint now accepts
`{ mode: "fast" | "smart" | "code" | "reasoning", limit: 1..12 }`,
probes that lane, and echoes the lane actually probed (unknown modes
fall back to smart). Verified against a local server: a code-lane
probe returned code-lane tuples, a bogus mode fell back to smart.

**Workspace Run.** Running a file used to run only the editor buffer,
so a generated multi-file project's `<link>`/`<script src>` pointed
nowhere. Run now assembles the project: relative stylesheet and
script references are inlined from the workspace (marked with the
real file name for debug origins; TypeScript siblings are transpiled
on the way in), missing references are reported rather than silently
dropped, and a standalone JS/TS file runs wrapped as its own app
under its own name.

Verified: harness run8 (project run inlines + transpiles siblings,
standalone TS run) plus run4–run7, deno check + test 103/0, and the
local probe calls above.

# App Builder: file tree, live updates, transpiling, real debug output — 2026-11-04

The builder could generate, but it couldn't *show* a project. Now it
can, end to end:

**Files & folders.** The workspace renders as a real tree — folders
as collapsible groups, files nested under them — in both the
Workspace drawer and a new **Project Files** section in App Builder
Studio (clicking a file there opens it in the workspace editor).

**Generate / update visibility.** Every refresh diffs the new file
snapshot against the previous one and reports **✚ created /
✎ updated / ✖ deleted** in an activity feed in both panels. While a
panel is open the tree re-lists itself every few seconds, so files
the agent writes during a generation appear — and announce
themselves — without a manual refresh.

**Transpiling.** TypeScript/JSX is now transpiled before it runs:
code blocks in `ts`/`tsx`/`jsx` and inline blocks typed
`text/tsx`/`text/typescript`/`text/jsx` are transpiled with Sucrase
(loaded on demand) during sandbox assembly, and the workspace editor
gained a **⚙ Transpile → .js** action that writes the compiled
sibling file. Transpiling is syntax-level (types stripped, JSX
compiled) — it does not type-check, and a failed transpile is
reported in the debug panel instead of being hidden.

**Debug output.** The sandbox bridge now forwards structured errors
(message, stack, line, column). Errors render as debug cards with
the **parsed call stack**, the **origin file** (from the assembled
block markers), the **containing function**, and the **source line
with three lines of context on each side**, resolved against the
exact document loaded in the frame so line numbers line up. The
console panel opens itself when an error arrives.

Verified with the jsdom harness (new run7, 19/19: tree in both
panels, created/updated activity, editor transpile writes a stripped
.js, sandbox transpiles a tsx block, debug card shows stack +
containing function + origin + surrounding lines; run4/run5/run6
still pass; deno 103/0).

# Chat tools: real tool calling, no more text insertion — 2026-11-04

The chat Tools drawer was not set up as tool calling at all: **Run &
Insert** executed the tool and then pasted a code-block of the
request/response into the composer, and **Insert Directive** pasted a
prose "Use the X tool with arguments…" line into the composer for the
model to read. Both are gone.

Now **⚡ Run Tool** executes on the tool plane and appends a real tool
exchange to the conversation — an assistant `tool_calls` message
followed by the `tool` result message — so the result is in the
model's context as a tool result, renders as a completed tool card,
and the composer is never touched. **⚡ Run & Continue in Chat** does
the same and then lets the model answer using the result. The result
also previews inside the drawer, and invalid parameter JSON is
rejected instead of being sent as a raw string.

Also fixed: the drawer could open with an empty tool list because it
built its select before the registry finished loading — it now awaits
the load. (In normal chat, tools still run entirely behind the scenes
via `tools: "auto"`, as before.)

Verified with the jsdom harness (new run6: drawer opens with the
composer untouched, execute carries the real args, the exchange lands
in the thread with no hand-feed textareas, Run & Continue produces an
answer from the result — 16/16; run4/run5 still pass; deno 103/0).

# Parallel runs with a judge pass — 2026-11-04

Chat can now run one prompt on several models at once (the
**parallel ×2/×3/×4** control next to the model selector). A panel
above the composer shows every request live — model, running/done/
failed, elapsed time — so concurrent work is visible instead of
hidden behind one spinner.

When all requests settle, a **judge pass** (a separate model call)
scores the answers and returns a winner, a confidence and per-answer
scores. The bar is the user's: only a **100%-confident** judge adopts
its pick into the thread automatically (with the pick, confidence and
reason noted on the message). Anything less — or a judge that fails —
returns the candidates to the user in a chooser that fits the answer
kind: apps get a sandbox **preview** button, code renders as a code
block, prose as a readable card, each with the judge's score and a
**Use this answer** button. If only one request finishes, it is
adopted with a note that there was nothing to judge.

Verified with the jsdom harness (new run5: confident-judge auto-adopt
and unsure-judge chooser + preview + user pick, 16/16; spec run4
19/19; deno task check + test 103/0).

# App Builder: generation modes, compounding memory, workspace intelligence — 2026-11-04

Implements the November 2026 app-builder specification on top of the
existing Studio, workspace and tool plane:

- **Generation modes** are now the first choice in App Builder Studio:
  Single-file App, Architectural Synthesis, Scaffold Project, Feature
  Implementation, Refactor & Modernize, Security Hardening, Performance
  Optimization, Test Generation and Documentation Sync. The selected
  mode is persisted and its directive is injected into the generation
  prompt; workspace modes direct the agent to use its fs tools behind
  the scenes to read, write and patch real project files.
- **Compounding loop:** before generating, the builder recalls prior
  app-builder decisions from memory and adds them to the prompt as an
  ARCHITECTURAL MEMORY section. After Generate is pressed, it records
  the decision three ways: `.appbuilder/config.json` in the durable
  workspace, a numbered ADR under `docs/adr/`, and a memory entry for
  the next build to recall.
- **Presets:** a Compounding Intelligence technique and a Nov 2026
  Baseline technology (SolidJS 2 + Vinxi, UnoCSS, Ark UI, TanStack,
  Hono, Turso/Drizzle, Better Auth, PartyKit) are available for project
  modes. The baseline guides generated project files; this dashboard
  does not itself provision Bun/Turso/PartyKit/Grafana infrastructure.
- **Workspace Intelligence:** the Workspace drawer gained an Analyze
  pass computed from the actual workspace files — file/folder counts,
  endpoints found in code, dependencies from `package.json` (or import
  scan), test-file count, TODO/FIXME count, and a plain checklist
  (README, manifest, tests, builder config, ADRs). No invented scores.

Verified with the jsdom harness (new run4: modes, prompt composition,
memory recall, config/ADR writes, intelligence render — 19/19; existing
suites still pass) and `deno task check` / `deno task test` (103/0).

# AI tabs in the builder modals — 2026-11-04

All nine fields of the New Build Technique and New Technology dialogs
(name, category, description, rules / tags / template) now carry the ✦
AI tab, each with context describing what the field feeds — the
generation prompt, the card list, or the generated page itself.

One subtlety: a modal <dialog> renders in the top layer, above the
shared AI panel, so a notch inside a dialog could never be answered.
`openNotch` now moves the panel inside the field's dialog when the
field lives in one (and back to body level for regular fields).

# Dashboard views: source search, visual inspector, harvester hints, plain-English lanes — 2026-11-04

- **Source** can now search every readable file at once: new admin route
  `GET /v1/source/search?q=` scans the same allowlist as `/v1/source`
  (which now shares one `SOURCE_FILES` set) and returns line-anchored
  matches; the view gained a "search every file's contents…" box whose
  results jump straight to the file + line filter. The per-file line
  filter is case-insensitive now, and `learning.ts` joined the file menu.
- **Inspector** details render as a visual, collapsible JSON tree —
  typed, coloured values with object/array summaries — instead of a raw
  text dump. The raw JSON is still there, collapsed, when you need it.
- **Harvester** inputs say what they expect: example base URLs in the
  URLs box, an "optional — keyless is fine" placeholder on the <redacted>, and
  a one-line explanation of the probe flow.
- **Lanes** rewritten in plain English: what a lane is, what each lane is
  for, who's winning right now, reliability as a percentage, typical vs
  slow-case first-token times, strengths in words ("reasoning, vision").
  The log-normal density chart is gone; the first-token history chart
  stays. The raw Bayesian statistics (iq, σ, ewma, score) live on in each
  row's hover tooltip.

# Dashboard: builder freeze fix, workspace, tools behind the scenes — 2026-11-04

- **Freeze fix.** The New Technique / New Technology / New Channel modals
  were `<dialog class="sheet">` elements opened with `showModal()`. Sheet
  CSS parks an element off-screen (translateY(102%), visibility:hidden)
  until an `.open` class lands, so the modal opened invisible while its
  backdrop blocked every click — the page froze. The three modals are now
  real dialogs (`.form-modal`), with guarded openers and close buttons
  wired to `dialog.close()`.
- **Tools behind the scenes.** Chat no longer forwards client tool
  definitions and no longer asks the user to hand-feed tool results: the
  Tools (JSON) field, the demo preset and the parallel-tools toggle are
  gone from Settings, and chat requests carry `tools: "auto"` so the
  router's tool plane runs server-side in the agent loop.
- **Workspace drawer in chat.** Durable workspace files (fs tools) with an
  editor and sandbox Run, a conversation library (named snapshots of the
  live chat), GitHub push/pull via the Contents API (token stays in the
  browser), and zip download / file import for local development.
- **Model selector in the chat tab** (two-way synced with Settings), plus
  one in the Architect composer.
- **AI tabs on the Tools workbench**: every generated argument control
  carries a notch whose context names the tool, the parameter, its type
  and description; the JSON view's notch context is rebuilt per tool.

# Learning loop (ASCK-L) — 2026-11-04

The router already learned "did this tuple answer, and how fast". ASCK-L
extends the same mechanisms — the discounted Beta posterior, Thompson
sampling, the Wilson floor, the tool-skill records — so it also learns
"which choice produces the best verified result for this kind of task".
New pure core in `learning.ts`; `main.ts` wires it into dispatch. No
parallel learning system was built.

## What shipped

- **Task context.** Every chat request is classified deterministically
  into one of 12 classes (chat, qa, code, math, tool, vision, json,
  reasoning, multilingual, longform, summarize, creative) from tool
  presence, code fences, math/code tokens, image parts, length, language
  and an embed feature-hash nearest centroid. The class is on the trace.
- **Contextual posterior.** A Beta cell per (tuple, task class), shrunk
  toward the tuple's global posterior with empirical-Bayes pseudo-counts
  (method of moments over the pooled cells, clamped 2..64), discounted at
  the same 6 h half-life as the existing posteriors. Ranking adds a
  bounded contextual term (±0.05) from the Thompson draw, or from the
  Wilson lower bound in deterministic mode. Cells are capped (4,000) and
  compacted by evidence × recency.
- **Graded reward r ∈ [0,1] with provenance.** Signals: completion,
  schema-valid tool verdicts, independent verifiers (the calculate
  evaluator for math, JSON/JSON-schema validation, A2A task completion),
  explicit thumbs, and implicit negatives (regenerate). Delayed rewards
  join through the trace id (`POST /v1/feedback`, 24 h window, applied
  exactly once per decision). The grader rejects self-evaluations,
  signals sourced from the tuple/arm being graded, and verifier-kind
  signals without verifier provenance — the generator never grades
  itself.
- **Strategy arms.** System-prompt variant, temperature delta and compute
  mode are chosen per task class by the same Thompson bandit with a 5%
  exploration floor. Arms are data in KV: `POST /v1/learning/arms`
  (admin) adds one with no deploy. Five ship built in (baseline, verify,
  concise, explore_temp, best_of).
- **Compute by value of information.** Escalation to verify-and-retry
  (or a verifier-selected second sample for best-of-n arms) fires only
  when the head candidate's contextual posterior variance is high AND an
  independent verifier exists for the class. Streams and pure-passthrough
  modes (tool plane off) never escalate and are never mutated — no
  variant, lesson, temperature shift or retry is applied to them.
- **Lesson memory.** A verified failure writes a structured lesson
  {task class, failure signature, correction} to the ledger and to
  `memory_write` under the `router_lessons` namespace. Top-2 lessons per
  class are injected into the prompt. Each lesson is itself an arm:
  injections are scored by the rewards of the decisions they touched,
  and a lesson is pruned after ≥10 injections when its decisions still
  score below the midpoint (Wilson floor < 0.45).
- **Off-policy logging.** Every decision logs the chosen arm and tuple
  with Thompson propensities estimated by resampling (7-day TTL in KV).
  `GET /v1/learning` (admin) reports per-class posteriors, arm shares,
  the regret curve with its fitted exponent, calibration buckets,
  reward per extra token, IPS and doubly-robust estimates for "always
  pick arm X" policies, and the lesson ledger — as data.
- **Dashboard.** Assistant messages carry 👍/👎 buttons that post to
  `/v1/feedback`; retrying an answer posts the implicit `regenerate`
  signal for the decision behind it.

## Measured results (tests/learning_test.ts, seeded, deterministic)

- Thompson choice over two arms (true means 0.8 / 0.5), 3,000 pulls:
  expected regret 60.0, fitted regret exponent **0.842** (< 1,
  sublinear). A non-learning alternating policy fits 1.0 on the same
  fitter. Most of the 60 is the 5% exploration floor's known cost.
- Shrinkage on sparse cells (10 cells, 4 trials each, 400 replications,
  known truth): MSE **0.0171** shrunk vs **0.0278** unpooled.
- Abrupt drift (arm means swap 0.85↔0.15 at pull 1,000 of 1,600, 6 h
  half-life discounting): the new best arm takes **0.97** of pulls
  1,450–1,600.
- Off-policy estimators on a known logging policy (20,000 decisions,
  0.7/0.3 propensities, true value 0.6): IPS **0.605** (ESS 14,022),
  doubly-robust **0.604**.
- Lesson pruning: a zero-effect lesson (30 injections, decision rewards
  ~0.3) reaches mean 0.31 and is pruned; an effective one (~0.85)
  reaches 0.88 and is kept.
- Integration: a mocked math chat logs a decision with class, arm and
  tuple propensities and an immediate graded reward; a thumbs-up joins
  it exactly once (reward 1.0) and moves the (tuple, math) posterior.
- Gates: `deno task check` passes; `deno task test` is **103 passed,
  0 failed** (baseline before this work: 86 passed, 4 failed).

## Also fixed on the way through

- `openapi.json` now documents `/pricing`, `/forge-docs`,
  `/v1/tools/forge`, `/v1/tools/forge/{name}` (shipped earlier without
  spec entries; the route/spec lockstep test failed on them).
- Two stale tool-round expectations (clamp is 32, default is 8 since the
  ultra-agentic change) and the health check's `agent_rounds` (now 8).
- `forge_tool` left `DEFAULT_AUTO_TOOLS` in tools.ts (it is registered
  by main.ts and joins the auto set as a dynamic tool), which failed
  the registry coherence test.
- tool_plane_test.ts authenticates with the key it configures. Since
  the free tier shipped, its unauthenticated requests rode the 50/day
  anonymous quota in shared KV plus the edge rate bucket, and the
  file's tail failed with 429s depending on run order and history (the
  pristine tree fails the same way run standalone). Production behavior
  is unchanged.

## Stated limits

- Best-of-n escalation currently spends one verifier-selected second
  sample (n=2), not parallel samples.
- Calibration and reward-per-extra-token are computed from live
  decisions; both are empty/null until real traffic accrues.
- Learning is pooled globally; a tenant's own cells override the pooled
  posterior only after 30 tenant pulls for that tuple and class.


# Workspace quality of life — 2026-11-04

- The chat model picker accepts arbitrary IDs and offers searchable, keyboard-navigable catalog suggestions, with capability and minimum-context filters. Catalog capabilities and context sizes are estimates, not guarantees of upstream support.
- A blank max-token field uses a conservative output budget from the smallest advertised context for an exact model ID, after an approximate text/tool-input estimate and safety margin. For lanes or unknown IDs it leaves the provider default untouched. Manual limits are preserved; output limits, images and automatic router tools are not known to the estimator.
- Mobile chat starts with parameters closed even if the desktop preference was open. The closed scrim cannot blur the page, and opening chat no longer automatically raises the mobile keyboard.
- Added ocean and violet themes and local draft recovery.
- Video generation is not implemented or advertised: this environment cannot reach provider APIs to verify keyless video support, and a model name in a catalog is not proof that a usable generation API exists.

# Tool Plane (ASCK-T v2) — 2026-11-04

v1 made the plane *executable*: a schema validator, a repair ladder, a registry
and a skill posterior. What it could execute was mostly arithmetic. v2 splits
the code along the seam that actually matters — a vendor-neutral **kernel** and
a **capability toolbox** — and gives the plane state.

## Split
- `tools.ts` is now the kernel only (~1.9k lines): validation, repair, resolve,
  projections, sandbox, skill memory, agent partitioning. It knows nothing about
  files, SQL or HTTP.
- `toolbox/` owns capabilities behind one `ToolCaps` contract (`{ kv?, fetch? }`),
  so nothing below it touches a global, and every module is unit-testable with a
  memory store and a stub fetcher. `registerToolbox(register, api)` is the only
  join point; `main.ts` passes Deno KV and the guard-wrapped fetch.
- Stateful tools are namespaced per tenant: `x-kono-session` / `x-session-id`,
  falling back to `shared`. `/v1/tools` now publishes that contract under
  `session`.

## New capabilities (24 built-ins, 13 kinds)
- **Durable VFS** (`fs_write`/`read`/`list`/`grep`/`patch`/`delete`): 2 MiB per
  file, 32 MiB + 2000-file quota checked *before* writing, chunked KV blobs,
  glob listing, regex grep with context, unified diff and fuzzy hunk anchoring.
- **Memory** (`memory_write`/`recall`/`forget`/`graph`): conjunctive duplicate
  consolidation (cosine *and* token containment, so TypeScript and Python notes
  stop collapsing into each other), hybrid retrieval, MMR, one-hop expansion,
  reinforcement on read, decay/importance scoring.
- **RAG** (`rag_index`/`search`/`collections`): content-addressed chunks with
  duplicate skipping, BM25 + dense fusion, char budget, citations.
- **Embeddings** (`embed`): deterministic 384-d feature hash, int8 compression,
  optional neural upgrade via `KONO_EMBED_URL` (no key required by default).
- **Web** (`web_search`/`web_fetch`/`http_request`): keyless multi-engine search
  fused with RRF, readability extraction to Markdown, SSRF guard, response cache.
- **Clipboard** (versioned slots with undo/TTL), **task** (durable plan board),
  and consolidated **`calculate` / `data` / `text` / `time` / `crypto`** replacing
  the thirteen narrow v1 tools (`math_evaluate`, `json_query`, `encode_*`, …).
  Every old name still resolves: aliases, dotted spellings and fuzzy matches are
  folded into the five verbs.

## Bugs the new tests found (all fixed)
- `rrf()` sized its score array by the longest *ranking* instead of the largest
  *document index*; two short rankings pointing at different documents produced
  `NaN` scores and empty recall. Hybrid RAG and memory recall both hit it.
- Unary minus bound tighter than `^` (`-3^2` evaluated to 9). It now parses its
  operand at the power precedence, matching Python/Excel.
- The unified-diff parser turned the patch's trailing newline into a phantom
  context line, so every anchored hunk failed against the last line of a file.
- Memory recall dropped every memory when a query had no positive lexical or
  dense signal (score became `NaN`). Recall now degrades to importance+recency.
- A batch ran every call in parallel, so `fs_write` then `fs_read` (or
  `memory_write` then `memory_recall`) raced: the read could not see the write.
  Stateful calls now execute in call order while pure calls stay parallel, and
  the KV store reads/lists with strong consistency so the write is visible
  immediately.
- Tokenisation ignored inflection (`deploy` never matched `Deploys`). A
  conservative stemmer folds plurals and `-ing`/`-ed` without Porter's reach.

## Tests
`tests/tools_test.ts` (23 suites) covers the kernel and every capability with a
stubbed transport; `tests/tool_plane_test.ts` (25 tests) now pins ASCK-T v2:
plane string, engine `kono-sovereign-v6-asck2-toolbox`, the 24-tool roster, the
new verbs in the agent-loop scripts, and `session.namespace`.

# Tool Plane (ASCK-T v1) — 2026-11-04

First-class tool support. Until now the router only *forwarded* `tools` /
`tool_choice` / `parallel_tool_calls` and forced the `code` lane when they were
present; nothing on the mesh could actually be called, and nothing was learned
from the calls that went past. `tools.ts` adds an executable tool plane with its
own control kernel, and `main.ts` wires it into dispatch so tool knowledge
compounds across requests instead of being rebuilt per call.

## `tools.ts` — the kernel (pure module, no I/O, no `eval`)
- **Schema subset validator** (`validateJson`): type/enum/const, required,
  properties, patternProperties, `additionalProperties`, items/prefixItems,
  min/max Items, uniqueItems, minimum/maximum (+ exclusive), multipleOf,
  min/maxLength, pattern, format, `default`, allOf/anyOf/oneOf/not, `$ref`/`$defs`.
  Bounded (depth 24, 250k nodes) so a hostile schema cannot hang an isolate.
  Coercion is lossless-only (`"5"`→5, `"true"`→true, scalar→[scalar], enum case,
  inclusive-bound clamp) and every mutation is reported at its JSON pointer.
- **Argument repair ladder** (`parseToolArguments`): native → strict parse →
  fence/prose extraction → string-aware repair (single quotes, bare keys,
  Python literals, trailing commas, truncation, raw newlines, comments) →
  double-decode → scalar salvage. Each rung records what it did, so a repaired
  call is still a *graded* call rather than a silent guess.
- **Registry**: wire-safe canonical ids (`^[a-zA-Z0-9_-]{1,64}$`) with dotted,
  kebab and camelCase aliases folded by one normaliser; a fuzzy resolver that
  either auto-corrects a near miss (≥0.82) or returns ranked suggestions
  (≥0.62), and now puts the suggestion in the error *text* too, because a model
  retrying from the message alone must still see the correction.
- **Sandboxed execution** (`executeTool` / `executeToolCalls`): deadline armed
  *before* the work starts (a polite tool cannot win the race on abort), 128KB
  argument cap, 64KB result cap with truncation flagged, structured error codes
  (`UNKNOWN_TOOL`, `ADMIN_REQUIRED`, `INVALID_ARGUMENTS`, `TOOL_ERROR`,
  `TIMEOUT`, `ABORTED`, `RESULT_TOO_LARGE`).
- **Vendor projections**: one registry → `openai`, `openai-strict` (closed
  schema, everything required), `anthropic` (`input_schema`) and `gemini`
  (`functionDeclarations`, upper-cased types), plus a system-prompt preamble.
- **Skill memory** (`observeToolSkill` / `skillSummary`): per-tool discounted
  Beta posterior and a Kalman filter over ln(latency) with *tool-scale* bounds
  (the kernel's TTFT-shaped filter would clamp a 40µs computation to 50ms),
  reported as Wilson competence floor, Thompson draw, p50/p95/p99, repair rate,
  top error codes and staleness.
- **14 built-ins**: `math_evaluate` (precedence-climbing evaluator, no `eval`,
  AST-cached, 30+ functions incl. `erf`, `norm_quantile`, `lognorm_sf`),
  `math_statistics` (one-pass moments, type-7 quantiles, Freedman–Diaconis
  histogram, Tukey outliers, log-normal fit), `text_similarity`, `text_extract`,
  `json_query` (JSONPath-lite), `json_validate`, `json_transform`,
  `time_convert` (IANA zones, durations, epoch-unit guessing), `crypto_digest`,
  `crypto_id`, `encode_transform`, `encode_jwt`, `random_sample`,
  `router_capabilities`.

## HTTP surface
- **`GET /v1/tools`** — registry with schemas, aliases and learned skill, plane
  totals, the agent configuration, and `wire.tools` projected onto any of the
  four vendor formats. `?schemas=0` slims it; admin-only tools appear only with
  a valid `x-admin-secret` (mirroring `requireAdmin`: no secret configured means
  no admin tier at all).
- **`POST /v1/tools/execute`** — one call (`{name, arguments}`) or a batch
  (`{calls:[…]}`, ≤16), accepting OpenAI nesting or flat keys. Always 200: a
  failing tool is reported per-call with its code, issues and suggestions,
  because that is what a model needs to retry. Skill writes are awaited so the
  response's own `totals` already include the call, and the route is traced
  (`traceparent` honoured inbound and returned).
- **Mesh tools** (`router_catalog`, `router_health`, `router_models`,
  `router_endpoints`, `router_lane`, and admin `router_trace`) expose live router
  state to any model, so "which lane should I use?" is answered with evidence
  instead of a guess.
- `/health` gains a `tool_plane` block and `current_best_tools`; `/v1/models`
  gains the `free:tools` lane. Engine id → `kono-sovereign-v6-asck1-toolplane`.

## Chat integration: an opt-in agent loop
- `"tools": "auto"` (or `kono_tools`, or `x-kono-tools`) attaches the plane's
  built-ins; `kono_tools: "all"` attaches every non-admin tool, and an explicit
  list attaches exactly those. Client declarations are merged first and **shadow
  same-named built-ins** — the plane never hijacks a caller's own API.
- When the router supplied the tools it also runs the loop: execute the calls,
  append the protocol-correct `assistant` + `tool` turns, keep the winning tuple
  selectable, and re-dispatch — up to `KONO_TOOL_ROUNDS` (default 3, clamped
  0–8; 0 is pure passthrough). A round is executed only when *every* call in it
  is a built-in, so a mixed parallel batch is handed back whole.
- Streaming drains a tool round quietly (`collectUpstream`), emits a status
  frame with `choices: []` and `kono.type: "tool_round"`, then streams the real
  answer. Assistant content is never fabricated, and with the loop off the byte
  stream is exactly what it was before.
- A one-line preamble (`toolPreamble`, opt out with `kono_preamble: false`)
  tells small free models the router will execute their calls — measurably the
  difference between a tool call and a guess.

## Compounding intelligence
- Every completion with declared tools is **graded**: each call must name a
  declared tool (the caller's schema wins over the registry's) and its arguments
  must survive the ladder and validate. The verdict feeds the tuple's tool
  posterior (`observeTupleToolStats`: valid → α, repaired-but-valid → half
  credit, invalid → β), stored with the same CAS + optimistic-L1 discipline as
  the model catalog.
- Ranking picks it up: `scoreRecord` adds `toolRoutingBonus = (draw − 0.5) × 0.14`
  when a request is tool-aware, and **exactly 0 with no evidence**, so unproven
  tuples keep being explored rather than being punished for youth. Tool-aware
  requests skip the fast-lane latency sort, because the cheapest tuple is rarely
  the one that emits valid calls.
- Tool-level skill (latency, reliability, repair rate) compounds separately and
  is published on `/v1/tools`, `/health` and through `router_capabilities`.

## Workspace UI
- New **Tools** view: plane KPIs, a sortable registry table (calls, Wilson
  competence, p50/p95, repair rate, admin/pure flags), an expandable row with
  the description, aliases, top error codes and the JSON Schema, a live runner
  that posts to `/v1/tools/execute` (unparsable argument text is sent as-is so
  the repair ladder can be watched working), and a copy button for the wire
  declarations in any of the four vendor formats.
- Chat gains a **router tools** toggle (sends `"tools": "auto"`, or
  `kono_tools: true` alongside client tools) and shows tool rounds: live
  "tool round N · name" while streaming, and "N tool rounds · tools" in the
  message footer. Status frames with empty `choices` are handled explicitly.

## Tests
- `tests/tools_test.ts` (13 tests): validator paths and lossless coercion, the
  full repair ladder, exact reference values for every built-in (SHA-256 of
  `"abc"`, base64 of `"hello ✓"`, Levenshtein, type-7 quantiles, ISO-8601
  durations, `-3^2 = -9`), the execution sandbox, all four vendor projections,
  call partitioning, skill compounding, and the damage-accounting rules
  (declared defaults are *not* repairs, `anyOf` prefers the branch needing the
  fewest repairs, shadows stay the caller's).
- `tests/tool_plane_test.ts` (25 tests, end-to-end through `app.fetch` with a
  mocked registry): both new routes, admin gating, per-call failure reporting,
  bounded execution (deadline enforced, maxItems/maximum clamped, 413 at the
  body limit), skill compounding over HTTP, mesh tools answering from live
  state, the buffered agent loop and its round cap, repaired arguments, failed
  calls returned as tool messages, client passthrough, mixed rounds, shadowing,
  both kill switches, three streaming cases, `free:tools`, and tuple-level
  learning becoming visible to later requests.
- Suite: 36 → 74 passing. `deno task check` now covers `tools.ts` too.

# Workspace UI v2 — 2026-11-04

Front-end only: `index.html` (the operator workspace) and `docs.html` (Scalar
reference). No route, schema or routing-math changes; every existing view, id
and keyboard shortcut still works.

## Mobile-first shell
- Phones get a real app shell: compact glass header (logo, active-view title,
  search, theme, docs, connection chip) plus a bottom tab bar for Chat,
  Architect, Media, Traces and a "More" sheet listing all twelve views with
  icons and one-line descriptions.
- Safe-area aware: `viewport-fit=cover`, `env(safe-area-inset-*)` padding on the
  header, tab bar, sheets and composer, `100dvh` panels, 16px inputs so iOS
  never zooms on focus, 42–44px touch targets under `(hover: none)`.
- Wide data tables become stacked cards below 860px: cells are labelled from
  their `<thead>` at runtime (`annotate()`), so Catalog, Endpoints, Lanes,
  Inspector and Ops stay readable instead of scrolling sideways.
- The chat parameter panel becomes a dismissable bottom sheet on phones
  (scrim, grabber, close button); the command palette goes full-screen; dialogs
  dock to the bottom edge.

## Look and feel
- New design system: Inter + JetBrains Mono, rounded surfaces, hairline borders,
  soft elevation, lime accent with an aurora wash behind the workspace.
- Light / dark / auto theme with a header toggle, persisted in localStorage and
  applied before first paint (no flash). Canvas plots and the trace waterfall
  read their colours from the same CSS tokens, so they repaint with the theme.
- Chat gets a real empty state (logo, tagline, four prompt chips), right-aligned
  user bubbles, a floating "jump to latest" button and a rounded composer that
  glows on focus.
- Reasoning, tool calls and traces restyled; markdown, code blocks and copy
  buttons keep their behaviour.

## Modern-platform plumbing
- View Transitions API between views (desktop, skipped under reduced motion).
- A thin request-progress bar driven by the instrumented `req()` wrapper.
- `?` opens a keyboard-shortcut sheet; `Esc` closes overlays; the palette gains
  theme, shortcuts and new-chat commands.
- Overflow-aware header nav (fades only when it actually scrolls) and the
  active tab is scrolled into view.
- `prefers-reduced-motion`, `(hover: none)` and DPR-aware canvas drawing.

## Dependencies
- hono 4.6.14 -> 4.13.16, @opentelemetry/api 1.9.0 -> 1.10.0 (`deno.json`).
- Scalar reference restyled to the new palette (still 1.76.4, unchanged API).

# Kono Router update — 2026-10-27

Base: GitHub main @ 9aa0877 (the services.json build). Deploy = redeploy the
Deno project with this main.ts; a push alone does not deploy.

## Why text generation was 502ing on production
POST /v1/chat/completions existed and the keyless providers are alive (Kilo
and Pollinations both answered direct test calls), but every lane returned
502 "All promises were rejected". Two dispatch defects:

1. The dispatch race and the canary probe resolved providers with
   PROVIDERS.find ONLY, ignoring the services.json registry providers that
   the ranking admits. Registry candidates (ids services_json_*) instantly
   threw "Provider missing or unconfigured". Since providers moved into
   services.json — and the native Pollinations spec was removed in 9aa0877 —
   most of the catalog could rank but never execute.
2. Waves draw 3-at-a-time from the head of the ranking (9 attempts max) with
   no provider diversity, so one failing provider's tuples (production's
   head was all OpenRouter) burn every attempt while healthy providers are
   never tried.

## Fixes in main.ts
- resolveProviderById(): merged lookup across native PROVIDERS and the
  services.json registry; used by the dispatch race and the canary probe.
  This also makes the 9aa0877 Pollinations removal safe: Pollinations lives
  on in services.json (5 endpoints) and is dispatchable again.
- interleaveByProvider(): ranked lists are round-robined across providers
  before racing, per-provider order preserved.
- Provider circuit breaker: 6 consecutive tuple failures exclude a provider
  from ranking for 5 minutes; its next success clears it.

## New: image generation (OpenAI-standard path)
POST /v1/images/generations  { model, prompt, size, n, response_format }
-> { created, data: [{ url }] } or [{ b64_json }] with response_format=b64_json.
Models (also listed by GET /v1/models):
- kono-image       Pollinations turbo (fast) — primary
- kono-image-flux  Pollinations flux (quality, slower)
- kono-image-horde AI Horde stable_diffusion (anonymous key)
Pollinations failures fall back to the Horde automatically.
NOTE: the image endpoint calls the Pollinations image API directly; it does
not depend on the removed native text spec.

## Page (index.html, new in repo)
Dashboard media tab POSTs {router}/v1/images/generations with the header-bar
API key, shows a spinner, renders data[0].url, sets the download link, logs
to the Inspector tab. Video option marked unavailable (no keyless provider).

## Verified locally against this exact build (with services.json present)
- deno check clean
- GET /v1/models lists kono-image, kono-image-flux, kono-image-horde
- POST /v1/chat/completions with a realistic request -> 200 in ~3s (Kilo);
  canary probe passes; registry loads (334 catalog entries) and registry
  tuples appear in rankings again
- POST /v1/images/generations returns real images via both backends
  (Pollinations 503s are absorbed by the Horde fallback)

## Known wart (pre-existing, not fixed here)
Tiny max_tokens probes (e.g. 16) against reasoning-heavy models return
502 after long wave-burning: the model spends the whole budget on
reasoning, content arrives empty, and verifyCleanText throws POISON_EMPTY.
Realistic budgets (the dashboard/Forge defaults) are unaffected. Worth a
follow-up: treat POISON_EMPTY as a soft failure that returns the truncated
completion instead of failing the candidate.

## Production note
The live deployment failed even a realistic request in ~5.6s (every
candidate rejected almost immediately) while this build answers the same
request locally in ~3s — the deployed code itself is the broken layer.
Redeploying this build is the fix; if it still 502s after redeploy, check
the deployment's OPENROUTER_API_KEY next.

## Addendum — 2026-10-27 (status moved to /health)
2822769 made the router serve this dashboard at GET / itself and moved the
JSON gateway status to GET /health. Every consumer still parsing / as JSON
(the dashboard Sync check, the connector status helper) died with an
"HTML is not valid JSON" parse error.
- index.html: connection test now probes GET /health; a fetchJson helper in
  the Architect/media paths and an HTML guard on the chat stream turn the
  raw parse error into a plain-English message.
- Connector helper (router.py status): falls back to /health when / does
  not return JSON, instead of crashing with a decode traceback.
- main.ts: unchanged by this addendum (the /health route already exists).

## Addendum 2 — 2026-10-27 (unverified tuples no longer top the IQ lanes)
After the redeploy, free:fast and image generation worked on production,
but free:smart / free:code / free:reasoning still 502ed: their rankings are
IQ-sorted, and newly discovered tuples entered the catalog with
iq_verified = 1.0 (full trust) plus an optimistic 900 ms latency prior.
Registry gateways advertising frontier names ("claude-opus-5",
"gemini-4-argon") therefore monopolized the IQ lanes despite never having
served a completion, and every wave burned on them.
- Fresh tuples now start unverified: iq_verified 0.55 (the canary's fail
  value) and a neutral 2500 ms latency prior.
- Sync clamps iq_verified to 0.55 for any tuple that has never succeeded,
  so existing catalogs self-heal without a KV wipe.
- Each real dispatch success raises iq_verified by 0.15 (cap 1.0); the
  canary still sets 1.0 / 0.55 outright on probe results.
Verified locally: after a sync, Kilo natives head the smart/code rankings
and both lanes complete in seconds (previously 502).

## Addendum 3 — 2026-10-27 (rank-time trust clamp)
Addendum 2's demotion ran during catalog sync, but sync skips providers
whose model discovery fails -- the exact population that needed demoting --
so production's IQ lanes stayed clogged after the redeploy (fast and code
recovered; smart/auto/reasoning still 502). The clamp now also applies at
rank time in getRankedCandidates: any tuple with success_count == 0 is
scored with iq_verified capped at 0.55 on every request, regardless of the
stored value or sync state.

## Addendum 4 — 2026-10-27 (rolling hedged race + dashboard overhaul)
Server: the wave race (3 candidates per wave behind 0/250/1300-3000 ms
staggers and a wave barrier) is replaced by a rolling hedged race: first
candidate starts immediately, hedges join at +150/+400 ms, and EVERY
failure instantly launches the next candidate (up to 12 attempts, max 5
in flight) -- a fast 4XX no longer leaves the next attempt unstarted for
~1 s. Catalog sync no longer blocks the request path: with a warm cache
a due sync refreshes in the background (cold start / admin force still
await). Local proof: fast 1.9 s, smart 2.2 s, and an explicit request for
a dead registry model fell through its broken tuples to a working
provider in 2.7 s (previously 7-10 s of waves, usually a 502).
Dashboard: the header and tab nav are merged into one unified top bar
inside a fixed-height app shell (h-screen flex column) -- the bar never
scrolls, and the chat composer is pinned: only the message list scrolls.
Self-hiding panels: the connection bar and the chat Routing Parameters
panel collapse via toggles (state persists; params auto-hide on small
screens). New Plugins tab: a real registry (KonoPlugins.register) with
four working built-ins (Lane Probe, Catalog Sync, Model Ping, Image
QuickGen) plus an Install panel that mounts Architect-generated plugin
code live. New Admin tab: locked until the existing Admin Secret is
verified against the router with a live probe; then status cards, lane
rankings, probe runner, and catalog force-sync.

## Addendum 5 — 2026-10-27 (frontier resilience: escalate, resurrect, salvage)
Three changes so the router expands its choices instead of giving up:
1. Second-wind escalation. When the tier-1 race (12 attempts) exhausts,
   dispatch escalates instead of returning 502: tier 2 widens to the next
   candidates INCLUDING providers in circuit-breaker cooldown (mercy
   attempts; breaker state is a stale snapshot), and tier 3 rescues
   cross-lane to any tuple that has ever completed a request (this lane,
   then the fast lane). getRankedCandidates gained includeCoolingDown /
   verifiedOnly options; every attempt is tracked so tiers never retry a
   tuple. Tier-1 size is env-tunable (MESH_RACE_TIER1_ATTEMPTS). Proven
   locally with tier-1 forced to 1 attempt on a proven-dead tuple: the
   log shows tier 2 engaging (273 candidates) and rescuing the request
   in ~2.2 s.
2. Long-tail resurrection. Of ~1,300 catalog tuples most sit unproven
   (success_count == 0) and the canary only re-tests the top 4. A new
   prober (cron every 10 min, POST /v1/resurrect, Admin tab button)
   walks the least-recently-probed tail with the canary question and
   promotes whatever answers -- verified IQ written back exactly like
   the canary. First local run: probed 4, promoted 1
   (kilo::cohere/north-mini-code:free), correctly buried 3 dead tuples.
3. Salvage, don't discard. A reasoning-only completion (empty visible
   content, full reasoning_content) used to die as POISON_EMPTY. The
   parser now promotes the reasoning into content -- the same promotion
   splitThinkBlock already did for <think> blocks -- and counts it as a
   win. Tool-call responses were already exempt; truly empty responses
   still throw. (Branch is type-checked and mirrors the existing think-
   block behavior; no live reasoning-only response occurred during
   local testing despite several tiny-token attempts.)

## Addendum 6 — 2026-10-27 (the Architect gets hands: tool-use agent)
The Vajra Core Architect was a chat box: one lane call, no abilities. It
is now a real tool-use agent in the page. Protocol: the model replies
with a fenced ```action {"tool": ...}``` block; the page executes the
tool, feeds the result back, and loops up to 6 rounds, rendering each
tool call in the chat. Tools: read_file (the system's real source —
main.ts, index.html, CHANGES.md, services.json, deno.json — paged 300
lines per call), router_health, list_models, list_plugins,
install_plugin (mounts live into the Plugins registry), ping_model,
run_probe and force_sync (admin). New server endpoint GET /v1/source
(admin-guarded, strict allowlist, path traversal rejected) serves the
source files; without the Admin Secret the Architect can still read
index.html (its own page) and use the non-admin tools, and the tab shows
whether admin tools are armed. The system prompt grounds it honestly:
deployments are immutable, plugins are its writable surface, and server
changes must be handed over as patch text, never faked. Verified three
ways: the page's own tool code ran in a Node harness against the live
local server (12/12 checks: parsing, health, source reads, allowlist,
install/list plugins, ping, unknown-tool handling); a live model
followed the action format, consumed a real list_models result and
answered with the true catalog count (277); and it produced a
well-formed install_plugin action for a clock plugin on request.

## Addendum 7 — 2026-10-27 (Architect v2: byte budgets, code navigation, plugin SDK v2)
Fixes from live use. (1) /v1/probe returned raw Promise.allSettled
entries while every consumer (Admin tab, Lane Probe plugin, Architect)
expected {tupleId, ok, passed, ms} — probes misreported as failures.
The endpoint now normalizes results and probe failures carry their
tupleId; all three consumers render PASS / ANSWERED (wrong canary
answer) / FAIL distinctly. (2) read_file was line-capped (300 lines,
14k chars). Reads are now BYTE-budgeted: default 120,000 chars per call
(up to 200,000), whole lines from start_line, with the next start_line
reported — the whole 83 KB / 2,216-line main.ts returns in ONE call.
Source fetches are cached per session. (3) Two navigation tools join
read_file: search_code (regex over a file, line-numbered matches) and
file_map (structural outline — top-level functions/consts, routes,
crons, sections, headings; local-variable noise filtered after testing
showed it drowning the map). (4) The action parser now accepts ```json
fences, bare JSON objects, and trailing commas, and if a reply looks
like an action but does not parse, the loop feeds back a correction and
lets the model resend instead of ending the turn; rounds raised 6 -> 8.
(5) Plugin SDK v2: ctx gains chat, chatStream (SSE), image, models,
health, probe, sync, resurrect, source, and storeFor (persistent
per-plugin storage). Model Ping and Image QuickGen were rebuilt on it,
and a new built-in, Prompt Lab, is a streaming chat app with a model
picker and persisted history that exists purely on SDK calls.
Verified: harness v2 against the live local server — parser variants
4/4, byte-budgeted whole-file read, search, file map, ctx.chat /
ctx.models / ctx.storeFor / ctx.probe all passing; a live model asked
to locate the resurrection probe chose file_map unprompted.

## Addendum 8 — 2026-11-03 (first-token streaming race)
The rolling race awaited FULL completions (`stream:false`) and the client
"stream" was one buffered chunk, so client TTFT == total generation time;
an attempt with no response held an in-flight slot until the 20-30 min
global timeout, and tier escalation could not fire while it did.
- Upstreams are opened with `stream:true` (openUpstream). An attempt wins
  at its first validated tokens (64 chars through the poison guard, or a
  tool call), losers are aborted at that instant, and the winner's
  remainder is piped token-by-token to SSE clients. Bodies that ignore
  stream:true and return one JSON document are sniffed and handled.
- Hedging is model-driven: TTFT per tuple is modelled log-normal (EW
  mean/variance of ln TTFT, new optional record fields; old records derive
  from ewma_ttft_ms). The next attempt launches at the p80/p90/p95
  (fast/smart+code/reasoning) TTFT quantile of the newest attempt, capped by
  the best pending alternative's median, or instantly on a failure.
- First-token deadline: an attempt silent past its p99.9 TTFT (floors
  4 s / 25 s / 90 s) is aborted and penalised, so tiers always progress.
- One in-flight attempt per provider (diversity, no self-inflicted 429s);
  interleaveByProvider, tiers 1-3, breaker and trust clamp unchanged.
- Tool-call stream deltas are merged by index (previously overwritten).
  Upstream finish_reason (e.g. "length") is passed through.
- Salvage preserved on both paths: a reasoning-only completion is
  promoted to content (buffered) / emitted as a content frame (SSE).
- Non-stream: a generation that dies after its first token re-dispatches
  once over the untried pool.
- Hot path: L1 cache is stale-while-revalidate, a cold isolate hydrates
  from KV before deciding a provider sweep is needed, telemetry writes are
  fire-and-forget, and failures update L1 optimistically. Client
  disconnect aborts every upstream attempt.
Verified locally against mock upstreams (fast SSE, slow, JSON-only,
poison 200, hung) plus live Kilo: SSE first frame 315 ms of a 1.1 s
generation in 20 frames; poison-first and hang-first requests answered in
1.2-1.3 s (hang-first was 5.9 s before the median cap); tool-call
fragments merged; stream cancel clean. deno check clean; lint unchanged.

## Addendum 9 — 2026-11-03 (ASCK v1: exhaustive endpoints, never-error requests)

Goal: requests always work, and the router tries **every available endpoint**
before giving up, for **any** requested model id. Two hard bugs stood in the
way, plus a decade-old control heuristic.

### Root causes of "it errored instead of trying everything"
1. `parseServiceJsonRegistry` rejected `authHeader: null` (only string or
   undefined were accepted). 47 of the 100 registry endpoints carry exactly
   that shape, so **nearly half the registry was silently deleted before it
   could ever be ranked or dispatched**. Optional string fields now accept
   null. Coverage went 55 -> 102 configured endpoints (100 registry + Kilo +
   OpenCode).
2. Rankings only contain tuples with a KV record. Endpoints whose `/models`
   discovery fails, returns an empty/foreign schema, or was never synced had
   **no dispatchable candidate at all**. `providerModelHints()` now builds a
   static per-endpoint model ladder from the registry's own `defaultModel` +
   `telemetry.discoveredModels` (plus a universally accepted alias), so every
   configured endpoint always has a candidate with or without KV.
3. Dispatch was capped (12 + 18 + 10 attempts) and could return 502/503.
   `free:fast` also filtered out `iqEffective < 0.50`, and vision lanes
   discarded non-vision tuples.

### New: ASCK v1 — Adaptive Stochastic Control Kernel (`math.ts`)
A pure, dependency-free, O(1)-per-candidate mathematical kernel replacing
the fixed-EWMA + static-Beta heuristics:
- **Scalar Kalman filter over ln(TTFT)** with process noise Q and observation
  noise R. The Kalman gain is the optimal learning rate; posterior variance
  tightens on evidence and re-inflates with staleness (6 h cap), so an idle
  endpoint is never deceptively "confidently fast".
- **Posterior-predictive log-normal quantiles** for first-token deadlines,
  computed with an incomplete-gamma (series + Lentz continued fraction)
  normal CDF/quantile that keeps ~1e-300 tail resolution instead of the old
  A&S 1.5e-7 approximation.
- **Survival-driven optimal hedging**: with k spare arms, P(all pending at t)
  = S(t)^k; solving S(t)^k = theta0 gives the effective tail
  theta = theta0^(1/(1+eta*ln(1+k))), and the hedge delay is the (1-theta)
  quantile. More alternatives hedge no later; kills use the p99.9 predictive
  quantile.
- **Discounted Thompson sampling** (Beta posterior decayed toward uniform
  with a 6 h half-life) + **UCB exploration bonus** + **Wilson lower bound**
  for deterministic rankings + **Gumbel / Plackett-Luce** rank sampling.
  Records gain `log_ttft_updated_at` and `last_success_at` (optional, so old
  KV rows self-heal without a migration).
- **Trigram-Dice + token-Jaccard model similarity** for model-agnostic
  ordering of arbitrary requested model ids.
- **Decorrelated jitter** on cooldown backoff.

### New: four-tier anytime dispatch
1. `mode-ranked` — the ASCK-ranked lane (env `MESH_RACE_TIER1_ATTEMPTS`).
2. `cross-lane-proven` — proven tuples from all four lanes, including cooling
   down providers; `ESCALATION_POLICY`.
3. `full-catalog` — every catalog tuple with breaker/cooldown/vision/IQ gates
   lifted; `WIDE_POLICY` burst.
4. `exhaustive-endpoint-sweep` — every configured endpoint (and up to
   `MESH_SWEEP_MODELS_PER_ENDPOINT`=3 model variants each), round-robined so
   each provider is tried before any provider's second model; burst launch
   (128 slots, one in-flight per provider) with 6-15 s first-token kills.
   This tier intentionally re-attempts earlier tuples with fresh protocol
   negotiation. `tried` is shared across tiers so nothing is double-counted.
Every tier has a hard anytime budget (15-60 / 25 / 25 / 25 s); expiry cuts
only that tier via a portable `combineSignals`, never the request, so
escalation always progresses.

### New: adaptive wire-protocol negotiation
`openUpstreamAdaptive` retries a relay up to 5 rungs — full payload + SSE,
minimal payload + SSE, universal model alias + SSE, minimal + JSON, alias +
JSON — on 400/404/405/415/422/501, `UPSTREAM_ERR`, poison-empty, or JSON
parse failures. `parseDeltas` now self-sniffs SSE, single JSON documents,
JSON arrays and **plain text**, and `extractJsonDelta` normalises the eight
response shapes used across the keyless registry. Poison guard extended to
HTML/error-page bodies; tool-call delta indexing is preserved for SSE.

### New: requests always work
- Malformed/empty bodies are normalised (including `prompt`-only payloads)
  instead of 400ing; no more 502/503 from `/v1/chat/completions`.
- After the full sweep, a **valid 200 OpenAI-shaped completion is returned**
  (JSON or SSE) with `kono.degraded: true`, `X-Kono-Degraded: 1` and an
  honest explanation that no model output was fabricated. Set
  `KONO_STRICT_ERRORS=1` to restore legacy 502 while debugging.
- `/v1/images/generations` tries all three image backends for ANY model id,
  validates that the returned body is really an image, and falls back to a
  locally generated labelled SVG placeholder (also for `b64_json`) instead
  of 502. Missing prompt uses a benign default.
- Rate limiter is now generous and tunable (`KONO_RATE_BURST`=120,
  `KONO_RATE_REFILL`=8/s), so normal clients never get a 429.

### New: observability
- `GET /v1/endpoints` — every configured endpoint, its URL, catalog tuple
  count and model ladder, plus sweep size.
- `GET /health` — coverage, the active control kernel, guaranteed-response
  policy, and the registry load diagnostic.
- `GET /v1/models` — `accepts_any_model: true`.
- Successful responses carry `kono` metadata and `X-Kono-Attempts` /
  `X-Kono-Endpoints` headers.
- Dashboard: connection toast shows endpoint coverage; degraded chat replies
  get an explicit amber banner; Architect prompt/tool docs updated (and
  `math.ts` added to the `/v1/source` allowlist).

### Cleanup
Removed dead resolver/admissibility helpers, `toDelta` (superseded by
`extractJsonDelta`), unused params, and `async`-without-`await` handlers.
`deno check` and `deno lint main.ts math.ts tests/` are both **clean**.

### Verification (fresh KV, fully mocked upstreams — no external network)
`deno task check` clean; `deno lint` clean; `deno task test` -> **20 passed,
0 failed** (8 math-kernel unit tests + 12 end-to-end dispatch tests):
- all 102 configured endpoints POSTed at least once when every upstream is
  dead, with 240 dispatch attempts, and the client still receives HTTP 200
- unknown requested model id answered by a healthy endpoint; streaming
  success emits chunks + `[DONE]`
- streamed degradation remains a valid 200 SSE stream
- 400-on-stream relays rescued by protocol negotiation; plain-text and
  JSON-only bodies accepted; malformed bodies normalised
- image endpoint degrades to a valid placeholder for `url` and `b64_json`
- `/health`, `/v1/models`, `/v1/endpoints` report 102 endpoints / 211 sweep
  candidates

### Deployment note
As before, a push alone does not deploy — redeploy the Deno project with this
`main.ts` + the new `math.ts` + `services.json` present. New optional env:
`KONO_STRICT_ERRORS`, `KONO_RATE_BURST`, `KONO_RATE_REFILL`,
`MESH_SWEEP_MODELS_PER_ENDPOINT` (existing `MESH_RACE_TIER1_ATTEMPTS` kept).

## Addendum 10 — 2026-11-04 (model picker grouped by provider)

`GET /v1/models` returns one row per routable tuple, so the chat model field
listed the same slug once per endpoint ("anthropic/claude-opus-5.5" x3)
interleaved with bare leaf names, and two different code paths rendered the
datalist (boot used raw ids, the Catalog view stripped the provider prefix),
so the picker mixed both styles.

- `groupedModels()` in `index.html` is now the single source for every model
  datalist: one option per routable id, grouped by vendor, lanes then image
  models first, providers alphabetical, names alphabetical inside a group.
- Vendor comes from the id prefix when the slug is provider-qualified, else
  from `owned_by`; registry ids (`services_json_<endpoint>`) are collapsed
  onto their readable vendor so they group with native providers.
- A provider-qualified slug wins over a bare leaf name for the same model,
  and options are rendered with `label="vendor · model"` so the dropdown
  shows the grouping instead of repeated strings.
- `tests/model_list_test.ts` pulls the renderer out of `index.html` and pins
  the collapse/ordering behaviour (5 cases).

## Addendum 11 — 2026-11-04 (grouping understands `provider/subprovider/model:modifier`)

Addendum 10 derived a model's group name from the last `/` segment only, so a
three-part or modifier-pinned slug grouped under its unmodified name and each
routing variant became its own option: `community/MarcosFRG/qwen3.8-flash:paid`
and `community/chigwell/qwen3.8-flash` were listed as two models with the same
label. Real ids arrive in both shapes (`community/<owner>/<model>`,
`<provider>/<model>:free|:paid|:batch|:stable`, …) via `discoveredModels`.

- `leafModelName()` now takes the last `/` segment and then the part before the
  first `:`, so every variant of a model collapses onto one entry — matching on
  the bare model name, exactly as the router's own alias matching does.
- The virtual lanes are excluded from that colon strip: `free:smart`/`free:auto`
  are names, not slugs, so their colon is not a modifier and they must not
  collapse into one "free" option.
- When variants collide, the id kept for the option is ranked rather than taken
  first: provider-qualified beats bare (as before) and an unmodified id beats one
  pinned to a modifier, so the picker offers the slug that keeps every provider
  and routing class in the race.
- `tests/model_list_test.ts` pins the three-part + modifier collapse, the bare
  `model:modifier` case, the unmodified-id-wins rule, and the lane regression
  (8 cases). Note: no Deno in the sandbox, so the suite was run under node with
  a `Deno.test` shim against the same `index.html` slice — 8/8; the new cases
  fail against the pre-change renderer.

## 2026-12-10 — Tool usability and operational settings

- Canonical alias-aware vendor schemas; simpler file help, checked byte pages,
  write previews/no-op handling, opt-in syntax safety, true append alias and
  unambiguous update formats.
- Main-chat output visibility/expansion and configurable bounded display copies.
- Grouped, documented execution/argument/network/host/store/browser timings with
  atomic server validation and preserved admin/endpoint safeguards.
- Defaults reference and source audit generators; coverage exceptions documented
  in docs/tool-settings-audit.md. No review-only features removed.

## 2026-12-10 — Test suite no longer waits on the network

- The full suite appeared to run forever. It was not deadlocked: two live-network
  paths inside otherwise offline tests each waited out real timeouts.
- The SSRF guard resolved DNS for every web-tool call. RFC 2606 reserved names
  (`.test`, `.invalid`, `.example`) can never resolve, but a blackholed lookup of
  one costs 20–30s before failing, so every stubbed `http_request`, `web_fetch`,
  `web_search` and diversity test paid it per call. Reserved names now skip the
  resolver; the literal/private-address checks remain authoritative, so SSRF
  protection is unchanged while `http_request` drops from 45s to 55ms.
- `agent_protocols_test.ts` made real model calls, sweeping the ~100 keyless
  endpoints in `services.json` through four dispatch tiers (~300 attempts, each
  tier spending its whole 10s budget) for ~40s per request — 130s for its 16
  tests. Those tests only assert that an unreachable upstream degrades honestly,
  so `globalThis.fetch` now rejects instantly for them, and the file finishes in
  under a second with the same degraded assertions.
- Whole suite: `deno test --unstable-kv -A tests/` ≈ 2m, 555 passing.
