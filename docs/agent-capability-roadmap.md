# Agent capability roadmap — handoff brief

Status: open. Written 2026-12-07, immediately after the agent-runtime work merged
(commits `3aaa6e6`, `c2777a4`). This is the starting point for whoever picks the
work up next; nothing below is implemented unless it says so.

## 1. What just landed (do not redo)

| Area | Where | What it does now |
| --- | --- | --- |
| Execution protocol | `engine/request-policy.ts` | workspace is the default; first action is a tool call; task-board plan then `agent_team` for independent steps; no visible plan preamble |
| Tool-first contract | same file | tasks are recorded before delegation; no visible plan preamble or contradictory first-action rules |
| Plane preamble | `tool-plane/projections.ts` (`PLAN_DISCIPLINE`, `WORKSPACE_DISCIPLINE`, `TEAM_DISCIPLINE`, `NO_NARRATION`) | task-board plan without a visible preamble, workspace as convention, delegation after task recording |
| Reasoning boundary | `engine/dispatch/reasoning.ts`, `routes/chat/{stream,buffered}.ts` | workspace/artifact turns do not expose reasoning; reasoning-only completions trigger failover |
| Deliberation stall | `engine/stall/signals.ts` (`DELIBERATION_RE`), `detect.ts`, `turns.ts` | a turn that ends weighing the workspace is re-driven with tool calls required |
| Capability-scoped agents | `toolbox/team.ts` (`ROLE_TOOLS`, `ROLE_MODEL`, `toolsForRole`), `engine/mesh/subagent.ts` | role tool set is declared via `kono_tools`; declaration is enforcement |
| Structured reports | `toolbox/team.ts` (`REPORT_CONTRACT`, `parseAgentReport`), `toolbox/types.ts` | agents return `{files, checks, open, done}`; parsed, never guessed from prose |
| Self-verification | `toolbox/team.ts` (`reviewBrief`, `verify` param) | a builder team gets a reviewer pass, verdict returned as `verification` |
| Plan durability | `toolbox/task.ts` + `agent_team.task_id` | plan lives on the task board; bound steps settle to done/blocked from the report |
| Tests | `tests/execution_protocol_test.ts` (17), `tests/stall_test.ts` (24), `tests/host_routing_test.ts` (12) | all green |

## 2. Invariants to preserve

1. The declared tool list is the permission. Never re-add tools "for convenience" to a read-only role.
2. `parseAgentReport` is the only path from an agent reply to structured facts. Do not parse prose.
3. `agent_team` must stay unavailable at depth ≥ 1 (`engine/dispatch/normalize.ts` only injects `subagent` at depth < 1; `routes/chat/setup.ts` filters it by `x-kono-depth`). Recursion is a budget bug.
4. A turn must never end on narration. `engine/stall/*` owns that guarantee; new prompt text must not re-introduce preambles.
5. Rule numbering in `engine/request-policy.ts` is load-bearing (rules are cross-referenced by number). Add, do not renumber.

## 3. Work items, in the order they should be attempted

### A. Code-intelligence tools — implemented 2026-12-07

The plane exposes all eleven code-index operations through `toolbox/code_index.ts`: `code_overview`, `code_feature`, `code_file`, `code_query`, `code_symbol`, `code_routes`, `code_split_plan`, `code_dependencies`, `code_tests`, `code_audit`, and `code_cycles`. They are in auto-tool selection, the preserved core, and builder/debugger/reviewer/tester capability sets; researcher remains repository-blind. Responses are UTF-8-safe and capped at 4 KiB, with the index fingerprint and cached-index freshness state at the front. Tests cover MCP parity, chat exposure, registered execution, and route/symbol acceptance cases.

- **Freshness semantics**: `stale=true` means the persisted cache was missing or did not match the current repository fingerprint; the tool serves a live rebuild and reports its fingerprint. `stale=false` means the on-disk cache matched. The fingerprint covers source files, UI load order, OpenAPI contents and indexer rules.
- **Fresh-cache cost**: each request reads and hashes the current source files to verify the fingerprint, but reuses cached AST records, embeddings and postings without rebuilding them. A stale/missing cache pays the full AST and embedding build once; cache writes are best-effort so read-only deployments still receive the correct live result.

### B. Acceptance evidence on plan steps — partial, implemented 2026-12-07

`toolbox/task.ts` now requires matching, non-empty caller-supplied evidence for each declared acceptance criterion before a task can move to `done`. This is a workflow guardrail, **not** an executable predicate: unlike the original proposal below, the board does not run `ws_check` / `app_test` / `app_debug`, and evidence is not independently proven. See `docs/agent-capabilities.md`.

