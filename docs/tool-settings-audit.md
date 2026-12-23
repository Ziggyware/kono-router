# Tools, chat output and timing controls

## What changed

The toolbox has 69 canonical operations and 160 compatibility aliases; the
running router also registers 10 mesh/admin operations. The generated settings
reference includes their deadlines too.
The audit found no alias collisions or exact duplicate canonical registrations.
Aliases such as `read_file`/`fs_read` and `apply_patch`/`fs_patch` should not be
presented as separate model choices: all vendor projections now resolve aliases
and emit one canonical schema, even when requested repeatedly under different
names. Redundant `memory_search` alias entries were removed from class-focus
lists. Existing tool names and saved calls still work. `fs_update` and
`update_file` are aliases of `fs_patch`, not new implementations.

No distinct capabilities were deleted. In particular, TypeScript binding-aware
`fs_semantic`, syntactic `fs_find_refs`, indexed repository search, durable
workspace reads, static checks and browser tests have different contracts.
The review-only list in `feature-cut-candidates.md` remains untouched.

## A smaller file-operation decision tree

1. **Read:** `fs_read {path}`. Text uses 1-based `offset`/`limit`; follow
   `next_offset` and retain `sha256` for further reads/edits.
2. **Create/replace:** `fs_write {path,content,expect_sha256:"new"}` creates only.
   For replacement, use the hash from the read. `mode:"append"` appends exact
   bytes. The historical `append_file` alias now actually appends rather than
   falling back to overwrite mode.
3. **Update existing text:** `fs_patch {path,expect_sha256,edits:[{old,new}]}`.
   Use `patch` instead of `edits` for a unified diff. Supplying both is refused,
   rather than silently ignoring one. Line ranges require a current hash.
   Missing/ambiguous/conflicting anchors still refuse the edit; existing syntax
   guards and `dry_run` remain. `fs_update` uses this same implementation.
4. **Preview a write:** add `dry_run:true` to `fs_write`. It returns a candidate
   hash, byte count, diagnostics and a bounded diff without touching files,
   timestamps or quota. `syntax_safe:true` optionally refuses erroneous text
   writes; the default remains compatible with existing callers. Identical
   writes are no-ops. Preconditions are checked again immediately before saving
   after asynchronous diagnostics. These checks are not a distributed database
   transaction or rollback guarantee across processes.
5. **Read binary/large data exactly:**
   `fs_read {path,byte_offset:0,byte_length:16384,encoding:"base64"}`.
   Byte offsets are zero-based, half-open, and bounded pages fetch only the
   intersecting storage chunks. Valid length: 1–262144 bytes (default 16384).
   Follow `next_byte_offset`, pass the first page's `sha256` as `expect_sha256`,
   and restart if the file changes. Decode each base64 page and concatenate
   **bytes**, not base64 strings. In auto mode an invalid/split UTF-8 page is
   returned as base64, never silently repaired. Explicit utf8 mode refuses a
   split character. UTF-8 BOM bytes are preserved in byte mode. EOF returns an
   empty page and null continuation. Byte paging and nondefault line paging
   cannot be mixed. Existing whole-file binary reads retain their old cap.

The actual tool-result budget can truncate a very large page; prefer small
pages or deliberately increase `KONO_TOOL_RESULT_BYTES`/the caller's result
budget within the fixed 1 MiB ceiling. The durable file-size/quota ceilings
have not been increased.

## Chat output: two independent layers

Tool cards already include actual tool responses in SSE and buffered chat.
This update makes the amount configurable and preserves escaping, honest
pending/unavailable/empty labels, and explicit truncation markers.

**Device preferences** (Settings → Preferences → Chat · Tool output):

Tool calls render as one disclosure under the response that produced them.
The transcript shows the answer text and a single line such as
`▸ 2 tool calls · fs_read, fs_write`; opening it lists one collapsed row per
call, and opening a row shows its request and response as code blocks.

- `toolOutputChars`: integer **0–64000**, default **4000** UTF-16 characters
  per call body. 0 hides request and response text, not status/errors. Applies
  to old and new cards immediately. Pretty-printed JSON is also clipped to this
  bound, and tool arguments are separately capped at 4000 characters.
- `toolCallsExpanded`: boolean, default **false**. Open the per-message tool
  list automatically instead of one click per response.
- `toolOutputExpanded`: boolean, default **false**. Open every call row inside
  the list automatically, so request and response appear without a further
  click. Off keeps one summary line per call.

**Server metadata capture** (deployment variables `KONO_CHAT_TOOL_*`, read live; non-secret):

- `KONO_CHAT_TOOL_RESULT_CHARS`: **0–64000**, default **4000**, per response.
- `KONO_CHAT_TOOL_ROUND_CHARS`: **0–256000**, default **16000**, across a round.
  Must be at least the per-response limit. Calls consume this in execution-log
  order; later responses can have no remaining display budget.
- `KONO_CHAT_ASSISTANT_INTERIM_CHARS`: **0–64000**, default **8000**, for a
  quiet assistant display copy. Normal streamed text is not duplicated.
- `KONO_TOOL_RESULT_BYTES`: **256–1048576**, default **65536**, caps the actual
  tool result returned to the model/API, **not just its display copy**. Explicit
  caller result budgets take precedence within the existing safety ceiling.

A local preference cannot recover text omitted by a server capture limit.
Display copies do not change full server-side model history or add duplicate
messages. Lowering limits does not erase saved/exported content; tool output
can contain private workspace data. Hiding output is not an access-control or
redaction mechanism.

## Timing controls and precedence

