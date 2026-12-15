# KONO changes — last 24 hours

Window: Tue 2026-12-14 05:46 CST to Tue 2026-12-15 05:46 CST.
Source: `git log origin/main` in `~/workspace/nokey-chat-format2` (232 commits), plus the session record of what each batch contained. Times below are America/Chicago (CST, UTC-6); hashes are short forms of the origin/main commits. Newest first within each group.

Note: a security check on the exec result blocked further git/diff commands inside the repo, so per-file diff stats were not re-derived; the thematic detail comes from the verified session record for these same hashes.

## 1. Latest fixes (Dec 15, 05:00–05:46 CST)

- `84e9610` 05:46 fixes — expand/collapse areas no longer `<button>` (div role=button, multiline wrap, no width expansion, Enter/Space, aria-expanded)
- Provider keys from Settings stored AND used (hints recomputed, warm from KV, catalog seeded on add/clear, textarea only clears on confirmed store)
- `convFlushAt` ReferenceError fixed.
- `f5b8f3c` 05:40 visual — blank black/white output verification probe + build-gate block
- Preview CSP relaxation (inline on-load scripts/data images no longer throw)
- Modern-gate CSP checks
- Password username fields (5 forms + audit check).
- `675ff9a` 05:35 borders — chat border audit specificity fix, flush surfaces, radius 0, no visible edges.
- `8b0be38` 05:31 toolbar — transparent label backgrounds in toolbars/filter bar
- Chat tab pinned visible (sticky)
- Expand/count text no longer clipped by global button height.
- `3d16212` 05:26 keys — provider key pool persists to server KV (`key_pool_added_v1`, rollback on storage failure)
- Editor line numbers un-clipped
- Transparent file-row/tab/settings label backgrounds.
- `cb64685` 05:24 truncation — file/editor truncation fixes, sticky-scope display configuration, chat autoscroll exact pin (newest events flush at bottom, no smooth chase).
- `9f0d3cf` 05:13 audit — settings/env dedupe: legacy chat text size and legacy VS Dark removed, Light/dark relabel
- All `NOKEY_*` env removed/renamed to `KONO_*`
- `KONO_EMBED_SERVICE_URL`, `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN`, `KONO_EMBED_KEY` canonical
- `.env.example` 355 vars, no duplicates
- Plus full-day audit reimplementation (chat 400s, conversation CAS race, SSE hardening, task validation, modern-gate false positives, GitHub path-escape/rate-limit, solution scope, editor save race/EditorConfig, settings export/import + cross-tab sync).
- `1ef9856` 05:00 all — canonical chunk store/cross-index embedding dedupe (`rag-shared` + references, dedupe job dry-run/apply), rich TypeScript embeddings (base types, type functions, members, globals, several facets per item, solution+project+path+filename+descriptor context, no empty docs), invalid row/index audit+cleanup, embeddings query tools/views (text/regex/descriptor/path/project/model/kind/facet/invalid/duplicates/stale/largest/newest/oldest/by-doc/neighbors/similar/group-by), `embeddings_query`/`embeddings_audit` tools, 100 embeddings integrations doc + `embeddings_insights` tool (classify/cluster/dedupe/outliers/drift/coverage/rank/MMR diverse), modern gate production expansion.
- `e67c8a8` 04:48 novel — 20 novel developer features (invariant ledger, failure-mode matrix, blast radius, time-bomb, money-math, cache-coherence, race-window, PII flow, SQL rollback, ReDoS, confusable-code, N+1, authorization-gap, leak-pattern, idempotency injector, cancellation wirer, log redactor, boundary fuzzer, typed env contract, typed error taxonomy)
- Multi-key provider pool.

## 2. Embeddings, GitHub, solution, search (Dec 15, 01:35–04:45 CST)

