// Browser timing controls. See docs/tool-settings-audit.md.
globalThis.KONO_UI_TIMINGS = Object.freeze({
  "timing_boost_profiles_1": {
    "group": "timing:boost profiles",
    "label": "Download URL cleanup (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/boost-profiles.js in boostDownload. Integer 1–120000 ms; default 1000 ms. Device-local, independent of server settings.",
    "default": 1000,
    "min": 1,
    "max": 120000
  },
  "timing_boot_1": {
    "group": "timing:boot",
    "label": "Router health ping interval (ms)",
    "hint": "Repeat interval; lower values increase browser work and network traffic. Existing intervals take the new value after reload. Used by ui/boot.js. Integer 5000–300000 ms; default 60000 ms. Device-local, independent of server settings.",
    "default": 60000,
    "min": 5000,
    "max": 300000
  },
  "timing_boot_2": {
    "group": "timing:boot",
    "label": "Saving status auto-dismiss (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/boot.js. Integer 1–120000 ms; default 8000 ms. Device-local, independent of server settings.",
    "default": 8000,
    "min": 1,
    "max": 120000
  },
  "timing_chat_complete_1": {
    "group": "timing:chat complete",
    "label": "Chat activity refresh (ms)",
    "hint": "Repeat interval; lower values increase browser work and network traffic. Existing intervals take the new value after reload. Used by ui/chat-complete.js in complete. Integer 100–120000 ms; default 1000 ms. Device-local, independent of server settings.",
    "default": 1000,
    "min": 100,
    "max": 120000
  },
  "timing_chat_parallel_1": {
    "group": "timing:chat parallel",
    "label": "Parallel jobs repaint (ms)",
    "hint": "Repeat interval; lower values increase browser work and network traffic. Existing intervals take the new value after reload. Used by ui/chat-parallel.js in runParallel. Integer 100–10000 ms; default 500 ms. Device-local, independent of server settings.",
    "default": 500,
    "min": 100,
    "max": 10000
  },
  "timing_chat_persistence_1": {
    "group": "timing:chat persistence",
    "label": "Conversation save debounce (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/chat-persistence.js in saveConv. Integer 100–10000 ms; default 600 ms. Device-local, independent of server settings.",
    "default": 600,
    "min": 100,
    "max": 10000
  },
  "timing_core_markdown_1": {
    "group": "timing:core markdown",
    "label": "Copied indicator reset (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/core-markdown.js in copyText. Integer 1–120000 ms; default 1800 ms. Device-local, independent of server settings.",
    "default": 1800,
    "min": 1,
    "max": 120000
  },
  "timing_editor_completion_1": {
    "group": "timing:editor completion",
    "label": "Suggestion request deadline (ms)",
    "hint": "Maximum wait before this browser operation times out. Other request/server deadlines may end it earlier. Used by ui/editor-completion.js in editorCompletionAttach. Integer 1–300000 ms; default 15000 ms. Device-local, independent of server settings.",
    "default": 15000,
    "min": 1,
    "max": 300000
  },
  "timing_editor_semantic_1": {
    "group": "timing:editor semantic",
    "label": "Semantic analysis debounce (ms)",
    "hint": "Maximum wait before this browser operation times out. Other request/server deadlines may end it earlier. Used by ui/editor-semantic.js in editorAttach. Integer 1–10000 ms; default 180 ms. Device-local, independent of server settings.",
    "default": 180,
    "min": 1,
    "max": 10000
  },
  "timing_editor_semantic_2": {
    "group": "timing:editor semantic",
    "label": "Semantic request deadline (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/editor-semantic.js in editorAttach. Integer 1–300000 ms; default 15000 ms. Device-local, independent of server settings.",
    "default": 15000,
    "min": 1,
    "max": 300000
  },
  "timing_improvement_io_1": {
    "group": "timing:improvement io",
    "label": "Candidate validation deadline (ms)",
    "hint": "Maximum wait before this browser operation times out. Other request/server deadlines may end it earlier. Used by ui/improvement-io.js in improvementValidate. Integer 1–300000 ms; default 15000 ms. Device-local, independent of server settings.",
    "default": 15000,
    "min": 1,
    "max": 300000
  },
  "timing_improvement_loop_1": {
    "group": "timing:improvement loop",
    "label": "Improvement status refresh (ms)",
    "hint": "Repeat interval; lower values increase browser work and network traffic. Existing intervals take the new value after reload. Used by ui/improvement-loop.js. Integer 250–120000 ms; default 1000 ms. Device-local, independent of server settings.",
    "default": 1000,
    "min": 250,
    "max": 120000
  },
  "timing_improvement_view_1": {
    "group": "timing:improvement view",
    "label": "Improvement export URL cleanup (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/improvement-view.js. Integer 1–120000 ms; default 1000 ms. Device-local, independent of server settings.",
    "default": 1000,
    "min": 1,
    "max": 120000
  },
  "timing_library_forge_1": {
    "group": "timing:library forge",
    "label": "Tool forge preview debounce (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/library-forge.js. Integer 1–10000 ms; default 350 ms. Device-local, independent of server settings.",
    "default": 350,
    "min": 1,
    "max": 10000
  },
  "timing_library_1": {
    "group": "timing:library",
    "label": "Library export URL cleanup (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/library.js. Integer 1–120000 ms; default 4000 ms. Device-local, independent of server settings.",
    "default": 4000,
    "min": 1,
    "max": 120000
  },
  "timing_pixel_capture_1": {
    "group": "timing:pixel capture",
    "label": "Pixel capture deadline (ms)",
    "hint": "Maximum wait before this browser operation times out. Other request/server deadlines may end it earlier. Used by ui/pixel-capture.js in pixelCapture. Integer 1–120000 ms; default 4000 ms. Device-local, independent of server settings.",
    "default": 4000,
    "min": 1,
    "max": 120000
  },
  "timing_ui2_1": {
    "group": "timing:ui2",
    "label": "Network progress indicator delay (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/ui2.js. Integer 1–10000 ms; default 240 ms. Device-local, independent of server settings.",
    "default": 240,
    "min": 1,
    "max": 10000
  },
  "timing_viz_frame_1": {
    "group": "timing:viz frame",
    "label": "Visualization URL cleanup (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/viz-frame.js in vizDownload. Integer 1–120000 ms; default 2000 ms. Device-local, independent of server settings.",
    "default": 2000,
    "min": 1,
    "max": 120000
  },
  "timing_workspace_analyze_1": {
    "group": "timing:workspace analyze",
    "label": "Rename analysis deadline (ms)",
    "hint": "Maximum wait before this browser operation times out. Other request/server deadlines may end it earlier. Used by ui/workspace-analyze.js in wiRename. Integer 1–300000 ms; default 15000 ms. Device-local, independent of server settings.",
    "default": 15000,
    "min": 1,
    "max": 300000
  },
  "timing_workspace_analyze_2": {
    "group": "timing:workspace analyze",
    "label": "Source export URL cleanup (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-analyze.js in wspDownload. Integer 1–120000 ms; default 4000 ms. Device-local, independent of server settings.",
    "default": 4000,
    "min": 1,
    "max": 120000
  },
  "timing_workspace_kit_harvest_1": {
    "group": "timing:workspace kit harvest",
    "label": "AI file selection settle (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-kit-harvest.js. Integer 1–10000 ms; default 120 ms. Device-local, independent of server settings.",
    "default": 120,
    "min": 1,
    "max": 10000
  },
  "timing_workspace_kit_recipes_1": {
    "group": "timing:workspace kit recipes",
    "label": "Preview evaluation deadline (ms)",
    "hint": "Maximum wait before this browser operation times out. Other request/server deadlines may end it earlier. Used by ui/workspace-kit-recipes.js in kitReplRun. Integer 1–120000 ms; default 4000 ms. Device-local, independent of server settings.",
    "default": 4000,
    "min": 1,
    "max": 120000
  },
  "timing_workspace_kit_tools_1": {
    "group": "timing:workspace kit tools",
    "label": "Manual runner poll interval (ms)",
    "hint": "Repeat interval; lower values increase browser work and network traffic. Existing intervals take the new value after reload. Used by ui/workspace-kit-tools.js in kitRunTests. Integer 250–120000 ms; default 1200 ms. Device-local, independent of server settings.",
    "default": 1200,
    "min": 250,
    "max": 120000
  },
  "timing_workspace_kit_tools_2": {
    "group": "timing:workspace kit tools",
    "label": "GitHub panel scroll delay (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-kit-tools.js in kitAction. Integer 1–10000 ms; default 250 ms. Device-local, independent of server settings.",
    "default": 250,
    "min": 1,
    "max": 10000
  },
  "timing_workspace_kit_wiring_1": {
    "group": "timing:workspace kit wiring",
    "label": "File menu long-press threshold (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-kit-wiring.js. Integer 1–10000 ms; default 480 ms. Device-local, independent of server settings.",
    "default": 480,
    "min": 1,
    "max": 10000
  },
  "timing_workspace_kit_1": {
    "group": "timing:workspace kit",
    "label": "Workspace status settle (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-kit.js in kitOnBusy. Integer 1–10000 ms; default 400 ms. Device-local, independent of server settings.",
    "default": 400,
    "min": 1,
    "max": 10000
  },
  "timing_workspace_layout_1": {
    "group": "timing:workspace layout",
    "label": "Workspace export URL cleanup (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-layout.js. Integer 1–120000 ms; default 4000 ms. Device-local, independent of server settings.",
    "default": 4000,
    "min": 1,
    "max": 120000
  },
  "timing_workspace_prelude_1": {
    "group": "timing:workspace prelude",
    "label": "Preview build debounce (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-prelude.js. Integer 1–10000 ms; default 350 ms. Device-local, independent of server settings.",
    "default": 350,
    "min": 1,
    "max": 10000
  },
  "timing_workspace_runner_1": {
    "group": "timing:workspace runner",
    "label": "Test preview load cap (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-runner.js in wspRunCase. Integer 1–300000 ms; default 10000 ms. Device-local, independent of server settings. Related: app_test timeout_ms default/ceiling and app_test execution deadline on the server. Keep load and render waits below the total test budget.",
    "default": 10000,
    "min": 1,
    "max": 300000
  },
  "timing_workspace_runner_2": {
    "group": "timing:workspace runner",
    "label": "Test first-render settle (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-runner.js in wspRunCase. Integer 1–10000 ms; default 400 ms. Device-local, independent of server settings. Related: app_test timeout_ms default/ceiling and app_test execution deadline on the server. Keep load and render waits below the total test budget.",
    "default": 400,
    "min": 1,
    "max": 10000
  },
  "timing_workspace_runner_3": {
    "group": "timing:workspace runner",
    "label": "Browser test result deadline (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-runner.js in wspRunCase. Integer 1–300000 ms; default 20000 ms. Device-local, independent of server settings. Related: app_test timeout_ms default/ceiling and app_test execution deadline on the server. Keep load and render waits below the total test budget.",
    "default": 20000,
    "min": 1,
    "max": 300000
  },
  "timing_workspace_runner_4": {
    "group": "timing:workspace runner",
    "label": "Test final-error settle (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-runner.js in wspRunCase. Integer 1–10000 ms; default 150 ms. Device-local, independent of server settings. Related: app_test timeout_ms default/ceiling and app_test execution deadline on the server. Keep load and render waits below the total test budget.",
    "default": 150,
    "min": 1,
    "max": 10000
  },
  "timing_workspace_runner_5": {
    "group": "timing:workspace runner",
    "label": "Runner service poll interval (ms)",
    "hint": "Repeat interval; lower values increase browser work and network traffic. Existing intervals take the new value after reload. Used by ui/workspace-runner.js. Integer 100–10000 ms; default 900 ms. Device-local, independent of server settings. Related: app_test timeout_ms default/ceiling and app_test execution deadline on the server. Keep load and render waits below the total test budget.",
    "default": 900,
    "min": 100,
    "max": 10000
  },
  "timing_workspace_runner_6": {
    "group": "timing:workspace runner",
    "label": "Runner initial startup delay (ms)",
    "hint": "Delay before the browser action runs. Lower values improve responsiveness but may run before rendering or background work settles. Used by ui/workspace-runner.js. Integer 1–120000 ms; default 1500 ms. Device-local, independent of server settings. Related: app_test timeout_ms default/ceiling and app_test execution deadline on the server. Keep load and render waits below the total test budget.",
    "default": 1500,
    "min": 1,
    "max": 120000
  },
  "timing_workspace_1": {
    "group": "timing:workspace",
    "label": "Workspace watcher poll interval (ms)",
    "hint": "Repeat interval; lower values increase browser work and network traffic. Existing intervals take the new value after reload. Used by ui/workspace.js in wsWatch. Integer 500–120000 ms; default 5000 ms. Device-local, independent of server settings.",
    "default": 5000,
    "min": 500,
    "max": 120000
  },
  "timing_preview_load": {
    "group": "timing:workspace preview",
    "label": "Preview load cap (ms)",
    "hint": "Maximum wait for a preview frame to load. Distinct from browser-test load and result deadlines. Integer 100–30000 ms; default 2500 ms. Device-local; server configuration is separate.",
    "default": 2500,
    "min": 100,
    "max": 30000
  },
  "timing_autofix_delay": {
    "group": "timing:workspace verification",
    "label": "Automatic fix debounce (ms)",
    "hint": "Wait after errors before automatic fixing; allows the static checker to finish first. Integer 50–10000 ms; default 700 ms. Device-local; server configuration is separate.",
    "default": 700,
    "min": 50,
    "max": 10000
  },
  "timing_report_delay": {
    "group": "timing:workspace verification",
    "label": "Runtime report debounce (ms)",
    "hint": "Delay before posting the accumulated runtime report to the router. Keep below app_debug wait_ms when practical. Integer 50–10000 ms; default 1500 ms. Device-local; server configuration is separate.",
    "default": 1500,
    "min": 50,
    "max": 10000
  },
  "timing_check_delay": {
    "group": "timing:workspace verification",
    "label": "Static check debounce (ms)",
    "hint": "Delay before checking edited files; lower values increase checker CPU work. Integer 50–10000 ms; default 600 ms. Device-local; server configuration is separate.",
    "default": 600,
    "min": 50,
    "max": 10000
  },
  "timing_preview_settle": {
    "group": "timing:workspace verification",
    "label": "Preview verification settle (ms)",
    "hint": "Additional settle wait after preview load before treating runtime as verified. Integer 0–10000 ms; default 900 ms. Device-local; server configuration is separate.",
    "default": 900,
    "min": 0,
    "max": 10000
  },
  "timing_test_unit": {
    "group": "timing:workspace runner",
    "label": "Unit test deadline (ms)",
    "hint": "Deadline for one unit test in the isolated frame. The enclosing app_test/job deadline can expire earlier. Integer 100–60000 ms; default 5000 ms. Device-local; server configuration is separate.",
    "default": 5000,
    "min": 100,
    "max": 60000
  },
  "timing_test_poll": {
    "group": "timing:workspace runner",
    "label": "Assertion poll interval (ms)",
    "hint": "Delay between assertion/selector checks within a browser test step. Keep below step timeout. Integer 10–1000 ms; default 50 ms. Device-local; server configuration is separate.",
    "default": 50,
    "min": 10,
    "max": 1000
  },
  "timing_test_step": {
    "group": "timing:workspace runner",
    "label": "Browser test step timeout (ms)",
    "hint": "Default wait per UI test step when the case omits timeout_ms. Explicit step timeout_ms overrides it. Integer 100–30000 ms; default 2000 ms. Device-local; server configuration is separate.",
    "default": 2000,
    "min": 100,
    "max": 30000
  },
  "timing_runner_backoff": {
    "group": "timing:workspace runner",
    "label": "Runner failure backoff (ms)",
    "hint": "Pause after the router is unreachable or rejects runner authentication. Does not retry a model response. Integer 500–60000 ms; default 5000 ms. Device-local; server configuration is separate.",
    "default": 5000,
    "min": 500,
    "max": 60000
  },
  "timing_runner_wait": {
    "group": "timing:workspace runner",
    "label": "Runner long-poll wait (ms)",
    "hint": "Requested server wait_ms when taking browser test/probe work. Must not exceed the configured app_runner wait_ms ceiling or its execution deadline. Integer 0–25000 ms; default 20000 ms. Device-local; server configuration is separate.",
    "default": 20000,
    "min": 0,
    "max": 25000
  },
  "timing_manual_debug_wait": {
    "group": "timing:workspace verification",
    "label": "Manual debug wait (ms)",
    "hint": "Requested app_debug wait_ms for the manual debug action. Must not exceed its server-side argument ceiling. Integer 0–15000 ms; default 4000 ms. Device-local; server configuration is separate.",
    "default": 4000,
    "min": 0,
    "max": 15000
  },
  "timing_toast_error": {
    "group": "timing:notices",
    "label": "Error notice duration (ms)",
    "hint": "How long an error toast remains visible. Does not hide persistent error cards. Integer 1000–30000 ms; default 6000 ms. Device-local; server configuration is separate.",
    "default": 6000,
    "min": 1000,
    "max": 30000
  },
  "timing_toast_success": {
    "group": "timing:notices",
    "label": "Normal notice duration (ms)",
    "hint": "How long a non-error toast remains visible. Integer 500–30000 ms; default 3000 ms. Device-local; server configuration is separate.",
    "default": 3000,
    "min": 500,
    "max": 30000
  },
  "timing_stream_save": {
    "group": "timing:chat persistence",
    "label": "Stream save interval (ms)",
    "hint": "Minimum time between saving partial streamed responses. Longer values reduce storage writes but can lose more recent text on reload. Integer 500–30000 ms; default 5000 ms. Device-local; server configuration is separate.",
    "default": 5000,
    "min": 500,
    "max": 30000
  },
  "timing_progress_stall": {
    "group": "timing:chat complete",
    "label": "No-progress threshold (ms)",
    "hint": "Time without a model/tool progress update before the activity label warns. This is a display threshold, not a timeout and not extended by keepalives. Integer 1000–120000 ms; default 15000 ms. Device-local; server configuration is separate.",
    "default": 15000,
    "min": 1000,
    "max": 120000
  }
});
