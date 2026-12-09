# Current implementation progress

This is a working status record, not a release certification. It describes the
changes on the current working branch as of 2026-12-08.

## In this work

- **Editor intelligence:** bounded workspace TypeScript/DOM analysis, static
  HTML ID inference, and completions including inline HTML scripts. Inline
  semantic inspection analyzes up to four scripts independently. A global dock
  mirrors the open editor; Ask AI stages the caret snapshot for user review.
  Static HTML IDs are heuristic and source-derived values may be present.
- **Role guidance:** fixed, allowlisted guidance is selected automatically from
  self-reported outcomes. Namespace-scoped versions support history, rollback,
  and resume; KV updates use compare-and-swap. This is not generated skills or
  an independent test of behavioral improvement.
- **Agent workflows:** bounded in-request DAG execution propagates failures and
  passes limited direct dependency summaries as untrusted data. The new run ID
  identifies a seven-day status-only record; `workflow_status` reads it. No task
  text or reports are persisted in that record. Running waves are visible and
  status reads flag possibly stale snapshots without asserting failure; a crash
  or uncooperative runner may still leave `running`. Records do not resume work
  or undo side effects.
- **Peer bridge:** operator-configured MCP accepts bounded SSE until the final
  RPC response; A2A remains JSON-only. The bridge is admin-only and does not
  forward live events or reuse MCP sessions.
- **Evaluation:** `eval_cases` checks supplied text; `eval_agents` runs reviewer
  subagents and grades their returned text. Reviewer tools share the workspace
  and may have side effects. Neither tool establishes factual correctness.

## Verification and open work

- Targeted tests cover the above paths; tests use stubs rather than a live model
  or MCP/A2A peer. No browser verification has been performed.
- The full suite run before the most recent edits returned 385 passed, 10 failed,
  and 22 ignored. Some failures were stale test assumptions around UI bundle
  slices, status wording, pixel response shape, and script counts; those tests
  have since been corrected and rerun. The generated code index was stale.
  Those cases were subsequently investigated and pass in targeted reruns: the
  compiler mock now finds its prompt among system messages, tool-plane assertions
  distinguish learned lessons from the optional preamble and progress from
  completion, and client-owned tool calls no longer emit a false running status.
  A subsequent full Deno suite rerun passed: 402 passed, 0 failed, 22 ignored.
  Ignored tests and live browser/model/peer verification remain outstanding.
- Durable execution/resume, safe retries, transactional restore, independent
  verification and sandboxed model evaluation remain unfinished. The global
  dock mirrors editor state, not semantic analysis of arbitrary app views. Full
  MCP/A2A protocol and live interoperability are not established.
- Automated skill guidance is limited to fixed templates; model-generated skills
  with independent validation remain unfinished. Full end-to-end release
  testing, including desktop/mobile browser accessibility, remains outstanding.

### Forged tool name collisions

Built-in tool names and aliases are reserved against newly forged tools and
against registration of persisted forged definitions. This prevents a stored
`write_file` tool from shadowing the `fs_write` alias. Colliding persisted
records are left intact but skipped with a server log message; an operator can
inspect and retire or rename them. Deploy and restart to clear any previously
registered in-memory collision. This does not repair unrelated forged code:
its JavaScript runs in the router environment, where CommonJS `require` is not
available; use supported `api` capabilities instead.

### Verification audit (2026-12-08)

See [verification-audit.md](verification-audit.md) for the current automated
and Chromium results, fixes, eight skipped external KV tests, and unverified
live/cross-browser behavior. The earlier no-browser note above is historical.

### Recovery and Boost follow-up

Workspace restore now records a discoverable pre-restore safety checkpoint and can recover from a damaged partial workspace via an explicit backup bypass. This improves recovery but is not transactional or safe against concurrent writers; see `agent-capabilities.md`. Boost now distinguishes router/transport failures from rejected model proposals, preserves attempt budgets for interrupted requests, and exposes skip/no-candidate diagnostics. Browser tests use mocked providers; live-provider success is still unverified.

### Durable workflow foundation

The opt-in `durable_workflow_*` journal persists plans and step claims in configured KV and supports explicit continuation and operator reconciliation. This is sequential, in-request execution—not an autonomous worker, automatic crash recovery, transactional side effects or exactly-once execution. See `durable-workflows.md`. Live provider and remote KV interoperability remain unverified.
