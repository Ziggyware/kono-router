# Workspace code editor

Open a file in Workspace → Code. Syntax colors come from the local
highlighter; **adornments** and **rules** are computed locally over the open
buffer (no worker, no network) by `ui/editor-scan.js`, `ui/editor-adorn.js`,
and `ui/editor-rules.js`. Everything is overlay-only — no overlay changes
font, padding, or text geometry, so the caret stays exactly on the glyphs.

## Adornments

With **Editor adornments** enabled (Settings → Code editor), the editor shows:

- a caret-line highlight and an active line-number row;
- bracket matching when the caret is on/adjacent to a bracket (strings and
  comments are skipped);
- same-word occurrences, context-aware: a plain identifier matches plain
  uses, a `.property` matches properties, and an object `key` matches keys
  and plain uses (strings/comments excluded, capped at 200 boxes);
- indent guides, and a ruler column (default 80; the
  `editorRulerColumn` preference, where `0` turns it off and always wins
  over EditorConfig);
- a status readout (`Ln …, Col … · N lines`, selection size, a safely
  evaluated value for numeric expressions / known consts — computed by a
  small parser, never `eval` — string lengths, and array/object item
  counts) plus a findings count.

**References** lists occurrences of the word at the caret in the open file
(up to 300). **Go to def** searches the loaded workspace by name; it is not
compiler-resolved.

## Rules

`ui/editor-rules.js` runs cheap checks over the buffer and draws findings
as underlines (`⚠` count in the status readout; click it for the list):

- trailing whitespace, long lines (beyond `max_line_length`), TODO/FIXME/XXX
  markers, missing final newline — warnings;
- mixed tabs+spaces indentation — error; tab indentation when EditorConfig
  prefers spaces — warning.

Settings → Code editor → **Editor rules** turns this off. A workspace
`.editorconfig` (first one found) is parsed as a bounded subset:
`indent_style`, `indent_size`, `tab_width`, `max_line_length`,
`insert_final_newline`, `trim_trailing_whitespace`, with per-key section
specificity. Not supported: `{a,b}` brace globs, `root=true` cascading,
nested configs, or `unset`. `indent_size`/`tab_width` also feed the
indent unit used by Tab.

## Smart actions and editing keys

The **actions** button (and keyboard) provides context transforms that
preserve the native undo stack (`ui/editor-actions.js`,
`ui/workspace-kit-editor.js`):

- `Ctrl/Cmd+Shift+D` duplicate line(s); `Alt+↑/↓` move line(s);
- **Extract selection to const** — only for a whole expression at a
  statement boundary on one line; asks for the name in the inspector,
  refuses invalid/duplicate names;
- **Toggle quotes** for the string at the caret (caret on a quote works;
  strings with escapes or the other quote are refused);
- **Wrap selection in try/catch** (JS/TS only);
- Tab in leading whitespace advances to the next tab stop; pasting
  multi-line text reindents later lines to the caret line's indentation.

## Rename

The editor's rename action previews a TypeScript language-service rename
(`ui/editor-refactor-worker.js`) for a function-local JavaScript or
TypeScript variable or parameter. It resolves lexical bindings rather
than replacing matching text, including shadowed names and shorthand
properties. The confirmation lists changed lines; the resulting edit
changes only the open buffer and must be saved separately.

This is deliberately **not** a project-wide refactor. Imported and
top-level bindings, unsupported languages, syntax errors, files over
100,000 characters, and new names already present in the file are refused.
If the compiler or worker is unavailable or times out, no edit is applied.
Run `node --test tests/editor_refactor_test.mjs` with TypeScript 5.9.3
installed to exercise the rename planner.

## Local code suggestions

For JS/TS files, the **suggestions** toolbar button toggles local
completions; the setting is saved on this device. Suggestions open while
typing a prefix or member access, or on Ctrl/Command+Space. Use Up/Down
and Tab or Enter to choose, or Escape to dismiss. A stale response is
discarded if the buffer or caret has changed. Completion uses a
same-origin TypeScript worker (`ui/editor-completion.js`), the open
buffer, up to 120 bounded workspace JS/TS and project metadata files,
plus the official ES2022 and DOM declarations; it does not send source to
a model or execute code. There are no automatic imports, snippets,
signature help, or downloads. Files over 100,000 characters and worker
failures do not provide completions.

The DOM library models standard browser APIs, including WebGL, from
TypeScript declarations. User-defined enums and declaration files can
resolve within the loaded workspace snapshot. Project-specific
`tsconfig` library selection and inheritance, installed package types
outside the workspace, and missing/oversized declaration files are not
automatically loaded. If the DOM asset fails to load, suggestions report
that browser types are unavailable.

Semantic inspection shortlist: completion prioritizes the current file,
nearby project configuration, direct imports and workspace declaration
files in a snapshot of at most 120 files and 2 MB; individual files over
100,000 bytes are skipped. The nearest `tsconfig.json`/`jsconfig.json`
contributes `baseUrl` and `paths` only; `extends` and other compiler
options are not loaded. Nothing is installed or fetched from a package
registry. Missing types remain unknown rather than being fabricated. The
saved-workspace agent `fs_semantic` tool has separate, more limited
resolution.

Completion also works inside inline JavaScript `<script>` elements in
HTML. For literal `document.getElementById("id")` and
`document.querySelector("#id")`, completion can infer an element type
from static IDs in HTML files in the bounded workspace snapshot — a
best-effort heuristic: dynamic markup is not inferred, IDs with
conflicting tags are ignored, and at most four inline scripts are
analyzed independently.

