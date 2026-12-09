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

The existing pinned TypeScript 5.9.3 parser/checker runs locally in a dedicated worker, with a bounded workspace snapshot and the official ES2022 and DOM declarations, including WebGL types. Relative imports, workspace ambient declarations, package metadata and nearest tsconfig/jsconfig baseUrl and paths can resolve when present in that snapshot; installed or remote packages are not fetched. This is not a project language server, debugger, or proof of runtime correctness. Types may therefore be incomplete (including `any` for unavailable context). JavaScript, JSX, TypeScript, TSX, their module-file variants, and inline JavaScript in HTML are supported. Other languages retain the existing syntax highlighter and an explicit syntax-only message. Syntax errors also use this fallback rather than displaying speculative semantic relationships.

Analysis is debounced 180 ms, limited to 100,000 UTF-16 source characters, and canceled on a newer edit or file switch. A 15-second deadline terminates stalled work. Source text stays in the browser; only fixed same-origin worker/compiler/type assets are requested. Scrolling does not reparse source. The worker is reused between completed analyses and terminated when its editor is replaced or closed.

The compiler is served from the existing npm dependency at `/ui/editor-typescript-5.9.3.js`, not a CDN or another vendored copy. The browser library uses `/ui/editor-lib.browser-5.9.3.d.ts`, assembled from the pinned compiler package; ES5 and DOM assets are fallbacks. The roughly 9 MB uncompressed compiler first load is lazy and version-cacheable; a missing local package, blocked worker, or timeout leaves editing and syntax colors intact. Keep the versioned asset name and the compiler import-map version synchronized when upgrading TypeScript. A deployment that does not expose local npm package files will show syntax-only mode.

Upgrade to a full project language service when complete dependency-aware types or diagnostics are required; add an explicit debugger integration before displaying live runtime values. Do not silently substitute inferred initial values for executed values.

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

## Find in the workspace