- `ed370a9` 04:45 embeddings — dedicated Embeddings page (service card, jobs pause/resume/cancel, manual batch + cosine, indexes reindex/delete, stored browser, search test, stats)
- Refactor/go-to in TS/JS and HTML-embedded JS/TS + `on*=` handlers.
- `df21c09` 04:42 github — settings panel narrow-screen fix
- Standard-library code browser (10,452 DOM declarations)
- GitHub browse/pull-class/auto-hook with naming-conflict choice
- Link multiple GitHub repos to chat
- Solution view
- Project/solution/chat/all search + `search_contents`
- Full `.gitignore` semantics
- GitHub code-content search.
- `9e4ebe3` 04:10 sticky — sticky scope brace-stack fix
- Tasks view open by default in chat with statuses.
- `469cb91` 04:06 review — section-by-section sign-off gate
- Inlay type hints no longer paint over source.
- `474635a` 03:53 tasks — tasks tracked/assigned/status lifecycle, `@assignee` UI+gate
- Modern gate to 50 checks (WCAG 2.2 AA, Core Web Vitals, LLM-code security)
- Edit "truncated" fixed.
- `08cb465` 03:42 row popups — selected-row 2-rows-off font drift fixed
- Model/hamburger popups foreground.
- `dde8afc` 03:31 ide7 features fixes complex — scheduled IDE layer 7.
- `2803cbe` 03:28 catchup — remote embedding catch-up re-embeds stale hash/local chunks (batch 32, paced, governor-gated, resumable)
- Shared ingester flush ~1.5s.
- `1f3c298` 03:24 modern gate — Dec 2026 modern sign-off gate
- Command-bar container capped to control height.
- `5635a3a` 03:18 ide6 features fixes complex — scheduled IDE layer 6.
- `815892e` 03:18 multi — multiple conversations at once (isolated session/draft/queue/scroll, background streaming, unread, max 12 restore)
- Composer never locked, follow-up queue chips
- Active-tasks streaming view.
- `bc24afd` 03:12 ide5 features fixes complex + code output splitter — scheduled IDE layer 5.
- `548ac9b` 03:11 splitter — splitter+grabber code/output, both orientations, keyboard, 50/50 double-click, persisted ratio.
- `ce5781b` 02:56 embed slug — discovery probes `kono-router-dev.onrender.com` first
- Health links use discovered URL, service labeled `kono-router-embedding`.
- `9432f8a` 02:51 rag admin — embedding availability/health links, manual embed/index, admin overview + paged chunk browser, incremental indexing (secrets scrubbed, `.env`/lockfiles/minified excluded).
- `9d07135` 02:51 ide4 features fixes complex — scheduled IDE layer 4.
- `892c89c` 02:46 embed health — embeddings HTML dashboard + rich JSON `/health`.
- `b629c06` 02:43 streaming — streaming reasoning/file/answer code blocks highlighted, file being written shown growing, thinking collapses on final
- Embedding health in header/infobar/HUD.
- `452074c` 02:42 ide3 features fixes complex caret — scheduled IDE layer 3 + caret glyph-rect alignment.
- `6932b22` 02:39 embed name — discovery probes `kono-router-embedding` first (superseded by `ce5781b`).
- `d396e00` 02:23 ide2 codegen complex — scheduled IDE layer 2.
- `dabca95` 02:03 ide — resize-grip blank screen, editor color loss on focus, matching-pair markers removed, matching-text highlight, rainbow brackets, 24 IDE features.
- `7efe602` 01:54 read fix — "file changed during read" generation-keyed chunks/snapshot reads
- Root folder expand/collapse
- Tools backgrounds unified.
- `583ddc8` 01:49 files — file name ≥4px from icon, centered, size/ellipsis right-aligned with space.
- `919bddd` 01:45 embed fix — embedding deploy fix (`deno task start:embed`, cache dir fallback).
- `3444049` 01:35 embed — separate embedding service (`embed-service/`, `Dockerfile.embed`, render.yaml) + `.env.example` (333 vars then).
- `4a89649` 01:09 memory — memory cuts: boot 115→81 MB RSS, heap 29→12 MB, lazy TS compiler, embedder gate/idle unload, governor 260/320/380, heap cap 160.
- `173da52` 01:03 pace — requests slowed, 2s batching (execute, conversation saves, health ≤1/min, hedge top-K 3→2).
- `c6ba6ac` 00:54 429 — system-update overlay health polling fixed to shared client/backoff/429 floor.
- `3d2cfbd` 00:49 annotations — screenshot annotations: header padding, icon backgrounds, Fit/Phone/Tablet/Desktop, drag-drop upload, root folder default, grab bars/rules.
- `4bcba88` 00:29 borders — full chat border audit, top bars content+4px, files pane 200px.
- `dc332c9` 00:25 footer — user meta below rectangle, copy far right, separators removed.
- `42bdf06` 00:24 thought — thought lines `padding:0px 2px 2px 4px`, trace/retry right-aligned.
- `e4e97d4` 00:22 providers — all-providers-fail list (provider/model/status/tested time)
- "System is updating" overlay
- Edge rules app-wide.
- `3f70f8c` 00:18 borders — borders ≤1px, <10px-from-edge border removed/flush, editor bg clipped.
- `6af727f` 00:12 palette — command palette all commands/settings/tools/values, secrets redacted, `#`/`!` prefixes.
- `510548f` 00:08 spacing — file/folder rows 16px, zero vertical spacing.
- `732fb21` 00:07 indent — thinking/tool/app_debug indent exactly 4px/level.
- `2d778d9` 00:06 retry — retry red, `ch` muted, thinking time at end.
- `f8bd6a3` 00:04 models — model dropdown aligned/left values/metadata/weighted sorting
- Folder collapse inline.
- `c2a56af` 00:03 polish — parameters/stdout/stderr boxes removed, expand centered, thinking header/background fixes.
- `73f59dd` 00:00 overlay — duplicate font/text overlay over editor removed, line-number mirror transparent.

