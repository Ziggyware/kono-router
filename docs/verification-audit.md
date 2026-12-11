# Functionality verification audit

This is a bounded verification record, not a certification that every feature
or deployment works. Tested on 2026-12-08 against the current branch with a
local Deno server and headless Chromium. Automated fixtures generally stub
upstream models, external services, permissions and browser tool transport.

## Results

- `deno task check`: passed before the final UI/test changes; the subsequent
  full Deno run type-checked the test suite.
- `deno task test`: **428 passed, 0 failed, 8 ignored**, with optional jsdom 25
  installed in `/tmp/tools`. The eight ignored tests require a live libSQL/Turso
  server (`KONO_TEST_TURSO_URL`). Deno runs both TypeScript and Node test files;
  counts overlap with the Node result below.
- `node --test tests/*test.mjs`: **82 passed, 0 failed**, with TypeScript 5.9.3
  available locally.
- Headless Chromium browser checks passed: boot under delayed script loading;
  chat with mocked APIs and offline Markdown fallback; theme contrast and focus;
  editor semantic analysis and desktop/mobile line numbers; preferences; uploaded
  PNG pixel sampling; Source Boost; improvement history and safety scenarios.
  These are the executable `tests/*_browser.mjs` scripts, with
  `improvement_safety.mjs` invoked by `improvement_browser.mjs`.
- Local server served the dashboard and `/health`; this is not a live upstream
  model or production-deployment check.

## Findings addressed

- Restored missing Preview pixel-diagnostics controls. The previously loaded
  capture and sampling scripts had no corresponding UI. The screenshot upload,
  resample, clear, provenance and app-report paths passed the browser test.
- Fixed desktop/mobile gutter sizing so the number mirror, textarea and gutter
  use the same pixel width; added rendered-position and font-change checks.
- Updated stale editor and boot browser test assumptions, a streaming test that
  did not account for empty-choice progress frames, and the optional jsdom
  harness to use a matching AbortController/AbortSignal pair.
- Corrected editor documentation that described removed semantic tint bands.

## Still unverified or limited

- An opt-in live harness now exists (`scripts/live-verify.ts`, `deno task
  live:verify`, runbook in `live-verification.md`) and passed locally on
  2026-12-10 against keyless upstreams for health/models/storage/dashboard/
  OpenAPI/chat/stream/images/MCP/A2A/specific-endpoints probes. That does
  **not** verify the deployed instance, your keys/accounts, Turso
  restart-durability, or non-Chromium/real-device/assistive-tech use —
  those remain below.
- Live model providers, authentication, rate limits, real MCP/A2A peers, remote
  Turso/libSQL durability and provider failover were not exercised against live
  services. Most such tests use mocks. Eight external KV tests remain skipped.
- Native screen-sharing permission and verified same-tab capture, cross-browser
  Safari/Firefox behavior, real phones, assistive-technology interaction, and
  production deployments were not tested. Browser tests used headless Chromium.
- The editor still renders a row for every logical line; very large files may
  be slow. The tests do not establish a performance guarantee or cover every
  font, line width, language, editor configuration or interaction.
- Existing documented architectural limitations remain: workflow execution is
  in-request rather than durable, restore is not atomic, and agent evaluation
  is not a sandbox. Passing tests does not prove security, correctness, or
  recovery under every possible failure.
