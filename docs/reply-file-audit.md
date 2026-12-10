# Reply-file reliability audit — 2026-12-10

Scope: a coherent 20-item file extraction/representation slice, not a claim that
all application backlog items are complete. Shared pure `WspReplyCode` methods
centralize fence scanning, filename validation, label recognition and relative
links; the public harvest result shape and tool APIs are unchanged.

## Correction to the earlier diagnosis

The supplied package.json is **not empty**. Its name, version, script and express
dependency must survive intact. The old eight-character cutoff cannot explain
this full JSON being reported as `{}`. Regression fixtures now exercise the exact
supplied string through storage, default line reads, byte reads, reply harvesting
and lightweight JSON highlighting. Those tests do not reproduce an empty read.
No live provider transcript/workspace snapshot is available to establish why the
assistant previously reported different contents. We must not substitute `{}`
for the supplied file or claim this audit proves that production symptom fixed.

## Completed issues and acceptance checks

Each numbered item has regression coverage in `tests/reply_file_audit_test.ts`
or (item 20) `tests/workspace_read_loop_test.ts`.

1. Recognize plain `package.json` filename labels instead of saving as data.json.
2. Recognize backticked labels without requiring a colon.
3. Recognize bold filename labels.
4. Recognize heading filename labels.
5. Preserve filename case from fence metadata; lowercase only language IDs.
6. Preserve nested relative filenames from quoted fence metadata.
7. Reject traversal filenames in explicit fence metadata instead of silently substituting another filename.
8. Reject traversal filenames in explicit first-line file comments.
9. Reject drive/absolute-style metadata paths.
10. Canonicalize harmless `./` segments in accepted paths before deduplication.
11. Support extensionless explicit filenames and deduplicate them without treating dots in parent directories as extensions.
12. Extract tilde-fenced files.
13. Respect longer backtick opening/closing fence lengths.
14. Preserve shorter fences embedded inside a longer fenced file.
15. Exclude indented closing fences from file content, preserving CRLF bytes.
16. Refuse incomplete/mismatched closing fences rather than saving partial code.
17. Do not terminate a file at inline triple backticks inside source strings.
18. Generate asset references relative to the HTML file, not flattened basenames.
19. Link every independent harvested script, not only the first one. Preserve the existing policy of not adding scripts when HTML already has a source script.
20. Preserve an initial UTF-8 BOM in full browser byte reads; hash checking must not be followed by a decode that silently removes bytes.

Whitespace-only blocks remain ignored. Explicit unsafe metadata/comment names
are skipped rather than written. Unrecognized labels still use existing inferred
filenames. Extraction is for closed standalone fences, not arbitrary CommonMark
list/blockquote containers. Auto-linking remains heuristic; this is not a full
JavaScript module resolver. Saving a reply is still an explicit user action.

## Verification

Full suite: 529 passed / 0 failed / 22 ignored. Full typecheck, architecture checks, generated-index freshness, changed JavaScript syntax and diff checks pass. No real browser/provider/deployment verification performed.