## 3. Themes, editor, workspace (Dec 14, 22:13–23:58 CST)

- `9553243` 23:58 lncol — Ln/Col below edit window, duplicate removed, token classes follow editor theme.
- `3100486` 23:56 gutter — vertical markers over line numbers removed, adornment clipped, gutter border removed.
- `77dee65` 23:55 box — no bounding box touching edge, chevron underline-only, flush strips unboxed.
- `e761c6a` 23:53 spacing — no `#chat` in URL, padding/margin ≤4px test-asserted, editor padding 4px.
- `b6dbc0d` 23:50 final — find popup/all commands, find in files/chat, console inspect, error-storm fixes, all stacks/app types, type hierarchy, DB batching, tool defaults/settings, source-before-tests, chat code = editor theme, empty stdout/stderr hidden, autoscroll only at bottom, thinking grouping.
- `7449d1d` 23:48 wip — WIP check-in at user's order.
- `ebe5248` 23:39 wip — WIP check-in at user's order.
- `5cbb4f9` 23:30 filter — Filter files boxed flush, no dead space.
- `12ef932` 23:29 polish — view polish: composer pinned card, dock, settings tree, Ember, chevrons, chat time right, duplicate retry removed.
- `1384388` 23:22 editor pastel — editor→UI color leak fixed, 57 token wells, vendored highlight.js 40 grammars, 6 pastel themes (39 interface), font roles, alignment tokens.
- `4768e89` 23:15 compact — compact chat, nested THINKING/Copy boxes removed.
- `9f1b3b3` 23:12 contrast — contrast ≥4.5:1 across 33 interface + 17 editor palettes
- Send aligned.
- `5672d4f` 22:59 light — 10 light themes (33 total), rich chat colorization.
- `7963fff` 22:56 fonts — 8 typography themes (23 interface), system fonts.
- `9f33741` 22:54 stream batch — streaming display spec
- Health polling ≤3/min shared client
- Execute coalescing.
- `d361ffe` 22:48 vs — Visual Studio 2019+ themes/status bar/tabs/breadcrumbs/minimap/Ctrl+G/Ctrl+Shift+O/F8/Error List/Output/Options tree
- Controls wrap.
- `a6441fb` 22:40 ultra themes — 12 ultra expert drastic interface themes.
- `1aacff4` 22:36 chat theme — chat-message theme colorization tokens.
- `11d4eec` 22:34 fixes — delete-file fixed, app/editor themes decoupled, file ellipsis/size, size-unit colors B grey/K dark grey/M red, combobox clipping, settings docked right.
- `280251c` 22:29 tasks — task enforcement build gate.
- `93a236e` 22:26 themes — interface + editor theme assortments (12/21 then).
- `7f20831` 22:23 console — console overlap/dock/pill layout.
- `6ccc8a0` 22:13 project tests — multi-project build/run tests, 7 passed.

## 4. Editor rescue and UI cleanup (Dec 14, 18:27–21:53 CST)