- **Current implementation**: `acceptance[]` and `verification[]` on task records; completion is refused unless each exact criterion has supplied evidence. Team settlement does not yet invoke checks or enforce these criteria.
- **Grammar**: keep it tiny and closed — `ws_clean`, `tests_pass`, `runtime_clean`, `http:<path>=<status>`. Anything else is a validation error, not a new language.
- **Acceptance**: a step with `accept: "tests_pass"` cannot reach `done` while `app_test` has failures; the settled record names the failing check.
- **Risk**: `app_test` needs a connected browser runner (`toolbox/project.ts`). Treat "no runner" as `unverified`, never as pass.

### C. Workspace checkpoints and `ws_restore` — implemented 2026-12-07

- **Anchor**: `toolbox/files/tools.ts` and the chunked tenant-scoped KV store; `ws_checkpoint` / `ws_restore` are exposed in default auto tools and tool-plane core. Manual checkpointing is implemented; automatic checkpoint before each `agent_team` batch is not.
- **Acceptance**: covered by new tests for byte signatures, binary data, TTL response, tenant-scoped storage and stale-signature refusal. Final restore mutations are not transactionally atomic.
- **Risk**: storage growth and cross-tenant leakage. Namespace strictly with `toolbox/store.ts` prefixes; cap snapshot count per session.
- **Failure mode**: an agent restoring over a teammate's concurrent edits. Restore must take a signature and refuse if the workspace moved.

### D. Sandboxed shell

The one true capability gap: 31 tools, no exec. Agents cannot build, install, or run anything.

- **Anchor**: new `toolbox/sandbox.ts`; `CLASS_TOOL_HINTS.code` already names `"shell"` in `host/build.ts` and gets nothing today.
- **Scope**: `builder`, `debugger`, `tester` only. Wall clock, output cap, per-tenant CPU/network policy, no persistent processes.
- **Acceptance**: `deno --version` runs and is capped; a 10-minute command is killed at the limit; no network unless explicitly allowed; output truncated with a resume offset.
- **Risk**: arbitrary code execution and exfiltration. Decide the policy before the feature: which binaries, which network egress, what quota. Do not ship it default-on.

### E. Background jobs

- **Anchor**: `Deno.cron` already used in `main.ts:129`; job records in KV named by session; `agent_team({background: true})` returns a job id.
- **Acceptance**: a background team survives the HTTP response, exposes progress (`stage`, per-agent events), and can be cancelled; jobs expire.
- **Risk**: orphaned jobs burning free-tier quota. TTL plus a hard cancel.

### F. Budgets in tokens and cost

- **Anchor**: the ledger (`host/ledger.ts`) already counts model calls; upstream `usage` needs to be threaded through `engine/dispatch/*` and surfaced in the `kono` meta block.
- **Acceptance**: a team result reports `{tokens, usd, per_agent[]}`; a request over budget stops cleanly with a note, not a mid-stream failure.

### G. Dependency-aware task readiness — partial, implemented 2026-12-07

- **Anchor**: `toolbox/task.ts` supports existing-task dependencies, cycle rejection, `blocked_by` and next-action selection.
- **Acceptance**: dependency readiness and cycle rejection are tested. The task board does not yet execute a DAG or schedule agents concurrently; the proposed builder/tester team scheduler remains open.

### H. Episodic learning for role/model choice

- **Anchor**: `learning/` (posteriors per model × task class), `ROLE_MODEL` in `toolbox/team.ts`.
- **Acceptance**: after N team runs, role→model choice is sampled from the learned posterior with an exploration floor, and the shadow table stays as the prior.

## 4. Verification in this sandbox

Deno is not installed. These run here:

```bash
node --experimental-strip-types tests/execution_protocol_test.ts   # 17
node --experimental-strip-types tests/stall_test.ts                # 24
node --experimental-strip-types tests/host_routing_test.ts         # 12
```

These do not (they import `hono` through `main.ts`): `tests/tool_plane_test.ts`, `tests/dispatch_test.ts`, `tests/request_policy_test.ts`. Run them under real Deno (`deno task test`) before claiming a change is complete. Anything touching `engine/mesh/subagent.ts` also needs one live sub-agent round — the request body uses `kono_tools`, not `tools`, and that path is reasoned from `routes/chat/setup.ts` + `host/intake.ts`, not executed in the sandbox.

## 5. Definition of done for any item above

Clean `ws_check`, existing suites still green, the new contract covered by a test in `tests/`, `CHANGES.md` entry at the top, and no new preamble text that makes the agent talk about itself.