The editor Find bar searches the current buffer with previous/next controls.
Search workspace uses semicolon-separated path filters, with a trailing `/` or
`\` for folders and `!` for exclusions. For example,
`foo\;*.cs;!bin\` searches `.cs` files under any `foo` folder except those
under a `bin` folder. Patterns without a slash match file basenames or folder
segments anywhere; paths containing slashes are workspace-relative. `*`, `?`,
and `**` globs are supported. Folder inclusions are ORed with one another, as
are file inclusions; folder and file groups must both match, and any exclusion
wins. Paths are case-sensitive. Text matching is literal, with optional match
case, whole-word, and semicolon-separated terms that exclude matching lines.
Ctrl/Command+Enter searches the workspace.

The open file's unsaved buffer is included in search results. Search considers
up to the first 1,000 listed files and 16 MB of matching files, skips binary
files, and displays at most 300 matching lines. It reports omitted, unavailable,
or unlisted files; results are not a guarantee of complete workspace coverage.

Use Ctrl/Command+F in the editor to open Find, F3 or Shift+F3 to move between
current-file matches, and Escape to close it. A single-line selection seeds the
query. Filter and matching options are saved locally on this device; search
text itself is not saved by Find. Selecting a result in the already-open file
moves the caret without reloading or discarding its unsaved buffer. Opening a
result in a different file retains the existing unsaved-edit confirmation.

## Local code suggestions

For JS/TS files, the **suggestions** toolbar button toggles local completions;
the setting is saved on this device. Suggestions open while typing a prefix or
member access, or on Ctrl/Command+Space. Use Up/Down and Tab or Enter to choose,
or Escape to dismiss. A stale response is discarded if the buffer or caret has
changed. Completion uses a same-origin TypeScript worker, the open buffer, up
to 120 bounded workspace JS/TS and project metadata files, plus the official ES2022 and DOM declarations; it does not send
source to a model or execute code. It currently inserts simple identifiers only:
there are no automatic imports, snippets, signature help, automatic external package
downloads, or non-JS/TS language servers. Files over 100,000 characters and worker
failures do not provide completions. Test changes as usual; suggestions are not
proof that code is correct.

The DOM library models standard browser APIs, including WebGL contexts and
constants, from TypeScript declarations rather than a hand-maintained list.
User-defined enums and declaration files can also resolve within the loaded
workspace snapshot. These are browser-oriented defaults: project-specific
`tsconfig` library selection and inheritance, installed package types outside the workspace, ES2023+ libraries, and
missing or oversized declaration files are not automatically loaded. If the
DOM asset fails to load, suggestions report that browser types are unavailable.

## Appearance and performance settings

Settings → Appearance offers a custom interface palette independent of the
editor. Settings → Code editor offers explicit light/dark/follow-app and custom
syntax palettes, editor font size, line height, displayed tab width, suggestion
delay, and separate toolbar/inspector and suggestion-popup colors. Each section
has its own reset. Settings are stored locally; custom colors can make text
hard to read. Displayed tab width does not change indentation inserted as spaces.

The suggestion popup is positioned near the caret and moves with editor scroll.
The compiler worker starts when a supported file opens and its language service
is reused across edits. Cached workspace files are used immediately; missing
files load in the background, so initial suggestions can be incomplete until
those reads finish. The first compiler load and large projects can still take
time. The 80 ms default debounce can be adjusted in editor settings.

## Interface component preferences

Settings → Appearance configures interface and code/data fonts, focus outline,
and status colors (when the custom interface palette is enabled). Settings →
Interface components independently enables custom colors for navigation, your
messages, assistant messages, the message input, and workspace file tree and
console. It also controls chat text size and spacing, input corner radius, and
workspace tree and console sizing. These styles affect the router interface,
not content inside the sandboxed preview. On touch-sized layouts the tree keeps
at least a 36-pixel row height.

Settings → Code editor also controls editor font family, automatic pairs,
automatic indentation, popup width, and the number of suggestions loaded per page.
Disabling automatic pairs does not change the explicit symbol toolbar. All
preferences apply locally and are validated; use the reset button in the relevant
section to restore that section without discarding others. Custom color choices
can reduce contrast; check text, focus indicators and state colors in both
light and dark app themes. Some specialized visualizations and legacy components
still use their own styling and do not expose individual settings.

Member completions trigger on `.` and continue after the first typed character.
For large types, scroll the suggestion list or use arrow keys to reveal more
(up to 1,000 matches); type a prefix to narrow the list. Inserting a suggestion
replaces the identifier around the caret. If no members can be inferred, the
popup reports that rather than inventing properties: add a JS JSDoc or TS type,
or ensure the imported declaration is in the bounded workspace snapshot. This
is not yet a full language server and does not support package typings outside
the loaded workspace or arbitrary other programming languages.

### Workspace type resolution

Semantic inspection and completion prioritize the current file, nearby project
configuration, direct imports and workspace declaration files in a snapshot of
at most 120 files and 2 MB; individual files over 100,000 bytes are skipped.
The nearest `tsconfig.json` or `jsconfig.json` contributes `baseUrl` and
`paths` only; `extends`, project references and other compiler options are not
loaded. Workspace `package.json` metadata and declaration files, including
`node_modules` files actually stored in the workspace snapshot, may resolve
package imports. Nothing is installed or fetched from a package registry.
Partial snapshots are reported in the inspector; truly missing or inaccessible
types remain unknown rather than being fabricated. The saved-workspace agent
`fs_semantic` tool has separate, more limited resolution.

Completion also works inside inline JavaScript `<script>` elements in HTML. For
literal `document.getElementById("id")` and `document.querySelector("#id")`,
completion and JS/TS semantic inspection can infer an element type from static IDs in HTML files in the bounded
workspace snapshot, allowing browser declarations to infer canvas WebGL and 2D
context members. This is a best-effort workspace heuristic: HTML files are not
proof of which page runs a script, dynamic markup and selectors are not inferred,
and IDs with conflicting element tags are ignored. HTML entities in IDs and
external or non-JavaScript script bodies are not analyzed as inline scripts.
Semantic inspection analyzes at most four inline scripts independently, so
cross-script globals can remain unresolved; invalid scripts are skipped. Context creation can
still return null at runtime; suggestions do not guarantee a context exists.

### Global semantic dock and Ask AI

The header’s semantic inspector button opens an optional top- or bottom-positioned
dock across app views. It mirrors the current open editor’s local analysis and
clears when the editor closes; it does not analyze chat or other view contents.
The dock position and visibility are saved locally. Ask AI stages the current
caret’s bounded semantic detail in the composer when available, including partial
snapshot and unsaved-buffer status. Review the staged text before sending: it
may include source-derived values, and inferred types are not runtime proof.

## Line numbers

The workspace code editor displays logical line numbers in a fixed gutter. The
numbers follow edits and vertical scrolling, expand for longer files, and align
with the first visual row when soft wrap is enabled. The gutter is decorative
for assistive technology; the textarea remains the editable control. Numbered
rows are rendered for the whole file, so very large files can be slower to edit.