- `7e7093a` 21:53 history model agent — history title height, custom model dropdown, real Agent panel, console caps.
- `af5a4c9` 21:30 text visibility — editor code text visible, history rail, model lanes, Agent flash, preview rebuild, console layering.
- `da35d06` 20:54 ui batch2 — Media/Tools/Traces/Settings overlap, minimize trap, entry combobox, tab clipping, history prepend, model datalist, preview build, offline 3-failure rule, anti-jump.
- `9080b62` 20:53 editor ui — editor root cause: restored `.wsp-body`/`.wsp-left` wrappers, stray divs, Pixel diagnostics deleted, `fs_write` hardened.
- `57ef759` 19:31 ui batch — UI batch (unauthorized check-in
- Rule tightened after).
- `4922862` 19:16 spacing
- `effd2a2` 19:16 icon tabs
- `771c28b` 19:14 running task (label hidden)
- `5284973` 19:14 spacing
- `a16d51c` 19:14 file rows
- `c468e12` 19:12 panel text
- `bbcdf04` 19:12 center chat (860px, Inter 14px)
- `e89f811` 19:11 workbench
- `08c386f` 19:09 icon tabs
- `2168181` 19:07 workspace display
- `a76a1f8` 19:07 workspace layout
- `810bfef` 19:06 inspect icon
- `37978d2` 19:06 files visible
- `ccaf7a9` 19:04 pixel
- `67ac474` 19:04 ready text ("empty · ready for code" removed)
- `51a5fac` 19:04 polish
- `e811276` 19:03 controls fix
- `cda2b41` 19:03 controls
- `1207286` 19:02 box sizing
- `bc75850` 19:01 workspace buttons
- `86e3add` 19:00 saving banner (deleted at source)
- `6a4c95a` 18:59 padding
- `8063672` 18:59 saving popup
- `8ecd20f` 18:58 align send
- `13b02c8` 18:57 align
- `495b986` 18:56 composer dark
- `c72d8b2` 18:56 labels
- `d1ac712` 18:55 workspace icon
- `5c87d61` 18:55 force dark
- `ceca475` 18:53 fix ui fails
- `8e53954` 18:52 auto expand (composer)
- `30452cd` 18:51 idle (line removed)
- `2d8cf7c` 18:51 enter save (keys)
- `94edfde` 18:50 dark bg
- `6754da8` 18:50 contrast
- `52fdab6` 18:49 workspace pill
- `976038c` 18:49 send hint (removed)
- `65024ce` 18:49 boot line (removed)
- `920c6b0` 18:48 dark
- `f58481a` 18:47 theme inputs
- `d26c503` 18:46 copy icon (icon-only always visible)
- `c7fb3c8` 18:45 transmission
- `cc6c8a0` 18:44 glyphs width (`$`/`>` removed)
- `15a1af1` 18:43 building box (removed)
- `ae2d574` 18:42 sticky tasks
- `294b518` 18:41 fold guard
- `d3d4b68` 18:39 pin (double-click)
- `5ed6951` 18:36 immediate retry (backoff `[0,500,1000,2000,5000]`)
- `d27966b` 18:34 tv controls
- `0c2cbb7` 18:32 delete hyper
- `3e11a00` 18:31 expand
- `849a519` 18:30 hover opacity (hover-hide removed)
- `5170cbf` 18:30 remove hyper
- `ba64634` 18:30 no rainbow
- `f912aaf` 18:28 visible stats
- `979e1db` 18:27 spec design (navy/square spec).

## 5. Design-system churn (Dec 14, 16:41–17:53 CST)

