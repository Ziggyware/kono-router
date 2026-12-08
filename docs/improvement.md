# Source boosting and change history

Open **Settings → Source boosting** (also available from the workspace **Boost** button or a file/folder action menu). Continuous boosting is **off by default**. Explicit **Boost selected scope now** works without enabling continuous runs. Both send source to the configured router/model and may incur charges; they change workspace files, not this router repository. See [configuration](boosting.md) for scope, objectives and profiles.

## Scheduling and eligibility

Continuous mode waits for the idle interval: 120 seconds by default, 30–3,600 allowed. The workspace and Chat must be open, document visible, and chat/build/Auto-fix inactive. Unsaved or stale buffers block runs. Changing the editor, session, router or starting chat prevents stale application. This is a browser feature, not a server daemon.

Supported source: JS/TS/JSX/TSX and module variants, CSS, HTML and JSON. Each file must fit 16,000 UTF-16 characters and an untruncated read. Each file has a persisted budget of **three model attempts**. No justified change, exhaustion, validation failure or conflict pauses that file. **Resume budget (3)** in its editor panel grants three more attempts. **Resume scope budgets** resets bounded selected files, but refuses pending recovery. Reload does not reset budgets. Turning continuous mode off cancels review; a write/check/rollback already underway finishes safety work. Use **Stop** to cancel an explicit run.

## Checks and saves

1. Read and hash-check the saved file; require complete workspace static checks with no existing errors.
2. Persist a baseline/review journal before making the bounded model request.
3. Treat the response as data: unique exact replacements only, within the selected edit/character limits. No model tool execution.
4. For JS/TS, reject syntax errors and new single-file TypeScript diagnostics in a worker. For every supported type, dry-run the replacement through `ws_check.candidate` against the actual project, without writing. Reject new errors **or warnings**. Candidate checking requires readable text files under 512 KiB each and 4 MiB total.
5. Recheck editor identity and workspace signature, persist recovery snapshots, then write with an exact expected content hash.
6. Run complete workspace checks again; regressions cause hash-guarded rollback.

Unavailable/skipped checkers, truncated diagnostics, missing history storage or Web Locks fail closed. The open editor becomes read-only during commit/recovery. Static checks do **not** prove runtime behavior, browser compatibility, security or performance. Target selection guides the model, not an independently verified compatibility matrix. Conservative worker core types can reject otherwise valid modern APIs. Existing preview behavior may execute saved code afterwards; a passing runtime/test suite is not claimed.

## Traversing changes

Open the editor's **Source improvement → history** panel (run-result buttons open the relevant file):

- **Previous / Next** restore actual saved contents, using dirty-buffer/conflict guards and static checks, then pause automation. Rationale and before/after source render as inert text.
- **Recover** reconciles interrupted journals against actual hashes. If the candidate was saved, restore the previous source. Intervening edits block recovery; reload stale editor contents first.
- **Export history** downloads the local record, including pending snapshots.
- **Clear history** requires confirmation, keeps current files and pauses automation. Export first; local recovery copies are permanently removed.

History uses IndexedDB, scoped by router URL/session/path, with at most ten versions per file. Full history pauses runs rather than dropping originals. Browser eviction or another origin/device can lose it; use version control and backups.

Web Locks serialize active workspace boost mutations across same-origin tabs; revision checks protect history updates. File hashes/signatures detect stale data, but workspace tools are **not transactional** across clients. Folder/workspace runs are sequential self-contained file changes, may partially complete, and are not atomic cross-file refactors. Upgrade to server-owned transactional revisions for unattended multi-client work.

## Verification

`node --test tests/improvement_data_test.mjs tests/boost_data_test.mjs`

With the app running and Playwright Core installed:
`CHROMIUM_PATH=/path/to/chromium node tests/improvement_browser.mjs`
`CHROMIUM_PATH=/path/to/chromium node tests/boost_browser.mjs`

Browser suites use mocked model/workspace responses with real workers, compiler, IndexedDB and Web Locks; they do not measure live-model quality. Server candidate checks are exercised separately in `tests/boost_workspace_test.ts`.
