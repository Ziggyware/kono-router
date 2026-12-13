# Agent capability additions

Implemented 2026-12-07. This document describes the new workspace safety and planning tools; it does not claim that agent-supplied evidence is executed by the router.

## Workspace checkpoints and restore

`ws_checkpoint({label?})` snapshots all current workspace files, including binary bytes, using the tenant-scoped toolbox store. It returns `{id, label, sig, at, files, bytes, expires_in_seconds}`. Snapshots expire after seven days and the five newest are retained. Snapshot data uses the store's chunked-value format and each file's content hash is checked while the snapshot is taken.

`ws_checkpoint_list()` lists retained tenant-scoped checkpoint metadata, including automatic safety checkpoints; it does not expose file contents. Checkpoints, including safety checkpoints, expire after seven days, and retention is limited to five. Creating more checkpoints can evict an older safety checkpoint; export or back up important data separately.

`ws_restore({id, expect_sig})` verifies the target, then captures a safety checkpoint of the current workspace before removing files. The successful response includes `safety_checkpoint`, which can be restored to undo the operation. After a failure during mutation, the error identifies that checkpoint; after a crash or timeout, use `ws_checkpoint_list` to find it. Obtain a fresh `fs_list.sig` before restoring it. An interrupted restore can leave an unreadable partial workspace; in that case restore the safety checkpoint with `without_backup: true` explicitly. This skips the current-state backup and can permanently discard current data, so use it only when recovery requires it. Quota is recalculated after the partial manifests are removed.

The expected signature and safety backup are **not a transaction or lock**. Concurrent writers can race the restore, a process may continue after a tool timeout, and storage failure can still leave partial files or prevent recovery. Stop other writers and use an external backup; inspect the workspace after failures. A pre-restore backup failure prevents the destructive phase. Snapshot validation is hash-based, but cannot guarantee a consistent snapshot against arbitrary concurrent writes.

All three tools are available in the default automatic tool set and the tool-plane core. They are scoped through the enforced tenant namespace; no snapshot is globally addressable, and restoring a checkpoint that belongs to another namespace is refused with `NAMESPACE_DENIED` rather than silently reporting it missing.

## Acceptance evidence on task-board steps

`task` add/update accepts:

- `acceptance`: up to 20 unique, non-empty criterion strings (each at most 240 characters).
- `verification`: up to 20 `{criterion, evidence}` records, with evidence up to 500 characters.

A task with acceptance criteria cannot transition to `done` until each exact criterion has a non-empty evidence record. The board reports recorded criteria as `verified`, and the completion response includes `completion_evidence_recorded`. `agent_team` task settlement applies the same criteria gate: a report must contain a check equal to the criterion or starting with `criterion:`; otherwise the bound step settles to `blocked`, with the missing criterion in its note. Evidence is supplied by the caller/agent (for example, a test command and result); the board validates presence and criterion matching only. It does **not** execute tests, inspect artifacts, or independently establish that the evidence is truthful. Tasks without acceptance criteria keep the previous behavior.

## Dependency-aware task ordering

`task` add/update accepts `depends_on`, an array of up to 50 existing task ids (unique prefixes are resolved to canonical ids). The task board rejects self-dependencies and cycles. A task is considered actionable only when all dependencies are marked `done`; `task list` reports `ready_count`, each task's `blocked_by` ids, and chooses `next` from actionable pending/active tasks. Completing a task while one of its dependencies is unfinished is rejected. This is dependency-aware planning and readiness reporting, not an automatic parallel scheduler or agent-team DAG executor.

## Failure semantics and recovery

- Expired or pruned checkpoint IDs fail with `checkpoint not found or expired`.
- Stale restore signatures fail before workspace mutation; obtain a new `fs_list.sig` and re-confirm.
- Checkpoint integrity failures fail before workspace mutation.
- A storage/runtime failure during restore is not atomic; stop writers, inspect `fs_list`, and restore the disclosed or listed safety checkpoint with the current signature. Use `without_backup` only if a damaged partial workspace prevents the safety backup.
- Missing acceptance evidence or unfinished dependencies prevent a task's transition to `done`; the task remains unchanged.
- Acceptance evidence is a workflow guardrail, not a trusted proof system.

