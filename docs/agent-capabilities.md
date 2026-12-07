# Agent capability additions

Implemented 2026-12-07. This document describes the new workspace safety and planning tools; it does not claim that agent-supplied evidence is executed by the router.

## Workspace checkpoints and restore

`ws_checkpoint({label?})` snapshots all current workspace files, including binary bytes, using the tenant-scoped toolbox store. It returns `{id, label, sig, at, files, bytes, expires_in_seconds}`. Snapshots expire after seven days and the five newest are retained. Snapshot data uses the store's chunked-value format and each file's content hash is checked while the snapshot is taken.

`ws_restore({id, expect_sig})` restores that checkpoint byte-for-byte. Get `expect_sig` from a fresh `fs_list` immediately before calling restore. Restore refuses if the current signature differs, if the checkpoint is incomplete, or if content hashes/signatures do not match. It verifies the full checkpoint before removing current files, removes files created after the checkpoint, and returns both the previous and restored signatures. The explicit signature is an optimistic concurrency guard, not a transactional lock: a simultaneous writer or storage failure during the final remove/write sequence can still leave a partially restored workspace. For risky work, take a fresh checkpoint before restoring.

Both tools are available in the default automatic tool set and the tool-plane core. They are scoped through the existing tenant namespace; no snapshot is globally addressable.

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
- A storage/runtime failure during restore's final sequence is not atomic; inspect `fs_list`, then restore again using its current signature or recover from a new checkpoint.
- Missing acceptance evidence or unfinished dependencies prevent a task's transition to `done`; the task remains unchanged.
- Acceptance evidence is a workflow guardrail, not a trusted proof system.

## Verification

`tests/tools_test.ts` covers text and binary restore, stale-signature refusal, removal of files added since a checkpoint, dependency readiness/cycle rejection, and acceptance-evidence gating. The full Deno toolbox suite must be run in a Deno-capable environment before release; this coding sandbox did not have Deno installed.