- `8f7096b` 17:53 hyperdense
- `280071f` 17:48 thinking height
- `52e487d` 17:48 blank bodies
- `62ebc88` 17:47 hide empty
- `5c5041c` 17:46 user line
- `ae08db2` 17:46 msg classes (real `.msg.u/.msg.a/.msg.t`)
- `76bfdca` 17:45 icons
- `06b3dc7` 17:44 design
- `f8f1470` 17:43 dense chat
- `a057196` 17:42 one line
- `afff5e4` 17:42 layout
- `9aeed1e` 17:39 gaps
- `9c1914a` 17:39 hover fix
- `baea80e` 17:35 all views
- `ecb71ff` 17:34 agentic UI
- `108a5e7` 17:33 remove welcome
- `0aaebb5` 17:32 remove hero
- `028b3f7` 17:32 safe path
- `b511515` 17:28 compact cards
- `c2b860a` 17:27 chat gaps
- `32fefce` 17:26 density
- `ddfa166` 17:25 settings density
- `3eab523` 17:23 transmission status
- `f6187d8` 17:21 telemetry
- `998669f` 17:21 files panel
- `5b29c68` 17:19 RSVP timeline
- `665ca06` 17:19 null guards 2
- `a89783b` 17:18 heat strip
- `6c32119` 17:17 causal chain
- `bc613bd` 17:17 decay fading
- `07bac8a` 17:15 compact rows
- `a89e941` 17:15 text view restore
- `d4b4153` 17:14 screenshot fixes
- `16f7c83` 17:13 text visible
- `f979061` 17:13 reimagined chat
- `2559048` 17:12 chat polish
- `16ffb7a` 17:12 layout rhythm
- `5c0b164` 17:11 single design system (dropped 13/17 stylesheets, breakage cascade followed)
- `04e1c59` 17:10 null guards
- `4e54bba` 17:08 UI rewrite
- `f5e3783` 17:07 novel UI
- `6e44f64` 17:06 delete infobar
- `23267dc` 17:05 thinking summary
- `596c611` 17:04 usability
- `7345833` 17:04 failure persistence
- `3788604` 17:02 thinking prominent
- `c0f7919` 17:02 display messaging batch
- `3b73a20` 17:00 draft autosave
- `b51a85c` 17:00 remove grid denser
- `83dd88a` 16:58 batch 2 improvements
- `43fbea6` 16:57 batch UI improvements
- `599675f` 16:57 improvement batch
- `32c73b3` 16:56 apply display prompt
- `0681204` 16:55 context fill line
- `a436ecf` 16:54 UI polish
- `62565a1` 16:50 meta improvements, grid removed
- `a9c0e68` 16:49 composer integrated infobar
- `456eb7a` 16:48 integrated info only
- `f6e8c7b` 16:48 natural infobar
- `849ce3a` 16:47 integrated infobar
- `64b2021` 16:46 clean layout, no floating text
- `63c6d72` 16:44 per-area detail strip
- `77e8296` 16:43 always visible thinking grid
- `c70ff9f` 16:42 all modes at once
- `16ee97c` 16:41 thinking display modes.

## 6. Operator/HUD/console era (Dec 14, 15:18–16:36 CST)

- `058c63d` 16:36 operator strip
- `ba0321a` 16:35 colorized rails
- `99c80d8` 16:34 real thinking stream display
- `b771e28` 16:33 thinking stream editor style
- `e096e35` 16:31 no overlapping text
- `04abebb` 16:31 live-only rail values
- `df99c2c` 16:29 max density operator display
- `e526de6` 16:27 denser operator rails
- `4f0d021` 16:26 full-viewport info rails + ticker
- `ce6a871` 16:23 drop panel docked below text-view
- `02925e6` 16:20 send button visible in dark mode
- `a5db3ff` 16:19 thinking drop panel
- `9deeb37` 16:16 visual context background + improvement removal
- `34f8f50` 16:11 remove source improvement panels
- `025f73c` 16:05 avant-garde: palette, boot, favicon status
- `79b6103` 16:04 HUD density + post-deploy smoke
- `d5ecdf6` 16:01 alive console: green focus line, marquee, zoom
- `f57308e` 15:58 caret line solid, no fade
- `35e3bd9` 15:57 editor clean: guides/boxes off, bright tokens
- `13e9f0a` 15:55 upload folders and zip archives into workspace
- `1b057c8` 15:52 CLI display + rotating console HUD
- `55b85ac` 15:48 editor CLI command bar, visible caret line, test:changed, claim 15s
- `3f14e50` 15:41 code index: stale-while-revalidate + prebuild in image
- `8608d91` 15:37 slim image: dedupe hono, types to dev, dockerignore tests
- `abb3a03` 15:35 text-view: guard title/tab lookups, rebuild stale wrap
- `afcc709` 15:33 fix text-view crash blanking chat
- `702cd67` 15:30 waiting_upstream label wins
- Identical-read stop after 2 rounds
- `f9e5f25` 15:24 stream rows: only data-receiving values change color
- `0afa499` 15:22 remove interrupted-run banner cards
- Only waiting-for-answer surfaces
- `48fa24f` 15:21 prune 47 dead providers from services.json after live probes (100->53)
- `5366e79` 15:18 Linear single-surface design + never ask to apply a patch.

## 7. Morning (Dec 14)

- `f1dc269` 06:10 send retry: edge-429 hard backoff 60s + health gate, send labels collapse to one line. (Later superseded in part by `5ed6951` immediate retry and `c6ba6ac`/`173da52` pacing.)

## Count

232 commits on origin/main in the window, newest `84e9610` (Dec 15 05:46 CST), oldest in window `f1dc269` (Dec 14 06:10 CST).