## Verification

`tests/tools_workspace_test.ts` covers text and binary restore, stale-signature refusal, removal of files added since a checkpoint, dependency readiness/cycle rejection, and acceptance-evidence gating. The full Deno toolbox suite must be run in a Deno-capable environment before release; this coding sandbox did not have Deno installed.

### Search result diversity

The `web_search` tool accepts `diversify: true` to prefer different hostnames before repeating a hostname. It returns `engines_answered`, `engines_failed`, and `engines_empty`; failed engines make a search partial, and partial results are not cached. Different hostnames do not guarantee independent ownership, evidence, or perspectives. The default remains fused relevance order (`diversify: false`).

### Explicit output evaluation

`eval_cases` evaluates supplied text against case-sensitive `exact`, `contains`, `not_contains`, and `starts_with` assertions. It reports per-check and per-case results without echoing the supplied outputs. It accepts at most 50 cases, 200 checks, and 200,000 total input characters; empty substring checks are rejected. It does not run a model, execute code, or establish factual correctness. A passing result is only as meaningful as its assertions. Tester, reviewer, and researcher team roles can call it.

`eval_agents` runs up to five reviewer subagent tasks sequentially and evaluates
returned text using the same assertions. It validates all cases before starting
and does not return output text. Reviewers run with their normal tools in the
shared workspace: this is not sandboxing and tools can have side effects. It
requires a subagent runner and may consume model time and tokens. Failed calls
fail their case; matching text is not independent proof of factual correctness.

### Configured MCP and A2A peers

The admin-only `peer_list` and `peer_rpc` tools call **operator-configured** JSON-RPC peers; they do not accept arbitrary URLs. Configure `KONO_PROTOCOL_PEERS` as a JSON array, for example:

```json
[{"name":"local-mcp","protocol":"mcp","url":"http://127.0.0.1:3000/mcp"},{"name":"remote-agent","protocol":"a2a","url":"https://agent.example/a2a","token_env":"KONO_PEER_TOKEN_AGENT"}]
```

If needed, set the named `KONO_PEER_TOKEN_*` environment variable separately. Never place a token in the URL or config JSON. Configuration permits private and loopback addresses intentionally; an operator must only configure trusted endpoints. An authorized admin can call configured methods without per-action approval, and remote calls may have side effects. `peer_list` does not expose URLs or tokens. Responses are untrusted. Redirects are rejected, requests and responses are bounded, and the bridge does not forward caller credentials.

This is a limited JSON-RPC bridge, not a complete MCP or A2A client: only the listed methods are supported. MCP event streams are consumed up to a bounded final JSON-RPC response, not forwarded live; A2A streaming is not supported. For an MCP server requiring initialization, set `"mcp_session": true` on its peer entry. Each call initializes a fresh session, sends the initialized notification, performs the requested call, and attempts to close the session afterward. JSON and bounded MCP event-stream responses are accepted; session cleanup is best-effort and sessions are not reused. This mode has not been verified against a live MCP server. The tool is admin-only and is not automatically exposed to ordinary agent requests. Locally configured endpoints refer to the **server's** network namespace, not a browser's localhost.

### Role observations and bounded automatic guidance

`skill_catalog` summarizes namespace-scoped `agent_team` observations, and tool skill records are namespaced per tenant: the same tool name in two namespaces has two independent skill records, and a cross-namespace access is refused with `NAMESPACE_DENIED` rather than silently returning empty. Task text
is not stored and observations expire after 30 days. Counts are limited to a
200-record store-order sample and reports are self-reported, not independent
verification.

