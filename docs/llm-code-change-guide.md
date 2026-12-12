# Kono Router — concise code-change guide for LLMs

Use this as a map, not a substitute for reading the target code. Confirm the current branch and worktree first; paths and generated indexes can drift.

## Product and runtime

Kono Router is a Deno + TypeScript Hono service that exposes an OpenAI-compatible chat API, dispatches requests across model/provider endpoints, runs router-owned tools, and serves a browser dashboard. It also exposes tool, agent, community, image, learning, conversation, and trace APIs. The browser is plain HTML/CSS plus ordered classic JavaScript bundles; it is not a module-bundled SPA.

- Runtime entry: `main.ts` — middleware, route registration, scheduled work, app export.
- Main project commands: `deno task start`, `deno task dev`, `deno task check`, `deno task test`.
- App shell: `index.html`; styles: `ui/dashboard.css`, `ui/workspace.css`; UI scripts are loaded in a deliberate order near the end of `index.html`.
- Configuration/import mappings: `deno.json`; shared contracts/constants: `types.ts`, `constants.ts`.

## Request flows

```text
POST /v1/chat/completions
  -> routes/chat.ts (orchestrator)
  -> routes/chat/setup.ts (normalize request, scope, select tools, start trace)
  -> engine/providers + engine/ranking (candidate selection)
  -> engine/dispatch/* (upstream requests, SSE/JSON decoding, validation/failover)
  -> routes/chat/buffered.ts or routes/chat/stream.ts
  -> tool rounds via engine/dispatch/normalize.ts + tool-plane/execute.ts
  -> learning/verdict/gate where applicable
  -> JSON or SSE response, trace_id/traceparent
```

```text
POST /v1/tools/execute
  -> routes/tools.ts normalizes one call or a batch
  -> engine/dispatch/normalize.ts runs each call in a trace span
  -> tool-plane/registry.ts resolves the name
  -> tool-plane/args.ts parses/repairs arguments
  -> schema/validate.ts + schema/repair.ts validate/coerce against tool schema
  -> tool-plane/execute.ts runs the tool with capability-scoped context
  -> toolbox/* performs the operation
```

`main.ts` applies CORS, body-size limits, rate limiting, API-key/free-tier behavior, then registers route groups. Keep middleware/registration order intact. Route modules export `register...()`; add new routes in the corresponding module and register it from `main.ts` in the appropriate order.

## Where to make common changes

| Change | Canonical files |
|---|---|
| HTTP endpoint | `routes/<area>.ts`; route registration/middleware in `main.ts`; API contract in `openapi.json` when public |
| Chat request or agent loop | `routes/chat.ts`, `routes/chat/{setup,buffered,stream,state,idle}.ts`, `routes/dispatch/*`, `engine/dispatch/*` |
| Provider/model discovery or ranking | `engine/registry.ts`, `engine/providers/*`, `engine/ranking.ts`, `engine/core.ts` |
| Add/change a built-in tool | `toolbox/<area>.ts` or `toolbox/<area>/*`; register/export through `toolbox/index.ts` and `tools.ts` as appropriate; test in the matching `tests/tools_*_test.ts` area file |
| Tool argument/schema/wire behavior | `tool-plane/{args,execute,registry,projections,partition}.ts`, `schema/{validate,repair,helpers}.ts`; vendor compatibility tests in `tests/tools_test.ts` |
| Workspace files, edits, checks | `toolbox/files/{tools,store}.ts`, `toolbox/edit.ts`, `toolbox/check/*`, `toolbox/project.ts`; HTTP/UI dispatch in `routes/tools.ts` and `ui/workspace*.js` |
| Persistence or session scope | `state.ts`, `kv-store.ts`, `toolbox/store.ts`, `routes/conversations.ts`, `util.ts` (`toolNamespace`) |
| UI request inspection/traces | `trace.ts`, `routes/traces.ts`, `ui/core.js`, `ui/core-layout.js`, `ui/traces*.js` |
| Tests | `tests/*_test.ts`; browser-workspace UI tests are under `tests/workspace_*` |

`CODE_INDEX.md` and `.code-index/` are generated navigation aids and may be stale on a newly rebased branch. Search the source (`rg`) before trusting an index; after source edits run `deno task index` and check with `deno task index:check` when the index is maintained in the change.