The [complete settings reference](tool-settings-reference.md) lists every
registered setting, default, valid integer range, unit, explanation and related
controls. The authenticated editor includes search. The existing configured
admin-secret guard, strict endpoint identity, optimistic revision checks,
all-or-nothing validation and startup-value restore are preserved. Changes
are nonpersistent and apply to one process only. For persistent values, use
hosting environment variables and restart/redeploy.

- **Chat/routing:** the shared run wall budget (`KONO_RUN_WALL_BUDGET_MS`),
  the first-token SLO (`KONO_CHAT_TTFT_SLO_MS`), the admit/widen phase windows,
  sweep width, first-token attempt floor/ceiling per mode, hedge minimum/maximum
  delays and the bench/quarantine bounds are grouped by concern on the Server
  settings screens (Routing · Performance · Reliability). The shortest
  applicable deadline wins. Heartbeats show transport liveness; they never
  extend a generation deadline. (The tier ladder and its knobs were deleted in
  the v2-only cutover.)
- **Every static registered tool:** `KONO_TOOL_<CANONICAL_NAME>_TIMEOUT_MS`,
  1–900000 ms, default from its ToolSpec (4000 ms if unspecified). Explicit
  execution timeout overrides this; parent cancellation still wins. Forged
  tools retain their own definition/deadline contract instead of creating
  arbitrary environment-editor keys.
- **Declared duration arguments:** defaults and lowerable maxima are exposed
  for timeout_ms, wait_ms, max_ms, cache_ms, cache_seconds, ttl_seconds, ttl_ms,
  interval_ms, delay_ms and settle_ms where the schema declares a numeric
  default/maximum. These appear **with that tool's execution deadline**.
  Examples: app_debug wait, app_test total, app_runner long poll and HTTP
  request/cache durations. Explicit valid arguments override defaults;
  schema validation refuses values above a lowered ceiling. Vendor schemas
  reflect live values. A maximum cannot be raised above its shipped safety
  limit. Default must not exceed maximum; change dependent fields together.
- **Network/discovery:** registry/provider sync, candidate probes/audits,
  upstream error-body reads, embeddings, peer requests/cleanup, web search and
  fetches, generated-tool probes/proposals, image requests/polls/downloads and
  retry waits have separate explained controls.
- **Verification:** server result polls, runner freshness, probe refresh,
  heartbeat checks, retention and stale-request age are grouped. Probe max age
  cannot exceed retention. Poll delays do not extend enclosing tool budgets.
- **Delegation/host/compiler:** per-team member, workflow step, evaluation
  case, host lane/chunk/tool/planner and compiler defaults are configurable.
  Workflow stale age must be at least the step budget; stale is not proof of
  failure. Parent budgets and explicit caller limits still apply.
- **Store/cache/recovery:** cache refresh ages, web/generic cache lifetimes,
  checkpoint/observation/protocol/decision retention, feedback acceptance,
  provider-breaker cooldown, CAS retry delays/jitter and external SQL retry
  waits are configurable. Feedback age cannot exceed decision retention.
  New TTLs affect new writes, not existing stored expiration timestamps.
- **Browser:** 50 named timing preferences cover activity and comparison
  refresh, streamed-message saving, request/analysis/capture deadlines,
  workspace watching/building/checking/reporting, runner load/settle/result
  waits, test-step/unit deadlines, long-poll/backoff, notices, long-press and
  download cleanup. Isolated test frames receive numeric timing values
  explicitly. Controls have units/defaults/ranges; polling floors avoid
  impractically rapid network loops. Existing editor suggestion and network
  inactivity preferences remain. Changing an already-running interval requires
  reload; new one-shot work reads current values.

### Dependency examples

- Raise app_debug wait default and ceiling together; leave its execution
  deadline above the wait plus static-check/network overhead, and keep the
  chat total above the full intended turn.
- Keep browser runner long-poll wait below its server argument ceiling and
  execution deadline. Device and server settings are separate scopes; a
  server transaction cannot validate preferences on another device.
- Keep browser test load/settle/step/result waits within app_test's overall
  timeout, and leave room for result posting. A keepalive does not prove
  model/tool progress and does not reset any of these total limits.

## Audit coverage and deliberately fixed values

Run `deno task timing:audit` for JSON or
`deno task timing:audit --markdown > docs/timing-sites.md` for the source-site
inventory. It scans runtime TS/JS roots, timer calls, named durations and root
cron/cache/store modules. This is a review aid, not a formal proof that every
numeric literal expresses a setting. The inventory also contains metrics and
caller-provided deadlines, which are not defaults to be globally overwritten.

The following are **not claimed to be newly editable**:

- Calendar/unit conversion constants, timestamps, elapsed-time telemetry and
  scheduling yields (`setTimeout(...,0)`) are semantic values, not user waits.
- CSS animation/transition durations and example recipe snippets are
  presentation/example data, not operational deadlines.
- Platform `Deno.cron` schedules in main.ts remain fixed (30-minute canary,
  10-minute tail resurrection, hourly tool evolution). Live rescheduling needs
  a separate lifecycle-aware change; the environment editor does not pretend
  to reschedule them.
- Hard safety ceilings, minimum runtime timer resolution, request-supplied
  test-step waits/probe max_ms expectations and algorithmic learning/scoring
  constants retain their existing contracts. Per-call duration inputs are
  settings on their request, not blanket global overrides.
- Some policy-derived cooldown classifications, legacy exported default
  constants, route retention details and optional preflight sub-budgets remain
  visible in the audit rather than falsely advertised as live-editable. A
  future pass should review these individually; this update is broad but not
  a claim that every time-related value in the repository is now adjustable.

No live browser/provider/deployment verification is claimed by source tests.