## Find in the workspace

The editor Find bar searches the current buffer with previous/next
controls. Search workspace uses semicolon-separated path filters, with a
trailing `/` or `\` for folders and `!` for exclusions. Patterns without
a slash match file basenames or folder segments anywhere; paths
containing slashes are workspace-relative. `*`, `?`, and `**` globs are
supported. Paths are case-sensitive. Text matching is literal, with
optional match case, whole-word, and semicolon-separated terms that
exclude matching lines. Ctrl/Command+Enter searches the workspace.

The open file's unsaved buffer is included in search results. Search
considers up to the first 1,000 listed files and 16 MB of matching files,
skips binary files, and displays at most 300 matching lines.

Use Ctrl/Command+F in the editor to open Find, F3 or Shift+F3 to move
between current-file matches, and Escape to close it. A single-line
selection seeds the query. Filter and matching options are saved locally
on this device; search text itself is not saved by Find. Selecting a
result in the already-open file moves the caret without reloading or
discarding its unsaved buffer.

## Editor colors and appearance

Settings → Code editor selects a Visual Studio–inspired palette
(following the app's light/dark theme), additional modern palettes, or a
custom palette. Custom background, text, keyword, string, number,
comment, and function/type colors are stored in browser preferences;
custom colors are not automatically contrast-checked.

Settings → Appearance configures a custom interface palette independent
of the editor. Settings → Code editor offers font size, line height,
displayed tab width, suggestion delay/width/count, auto pairs/indent,
adornments, indent guides, ruler column, and rules. Each section has its
own reset. Settings are stored locally and validated. Displayed tab width
changes the tab size used for guides/ruler/Tab stops.

Member completions trigger on `.` and continue after the first typed
character. For large types, scroll the suggestion list or use arrow keys
to reveal more (up to 1,000 matches); type a prefix to narrow the list.
Inserting a suggestion replaces the identifier around the caret. If no
members can be inferred, the popup reports that rather than inventing
properties. This is not a full language server and does not support
package typings outside the loaded workspace or arbitrary languages.

### Ask AI

Ask AI stages the current file, caret, and selection in the composer;
review the staged text before sending. It does not include semantic
snapshots (the semantic inspector was removed).

## Automatic source boosting activity

Source boosting remains opt-in in Settings → Source boosting. When
enabled, it runs against the configured scope after the idle interval,
while the workspace is open and the tab is visible. It does not replace
unsaved or stale editor contents. The workspace activity bar shows
planning, model requests, validation, saving, rollback and run outcomes
when those stages occur; Stop interrupts work where safe, while an
in-progress write or recovery finishes safely. File progress counts
completed files, not verification coverage.

An automatic run with no eligible files waits until the scope or
workspace listing changes, or file budgets are resumed, instead of
repeatedly planning the same empty scope. Use Settings → Source boosting
→ Preview plan to inspect skipped files. Per-file history is local to the
browser and is not a backup. Static checks cannot prove runtime behavior;
review changes and test the application.

Source-boost history retains up to ten checkpoints per file. Export
history before it fills if every intermediate version is needed. The
current baseline is kept until a proposed change passes the existing
static checks and is saved. The three-attempt budget and recovery journal
still apply.

Boost planning checks the complete workspace listing, rejects duplicate
or invalid entries, and rechecks the session and selection after
asynchronous history reads. Within the run file limit, it prioritizes
eligible files with fewer prior attempts, then sorts ties by path. A stop
or workspace change during planning cancels the run before file work
starts.

Boost's idle countdown is reset by edits, not cursor movement or
unrelated preference changes. Its saved-file, tab visibility and conflict
checks still apply; the displayed countdown includes the post-run
cooldown.

Turning continuous boosting on skips the initial idle interval;
subsequent runs still honor the idle interval and cooldown. **Boost
selected scope now** starts planning immediately even when continuous
mode is off. Both paths still require an open, visible workspace, a saved
non-stale editor, and no conflicting chat/build/safety operation.

A manual run generates up to three independent proposals per eligible
file from the same saved original, using any remaining three-attempt
budget. It validates candidates without writing them and stores the
original and results in local history. Open a file's Source improvement
panel to see the original and each candidate's changed lines, then choose
a valid candidate or keep the current file. Applying a choice rechecks
the original and workspace and uses the existing write/recovery journal.
After applying or keeping the original, automation for that file is
paused until its budget is resumed. Static checks cannot establish which
candidate is best or prove runtime behavior. Automatic continuous runs
retain their existing one-proposal application flow.

## Line numbers

The workspace code editor displays logical line numbers in a fixed
gutter. The numbers follow edits and vertical scrolling, expand for
longer files, and align with the first visual row when soft wrap is
enabled. The gutter is decorative for assistive technology; the textarea
remains the editable control. Numbered rows are rendered for the whole
file, so very large files can be slower to edit.

## Verification

- `deno test -A tests/editor_adorn_test.ts`: occurrence contexts, bracket
  matching, safe evaluation, rules, EditorConfig subset, and
  extract-to-const guards.
- `deno test -A tests/editor_bugs_test.ts tests/editor_line_numbers_test.mjs tests/editor_colors_test.mjs tests/editor_completion_test.ts`:
  indent/overlay geometry, line numbers, colors, completion.
- Browser checks (adornments, smart actions, smart paste, overlay
  geometry/contrast at desktop/mobile widths): `deno task browser:editor`
  (see `scripts/browser-editor.ts`; requires Playwright Core's Chromium —
  set `CHROMIUM_PATH` if you use a system Chromium outside the cache).
