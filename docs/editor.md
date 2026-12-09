# Semantic workspace editor

Open a JavaScript or TypeScript file in Workspace → Code. Syntax text colors show token kinds; additional tint bands and line patterns show source relationships without changing the editable text or character spacing.

- **Tint:** a binding and its references share a band. Four theme colors are reused, so tint alone is not a unique identifier. Moving the caret onto a symbol outlines only that exact binding's occurrences, including correct lexical shadowing.
- **Solid underline:** declaration.
- **Dotted underline:** read/reference.
- **Double underline:** assignment/write.
- **Wavy underline:** read and write, such as `+=` or `++`.
- **Dashed underline:** property access/key.
- **Literal tint and text color:** strings/regex/template text, numbers, and boolean/null literals have separate token-kind treatments. Comments and punctuation remain quieter.

The inspector beneath the legend displays the selected token's role, inferred type, declaration line, and literal initializer where available. A mutable variable's initializer is explicitly an **initializer**, not its current value. Calls, computed expressions, imported values, and absent initializers remain unknown; the editor never evaluates source code. The inspector is an accessible live output and the textarea retains its normal keyboard/selection behavior. Token bands can be turned off with the pressed-state button; this preference is saved on this device.

## Analysis boundary

The existing pinned TypeScript 5.9.3 parser/checker runs locally in a dedicated worker, with the open file and the official ES5 core declarations, but without imported files or newer platform declarations. This is not a project language server, debugger, or proof of runtime correctness. Types may therefore be incomplete (including `any` for unavailable context). JavaScript, JSX, TypeScript, TSX, and their module-file variants are supported. Other languages retain the existing syntax highlighter and an explicit syntax-only message. Syntax errors also use this fallback rather than displaying speculative semantic relationships.

Analysis is debounced 180 ms, limited to 100,000 UTF-16 source characters, and canceled on a newer edit or file switch. A 10-second deadline terminates stalled work. Source text stays in the browser; only fixed same-origin worker/compiler/type assets are requested. Scrolling does not reparse source. The worker is reused between completed analyses and terminated when its editor is replaced or closed.

The compiler is served from the existing npm dependency at `/ui/editor-typescript-5.9.3.js`, not a CDN or another vendored copy. The ES5 declarations use a second fixed asset, `/ui/editor-lib.es5-5.9.3.d.ts`. The roughly 9 MB uncompressed compiler first load is lazy and version-cacheable; a missing local package, blocked worker, or timeout leaves editing and syntax colors intact. Keep the versioned asset name and the compiler import-map version synchronized when upgrading TypeScript. A deployment that does not expose local npm package files will show syntax-only mode.

Upgrade to a project language service when cross-file/import-aware types or diagnostics are required; add an explicit debugger integration before displaying live runtime values. Do not silently substitute inferred initial values for executed values.

## Verification

- `deno test -A tests/editor_semantic_test.ts`: binding identity, shadowing, assignment patterns, private fields, static values, JSX/templates/regex/Unicode ranges, malformed/oversized input, and the pinned asset response.
- With the app running and Playwright Core installed: `CHROMIUM_PATH=/path/to/chromium node tests/editor_browser.mjs`. This also runs `editor_visual_checks.mjs`: source escaping, caret inspection, band preference, newer edits, unsupported languages, 4.5:1 rendered token contrast, desktop/mobile overlay metrics, scroll/wrap behavior, and worker-unavailable fallback.

## Semantic rename

The editor's rename action previews a TypeScript language-service rename for a function-local JavaScript or TypeScript variable or parameter. It resolves lexical bindings rather than replacing matching text, including shadowed names and shorthand properties. The confirmation lists changed lines (up to eight, each clipped to 160 characters); the resulting edit changes only the open buffer and must be saved separately. Revert the buffer before saving if the preview or result is wrong.

This is deliberately **not** a project-wide refactor. Imported and top-level bindings, unsupported languages, syntax errors, files over 100,000 characters, and new names already present in the file are refused. The conservative name-collision check can reject safe changes. Analysis uses a same-origin worker and does not send source to an external service. If the compiler or worker is unavailable or times out, no edit is applied. Rename cannot account for string-based reflection, dynamic evaluation, or external consumers; inspect and test changes before saving.

