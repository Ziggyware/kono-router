# Live verification runbook

`scripts/live-verify.ts` (`deno task live:verify`) is the opt-in harness for
proving a running deployment — local or deployed — actually serves traffic,
instead of relying on mocked tests. It does **not** make unverified things
verified: probes you don't enable report `skip`, a volatile storage backend
reports `warn`, and a degraded completion reports `fail`.

## Run it

Local server first (`deno task start`), then:

```sh
# Read-only: health, models, storage, dashboard, OpenAPI
deno task live:verify

# Against a deployment (https required off-loopback)
KONO_LIVE_BASE_URL=https://your-deployment.example deno task live:verify

# Spendy probes: each is separately opt-in because it uses provider quota
KONO_LIVE_CHAT=1 KONO_LIVE_STREAM=1 deno task live:verify
KONO_LIVE_IMAGES=1 deno task live:verify
KONO_LIVE_PROTOCOLS=1 deno task live:verify            # MCP initialize/list + A2A agent card
KONO_LIVE_MCP_CALL=1 KONO_LIVE_MCP_TOOL=<tool> KONO_LIVE_MCP_ARGS='{"key":"value"}' deno task live:verify
KONO_LIVE_A2A_TASK=1 deno task live:verify             # sends one real A2A task (invokes chat)
KONO_LIVE_SPECIFIC_ENDPOINTS=1 KONO_LIVE_ADMIN_SECRET=... deno task live:verify  # counts admitted entries only

# Auth / model / timeout
KONO_LIVE_API_KEY=...            # or ROUTER_API_KEY; omit if the server has none configured
KONO_LIVE_MODEL=free:auto        # any id from GET /v1/models
KONO_LIVE_TIMEOUT_MS=60000       # 1000..180000, default 30000
```

Exit code: `1` if any probe **fails**, `2` on bad configuration, else `0`.
`warn`/`skip` do not fail the run but are printed and must not be reported
as verified.

## What counts as pass

| Probe | Pass requires | Not a pass |
|---|---|---|
| `health` | HTTP 200 + `engine` field | — (empty catalog is called out in the detail) |
| `models` | Non-empty `data[]` containing the configured model | — |
| `storage` | Reported `persistent: true` | `warn` if volatile memory (state lost on restart). A reported Turso backend is status info, **not** proof of remote durability — prove that by restart/redeploy survival separately. |
| `dashboard` | HTTP 200, non-empty body | — |
| `openapi` | HTTP 200 + `/v1/chat/completions` documented | — |
| `chat` | HTTP 200, non-empty content, **not degraded** | Degraded 200 (`kono.degraded` / `X-Kono-Degraded`) = fail: router responded, no upstream served it |
| `stream` | Content deltas + `[DONE]` terminator, no in-band degradation | Keepalives alone, missing `[DONE]`, degraded frames |
| `images` | HTTP 200 with a `url`/`b64_json` item | `503 kono.still_processing` = warn (none returned an image yet) |
| `mcp-initialize` / `mcp-tools-list` | `serverInfo.name === "kono"` / non-empty tool list | — |
| `mcp-tools-call` | Result without `isError` | Requires explicit tool + args from you |
| `a2a-agent-card` | Name + skills present | — |
| `a2a-task` | Terminal state `completed` | Needs `KONO_LIVE_A2A_TASK=1` (invokes chat) |
| `specific-endpoints` | Admin-guarded list readable; count only | URLs/keys are never printed |

Keys, admin secrets, and credential-bearing URLs are redacted from all
output details.

## Manual checklist — not automatable here

These need real devices/browsers/accounts and are **not** covered by the
harness. Record results per item before claiming them verified:

- [ ] Safari (macOS + iOS) and Firefox: dashboard boot, chat send/stream, editor, settings persist
- [ ] Real phones: portrait/landscape, virtual keyboard, touch targets, 200% zoom
- [ ] Assistive tech: keyboard-only navigation, focus order, dialog open/Escape/Close/reopen, screen-reader labels
- [ ] Live providers with *your* keys: chat lane per mode, failover on a revoked/429 key, image backends
- [ ] Specific-endpoint presets with your account/model/key combinations (`docs/TODO.md` item)
- [ ] Google Sheets entries: live-test/admit + authenticated sync (**not implemented** — the sheet is non-tabular; no untested credentials admitted)
- [x] Reported `stream exceeded overall deadline 120s`: set `KONO_CHAT_OVERALL_DEADLINE_MS` in Settings → Server environment → Upstream → Overall stream deadline (master knob, explicit values bypass the floor, capped at 30 min). The dashboard recognizes this phrasing and auto-continues text-only per the Deadline auto-continuations preference. If it persists, the limit is in the client/proxy/provider in front of the router.
- [ ] Turso/libSQL durability: write state, restart/redeploy, read it back (8 external KV tests are skipped without `KONO_TEST_TURSO_URL`)
- [ ] Real MCP/A2A peers (the MCP `mcp_session` mode is unverified against a live server — see `docs/agent-capabilities.md`)
- [ ] Native screen-sharing permission / same-tab capture

## Recorded local run (2026-12-10)

Against a locally started server (`deno task start`, port 8011), across
flag-gated runs every probe passed at least once: `health` (4583 catalog
tuples), `models`, `storage` (reported `backend=turso persistent=true
durability=remote` — reported status only, not a restart-durability proof),
`dashboard`, `openapi`, buffered `chat` (non-degraded, 7 content chars),
`stream` (`[DONE]`-terminated), `images` (1 image returned), `mcp-initialize`,
`mcp-tools-list` (72 tools), `mcp-tools-call` (`calculate`), `a2a-agent-card`,
`a2a-task` (`message/send` → `completed`), and `specific-endpoints` (admin
gate readable with a locally-set test secret; 0 admitted entries).
This verifies the **local** server against keyless upstreams from this
machine — not the deployed instance, your provider keys/accounts, or other
browsers/devices (checklist below still applies).

## Offline coverage

`tests/live_verify_test.ts` locks the harness behaviour without network:
base-URL rules, default read-only gating, degraded-vs-real chat and SSE
classification, image `still_processing` handling, volatile-storage
surfacing, secret redaction, and exit-code rules.
