# Workspace diagnostics and AI fix loop

The workspace panel runs a browser sandbox and a background runner bridge. Their network calls are not all model tool calls:

- `fs_list` is used by the UI to refresh the workspace file tree and current content signature.
- `app_runner` is an internal, admin-only long-poll used by the dashboard to accept `app_test` jobs and `app_debug` probes. The runner polls while a chat is active or the workspace is open; it is expected to appear in browser network logs.
- `app_report` carries the sandbox's console errors, warnings, failed resource loads, a bounded recent console tail, and current workspace signature to the router. `app_debug` combines that report with `ws_check` diagnostics and the latest test result.

## AI fix flow

The old UI fix path only treated errors as fixable findings. Semantic diagnostics for TypeScript type errors are intentionally classified as warnings because the browser preview strips TypeScript types; consequently, warning-only reports did not enable auto-fix, did not appear in the manual fix prompt, and could be summarized as clean. The workspace UI now includes static and runtime warnings in the fix/review prompt, provides a warning-only fix action, and includes source excerpts. Auto-fix still has its existing bounded retry count and content-signature deduplication, so an unchanged warning set does not retrigger forever.

The server-side `app_debug` response counts warnings and returns an explicit `next` instruction when any remain. It also exposes up to 20 recent `console.log/info/warn/error` entries with source locations, plus the latest `app_test` summary marked `current`, `stale`, or `none`; current test failures make `ok` false and include actionable rerun guidance. The build gate includes warning diagnostics alongside errors and requests one warning-review round; if warnings remain after that review, it records `unresolved-after-review` but does not block indefinitely. Actionable TypeScript/API/resource warnings should be fixed; intentional server-only or unavailable external-dependency findings should be explained and kept out of the browser entry path rather than suppressed.

UI tests can assert text/count/value/visibility as before, plus exact/present/absent attributes, required classes, and live `checked` or `disabled` state. For example, `{ "expect": "#menu", "attributes": { "aria-expanded": "true" }, "classes": ["open"] }` checks an accessible expanded state, and `{ "expect": "#agree", "checked": true }` checks the actual control property. Unit tests have inclusive numeric, deep array-item, own-property, instance, finite-number and NaN matchers.

## Resource-load failures

When a module script fails to load, the sandbox error event may only identify its owning script (`src/main.ts`), not the nested dependency whose CDN request failed. Resource attribution now resolves absolute workspace paths such as `/src/main.ts` back to workspace files, and the AI fix prompt / `app_debug` excerpt includes the failed module's import lines. This is diagnostic context, not a guarantee that the browser can fetch external packages; package imports still depend on the preview's external module host being reachable.

## Verification

`tests/workspace_autofix_ui_test.ts` covers warning-only diagnostics reaching Fix with AI, module resource attribution/import context, and existing bounded auto-fix behavior. `tests/workspace_autofix_server_test.ts` covers warning-aware `app_debug` and the one-round build-gate warning review. In this sandbox, the UI suite was run through its Node/JSDOM harness (12/12); direct runtime smoke checks covered warning-aware `app_debug`, build-gate output, and module-import excerpts. The Deno server integration suite remains unrun unless a Deno-capable environment is available.