## Core contracts and invariants

### Tools

- Canonical tool registration is centralized. Tool names exposed to providers must be wire-safe; aliases normalize to a canonical name.
- Tool argument flow is **parse → repair → schema validate/coerce → execute**. Preserve detailed errors; do not silently invent required arguments or ambiguously convert multi-item arrays into strings.
- Vendor schemas differ. `tool-plane/projections.ts` projects the common registry to OpenAI, OpenAI strict, Anthropic, and Gemini formats. Test every changed projection.
- Tool handlers receive injected `ToolContext`/`ToolCaps`; use scoped stores, `ctx.signal`, and capability APIs instead of ambient state. Keep tenant/session boundaries.
- Stateful tools are ordered within batches so write-then-read works; pure tools may run in parallel. Adjust `STATEFUL_TOOL` classification if a new tool mutates state.
- The workspace edit tool is `fs_patch`. It accepts either `edits: [{old,new}]` / line ranges or a unified diff in `patch` with `@@` hunks. It is single-file, atomic, supports `expect_sha256`, syntax checks, and `dry_run`. Do not weaken path checks or stale-write protection.

### Persistence

- Shared backend order in `state.ts`: configured Turso/libSQL → Deno KV → in-process memory fallback. Memory is volatile; do not describe it as durable. Current UI/storage status exposes backend and durability scope.
- `toolbox/store.ts` scopes tool data by namespace and chunks large values for KV. Workspace files are manifests plus bytes/chunks; preserve integrity hashes, quota, and session namespace behavior.
- Conversation persistence uses a versioned manifest/chunk approach in `routes/conversations.ts`; readers must not observe partial writes. Local browser storage is a fallback/cache, not a substitute for durable server storage.
- Session identity is supplied by `x-kono-session` (with legacy header fallbacks). Changing normalization or key construction can orphan existing user data; treat as a migration.

### Traces and request visibility

- `trace.ts` records a bounded in-memory span ring and mirrors spans to OpenTelemetry. `routes/traces.ts` exposes admin-protected list/detail/live-SSE routes.
- Tool executions should be child spans of their request and carry bounded request/response I/O when safe. Do not add secrets or unbounded payloads to attributes; trace bodies are for authorized inspection.
- Browser `req()` calls are recorded in the Inspector (`ui/core.js`, `ui/core-layout.js`); trace links should preserve the trace ID from `traceparent`.

### Browser UI

- Scripts are classic scripts sharing globals. Their HTML load order is an implicit dependency graph; avoid converting/reordering a file without tracing consumers.
- Workspace files live in server-side virtual storage and are accessed through tools. The browser preview runs in a sandboxed iframe with a parent bridge; validate message source and keep preview code away from privileged parent APIs.
- UI storage writes can fail (quota/security); surface failures instead of swallowing them. Keep preview runtime errors and normal dashboard/API errors in their respective reporting paths.

## Safe change workflow

1. `git status --short` and `git branch --show-current`; preserve existing user changes and stay on the assigned branch.
2. Trace the behavior from route/tool/UI entry point to implementation and tests. Use `rg` and inspect adjacent code before editing.
3. Make the smallest cohesive change in the canonical module; update public schemas/prompts/examples/OpenAPI and tests together when behavior is externally visible.
4. Test by layer: targeted test first, then relevant suite; normally run `deno task check`, `deno task test`, `git diff --check`, and (if applicable) `deno task index:check`.
5. Inspect `git diff` for contract changes, data migrations, secret exposure, tenant leaks, race/partial-write behavior, and unbounded trace/log data. Report tests that could not run; never claim success without results.

If Deno is unavailable, run static syntax checks and narrowly scoped Node tests only where the modules/tests support it; label these as partial verification, not as a substitute for Deno integration tests.

## Architectural notes

- Learning, provider ranking, tool skill scoring, forged tools, and speciation persist state and can affect later production behavior. Keep exploratory/admin mutations gated and test session/provider impact.
- `host/` and `compiler/` are separate higher-level orchestration paths; avoid duplicating the core dispatch/tool logic when possible.
- Public API compatibility matters: tool names, aliases, schemas, request/response shapes, session keys, and OpenAI-compatible semantics are contracts. Prefer additive changes and explicit migrations over silent renames or deletion.