Role guidance is automatically selected from three fixed, code-reviewed templates
using the ten most recent recorded role reports. After at least three samples,
three incomplete/failed reports select blocker guidance; otherwise three reports
without checks select verification guidance; otherwise the baseline is selected.
The active template is applied to subsequent subagents in that namespace, without
per-update approval. No model-generated instructions or task text are promoted.
`skill_history` shows up to 30 versions; `skill_rollback` selects a retained
version and pauses automatic updates, and `skill_resume` re-enables updates with
a fresh sample. Changes use atomic KV updates where KV is configured; without KV,
state is process-local and is lost on restart. Storage errors leave the team run
intact but may prevent updates. Version validation checks the allowed template
and stored shape; it is not an independent behavioral evaluation and does not
establish that guidance improved results. `agent_team` and `agent_workflow` reports feed these updates; ordinary chat
results do not.

### Restartable workflow journal

An opt-in persisted, explicitly continued sequential workflow journal is available alongside the existing in-request workflow. It records claims before execution and requires operator reconciliation for ambiguous interruptions. It does not run in the background, guarantee exactly-once actions, or fence external side effects. See [durable workflows](durable-workflows.md) for usage, storage privacy, recovery and limitations.

### Dependency-aware agent workflows

`agent_workflow` executes up to 12 role-scoped subagent steps as a DAG, with at
most four concurrent steps per wave. Each step has an `id`, `role`, `task`,
optional `depends_on` IDs, and optional `model`. The complete graph is checked
for unknown, duplicate, self-referential, and cyclic dependencies before any
step starts. A prerequisite is considered done only when its runner succeeds and
its structured report says `done: true`; failed or blocked prerequisites block
all descendants, while unrelated branches continue. Step start/end events are
emitted through the existing event hook.

Tasks share the workspace and receive bounded, explicitly untrusted summaries of direct prerequisite reports; summaries can omit entries if they exceed the limit. Verify claims independently and avoid conflicting concurrent edits. Status
and reports are self-reported and do not independently verify work. This is an
in-request executor, not a durable workflow engine: it writes a namespace-scoped
status record for seven days (KV when configured, otherwise process-local), but
provides no restart, retry, task-board settlement, automatic reviewer, or automatic
rollback. `workflow_status` reads the record by run ID; its step snapshot shows
pending, running, done, failed, or blocked. Updates are persisted before and after
a wave, not continuously for each agent. `freshness` is `recent`,
`possibly_stale` (a running record with no update for over 330 seconds),
`unknown` (missing or future timestamp), or `terminal`. Age reflects the last
stored update, not proof of life: recent records may be interrupted and old ones
may still be active. The 330-second threshold is a heuristic based on a 300-second
per-step deadline plus grace; it does not mutate the record, mark it failed, or
retry it. No task or report text is stored. Cancellation signals running agents;
if a final wave returns after cancellation, the record is marked cancelled rather
than done. An uncooperative runner or crash can still leave a running record, and
side effects already made are not undone. Stopping depends on the runner honoring
cancellation. Use an
explicit reviewer step and workspace checkpoints where appropriate.

### Saved-workspace semantic navigation

`fs_semantic({path, line, column})` gives agents TypeScript-resolved quick
information, definitions and up to 200 references at a 1-based UTF-16 position.
It uses the current tenant's **saved** JS/TS workspace, verifies source hashes
and the workspace signature during analysis, and fails rather than silently
indexing a subset when more than 120 source files or 2 MB are present. It does
not load external packages or standard libraries, evaluate code, or see unsaved
editor buffers; unresolved or dynamic references can be missed. The returned
workspace signature can be checked before edits. Builder, debugger, tester and
reviewer subagents can use it, subject to their existing file permissions.
The editor’s Ask AI action stages a bounded local semantic snapshot at the caret in the chat composer when one is available, including its status and unsaved-buffer flag. The user can review it before sending; it is approximate untrusted workspace data and is not a runtime observation. The agent’s separate `fs_semantic` tool still sees only saved files.
