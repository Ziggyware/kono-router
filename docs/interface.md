# Minimal interface

The dashboard has four views: Chat, Media, Tools, and Traces. The workspace and app builder remain inside Chat. See [editor adornments, rules and source values](editor.md) for the Code view. Settings opens from the sliders button beside the composer. Compare models moved into the composer menu.

The interface uses system fonts, teal actions, blue information, violet visualization accents, and distinct green/amber/red status colors, square edges, visible focus outlines, and light/dark/automatic themes. Selected controls use a tinted background as well as an underline, border, or existing pressed state; color is not the only selection cue. Color-accent presets and decorative themes remain removed. Existing generation, image, tool, connection, data export/import, and workspace controls remain.

Source boosting supports file/folder/workspace scopes, [ranked priorities and portable profiles](boosting.md). Continuous changes are separately opt-in; see [scheduling, history, recovery, and limits](improvement.md). Preview [pixel diagnostics](pixel-diagnostics.md) report actual image colors and provenance in app_debug.

## Conversation settings

These settings apply immediately, save under `nk.preferences` in this browser, and survive reloads when browser storage is available. No secrets are included in this object. Unknown keys are discarded; malformed values revert to their individual defaults. Saving failures remain visible in the settings status.

| Setting | Default | Behavior |
| --- | --- | --- |
| Send message | Enter | Choose Enter or Ctrl/Command + Enter. Shift + Enter inserts a line break. Expanded editor mode still requires the modifier. |
| Save drafts | On | Stores composer text on this device. Turning it off removes the saved draft but retains current composer text. |
| Follow incoming answers | On | Follows updates only while near the bottom; turning it off prevents stream updates from moving the reading position. Explicit sends and conversation restoration still reveal the latest message. |
| Show message times | Off | Shows local times for newly created ordinary chat messages. Older messages without timestamps are not assigned fabricated times. |
| Check spelling | On | Controls the browser's composer spellcheck. |
| Reading width | Standard | Narrow (600 px), standard (800 px), or wide (1,100 px), bounded by the viewport. |
| Models per comparison | 3 | Compare two, three, or four models from the composer menu. |
| Chat inactivity timeout | 180 seconds | Ordinary chat times out only after no response bytes or keepalives for the configured interval (30–1,800 seconds). Stop cancels immediately. Server, proxy, and upstream deadlines can still end the request. |
| Other request timeout | 120 seconds | Total deadline for other requests, from 10 through 300 seconds; it no longer cuts off an active ordinary chat stream. In-flight requests retain their starting setting. |

Restore conversation defaults resets this group only. Restore generation defaults remains separate. Clearing all data retains its confirmation step; feature removal performs no storage deletion or destructive migration.

## Removed features

Community, Architect, Plugins, Catalog, Lanes, Endpoints, Harvester, Learning, Ops, Source, and Inspector no longer have browser screens or scripts. Old view hashes fall back to Chat; `/admin` redirects to `/#chat`.

These management APIs now return 404:

- `/v1/community/*`
- `/v1/endpoints`
- `/v1/source` and `/v1/source/search`
- `/v1/learning` and `/v1/learning/arms`
- `/v1/probe`, `/v1/sync`, `/v1/resurrect`

The OpenAPI document reflects the retained routes. Existing persisted community records are not erased, but their former API is no longer available; back up the storage before deployment if archival access is needed. Plugin and Architect browser records are left untouched rather than silently deleted.

The internal provider registry, routing policies, feedback learning, scheduled probes, and tools used by inference remain. Removing their dashboard screens does not disable core routing. `/health`, `/v1/models`, `/v1/feedback`, `/v1/agent/compile`, and trace APIs are retained. The app builder inherits the former shared temperature preference through a one-time read fallback; new saves use the builder-specific key.

## Verification

- `deno task check`
- `deno task test`
- `node --test tests/minimal_ui_test.mjs`
- With the app running and Playwright Core installed: `CHROMIUM_PATH=/path/to/chromium node tests/chat_ui_browser.mjs` `CHROMIUM_PATH=/path/to/chromium node tests/preferences_browser.mjs`, and `CHROMIUM_PATH=/path/to/chromium node tests/boot_browser.mjs`.
- `CHROMIUM_PATH=/path/to/chromium node tests/color_browser.mjs` checks light/dark text contrast (4.5:1), input boundaries (3:1), primary/stop colors, theme chips, selected navigation, focus, persistence, and mobile width.
- `deno task index` regenerates the committed code index; `deno task index:check` verifies freshness.

Browser regressions mock inference, block external assets, and check persistence, invalid saved input, timeout propagation, retained views, keyboard dismissal, mobile geometry, ordinary chat behavior, and delayed workspace-script initialization.

### Chat progress and long waits

Streaming chat shows the latest known phase (routing, receiving a tool request,
running tools, checking verification, or receiving a response) and elapsed
time. After 15 seconds without a progress update it distinguishes a connection
still receiving data from one with no recent data. A keepalive proves only that
bytes are arriving, not that the model or a tool is making progress. Use **Stop**
to cancel; a live **trace** button is available when the router supplies a trace
ID (viewing traces requires admin access). A stream that ends without its final
completion marker is reported as incomplete; partial text is retained.

Buffered responses cannot show intermediate phases: their progress display
says so. Progress reporting does not automatically repair a stuck upstream or
a hung tool, and does not expose internal progress of remote models or peers.