Run `node --test tests/editor_refactor_test.mjs` with TypeScript 5.9.3 installed to exercise the rename planner.

## Automatic source boosting activity

Source boosting remains opt-in in Settings → Source boosting. When enabled, it runs against the configured scope after the idle interval, while the workspace is open and the tab is visible. It does not replace unsaved or stale editor contents. The workspace activity bar shows planning, model requests, validation, saving, rollback and run outcomes when those stages occur; Stop interrupts work where safe, while an in-progress write or recovery finishes safely. File progress counts completed files, not verification coverage.

An automatic run with no eligible files waits until the scope or workspace listing changes, or file budgets are resumed, instead of repeatedly planning the same empty scope. Use Settings → Source boosting → Preview plan to inspect skipped files. Per-file history is local to the browser and is not a backup. Static checks cannot prove runtime behavior; review changes and test the application.

Source-boost history retains up to ten checkpoints per file. When adding a checkpoint to a full history, it keeps the original and currently selected checkpoints and removes the oldest other intermediate checkpoint. Export history before it fills if every intermediate version is needed. The current baseline is kept until a proposed change passes the existing static checks and is saved; it is not a claim that the latest version is globally the best. The three-attempt budget and recovery journal still apply.

Boost planning checks the complete workspace listing, rejects duplicate or invalid entries, and rechecks the session and selection after asynchronous history reads. Within the run file limit, it prioritizes eligible files with fewer prior attempts, then sorts ties by path. A stop or workspace change during planning cancels the run before file work starts. A run interrupted during planning is retained in local run summaries.

## Editor colors

Settings → Code editor selects a Visual Studio–inspired palette (following the app's light/dark theme), the original app colors, or a custom palette. The custom background, text, keyword, string, number, comment, and function/type colors are stored in browser preferences; Restore preference defaults resets them. Custom colors are not automatically contrast-checked. The semantic renderer colors comments and resolved function/type names where available; unsupported or invalid files continue to use the syntax-only fallback.

## Semantic inspector controls and navigation

The editor toolbar can turn local semantic analysis off or on and dock its
inspector above or below the editor. Both choices are stored on this device;
turning analysis off cancels queued work and retains syntax-only highlighting.
For resolved JavaScript/TypeScript symbols, **go to def** now prefers the
compiler-resolved declaration in the loaded workspace snapshot. If no semantic
location is available it falls back to the existing name-based search. The
**references** action uses symbol identity for occurrences in the open buffer,
so shadowed bindings are distinguished. It shows at most 300 results and does
not claim workspace-wide coverage. Rename remains restricted as described above.
Compiler resolution is bounded by the loaded files, and external packages,
dynamic behavior and runtime values may be unresolved. Agent code-index tools
remain separate from this browser analysis; unsaved editor buffers are not
implicitly sent to them.

Boost's idle countdown is reset by edits, not cursor movement or unrelated
preference changes. Its saved-file, tab visibility and conflict checks still
apply; the displayed countdown includes the post-run cooldown.

## Starting Boost and comparing proposals

Turning continuous boosting on skips the initial idle interval; subsequent
runs still honor the idle interval and cooldown. **Boost selected scope now**
starts planning immediately even when continuous mode is off. Both paths still
require an open, visible workspace, a saved non-stale editor, and no conflicting
chat/build/safety operation; these conditions are not bypassed.

A manual run generates up to three independent proposals per eligible file from
the same saved original, using any remaining three-attempt budget. It validates
candidates without writing them and stores the original and results in local
history. Open a file's Source improvement panel to see the original and each
candidate's changed lines, then choose a valid candidate or keep the current
file. Duplicate, unchanged, or rejected proposals are labeled rather than
presented as valid alternatives. Applying a choice rechecks the original and
workspace and uses the existing write/recovery journal. After applying or
keeping the original, automation for that file is paused until its budget is
resumed. Interrupted comparisons remain in local history; this is not a backup.
Static checks cannot establish which candidate is best or prove runtime behavior.
Automatic continuous runs retain their existing one-proposal application flow.
