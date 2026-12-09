# Boost configuration ecosystem

**Settings → Source boosting** owns the next-run configuration. The workspace **Boost** button selects the whole workspace; file/folder action menus select that path. These actions open configuration, not an immediate paid request. **Preview plan** lists eligible paths and up to 50 skipped reasons. **Boost selected scope now** runs explicitly; **Continuous source boosting** opts into later scheduled runs. See [safety and history](improvement.md).

## Scope and bounds

- **Single file**: exact path.
- **Folder**: descendants recursively, with directory-boundary matching.
- **Entire workspace**: every supported source matching filters, within the run budget.
- A blank path uses the tree selection, then open file. Use **Use selected file/folder** to freeze that selection into the configuration.
- Include/exclude comma-separated globs match full workspace-relative paths. `*` matches within a segment, `?` one character, `**` across directories, and `**/` includes the root. No negation or brace expansion. Default excludes dependency/vendor/build directories, minified JS and lockfiles. Example include: `src/**/*.tsx,src/**/*.css`.
- Runs require a complete listing of at most 1,000 files, process sorted eligible paths sequentially, and cap at **1–25 files** (default 10). Only JS/TS/JSX/TSX/module variants, CSS, HTML and JSON are supported. Oversized/binary/unreadable files are skipped or safely rejected before writes.
- Paused, exhausted, full-history and recovery-needed files are skipped. Failure stops the rest of a run; unchanged candidates pause only that file. Completed earlier files remain applied. **Stop** aborts review, never interrupts required save/recovery safety work.

## Priorities and compatibility

Nine independent integer weights, 0–5: correctness, security, modernization, performance, accessibility, maintainability, testing, architecture and observability. Priorities are ranked in the request. Zero means not targeted, **not permission to weaken correctness/security**. Defaults emphasize modern standards, safety and accessible, maintainable implementations; syntax churn alone is not a benefit.

Targets: existing runtime, stable Web/ES2024, Node 22 or Deno 2. The model must preserve public behavior/APIs and current validation/accessibility, avoid new dependencies, and not assume an API exists in another runtime. Target instructions are advisory; static checks are not exhaustive compatibility certification.

Change depth enforces hard limits on combined old/new replacement characters:

| Depth | Edits | Characters |
| --- | ---: | ---: |
| Focused | 1 | 1,000 |
| Balanced | 3 | 2,500 |
| Deep | 3 | 4,000 |

Additional objectives accept up to 1,200 characters. A model override accepts up to 120; blank uses the chat model. Configurations are frozen per run, so edits apply only to subsequent runs. Folder/workspace context lists planned paths, not all their contents: changes must be self-contained within each file, not coordinated architectural migrations.

## Named profiles and portability

Four built-ins: Modern balanced, Modern web, Correctness and security, Performance and architecture. Built-ins overlay priorities/target/depth while retaining your scope/filters/objectives. Save up to twelve custom profiles containing the full validated configuration. Load, replace by explicit save, or delete a custom profile. Built-ins cannot be overwritten/deleted.

**Export profiles** downloads a version-1 JSON bundle. With no custom profiles it exports the current configuration. **Import profiles** validates every entry before writing, limits bundles to 50 KB/12 profiles, rejects unknown fields/traversal/invalid weights, reserved names and name collisions. Example:

```json
{"version":1,"profiles":{"Accessible web":{"scope":"folder","path":"src","target":"web2024","weights":{"accessibility":5,"modernization":5},"intensity":"focused","maxFiles":5}}}
```

Omitted configuration fields take validated defaults. Names allow letters, numbers, underscores, spaces and hyphens (1–40 characters). Profiles/configuration use browser storage, not cloud synchronization. Scope budget resumption is explicit and bounded, and never deletes history.

Ten bounded run summaries per router/session persist locally, including paths, outcomes and frozen configuration. Interrupted summaries are labeled, not silently resumed. Result buttons open files for Previous/Next/Recover. Configuration contains no API secrets, but objectives/paths and exported history can be sensitive; share deliberately.

### Upstream model unavailable

The router can return an HTTP 200 completion marked degraded when no upstream
model succeeds. Source Boost recognizes this as an upstream failure rather than
parsing it as a proposal. It pauses without changing the source or consuming the
failed proposal attempt; a previously generated comparison candidate is retained.
Check router health or choose a working model, then resume the paused file (or
resolve the retained comparison). This does not fix the upstream outage itself.
