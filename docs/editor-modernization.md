# Modern editor palettes and parallel refactor planning

## Appearance

Settings → Editor → Editor color scheme now offers Aurora (midnight teal), Tokyo
(violet night), Graphite (neutral dark), and Paper (warm light). Existing Visual
Studio, follow-app, classic and custom schemes remain available; the default and
saved choices are unchanged. These palettes apply only to the editor, not the
app preview. Each supplied foreground/token color has a tested contrast ratio
of at least 4.5:1 against its background. Token styling does not change font,
line-height, or padding, keeping the textarea/highlight overlay aligned. Editor
theme changes now trigger the existing gutter measurement observer.

## Parallel refactor review

Open a saved file → Toolkit → Editor & refactor → Parallel refactor review.
Choose two or three reviewers in Settings → Editor. The preview describes the
correctness, structure and optional test-strategy lanes. **Stage review plan**
puts an inspectable agent_team brief in the composer. Sending remains a separate
user action; opening or staging a plan does not execute tools or consume models.
Existing draft-preservation behavior is reused.

The brief asks the existing chat tool plane to run read-only reviewers in
parallel, reconcile partial failures/conflicts, then use one coordinator for
writes. It requests current hashes, a checkpoint, conditional patches and tests.
This is an orchestration prompt, not a new transactional refactor engine: actual
execution depends on model compliance, available tools and permissions. Existing
agent_team role scoping supplies read-only review capabilities. Failure or lack
of agent_team must be disclosed, not presented as successful parallel work.
Unsaved/stale buffers and busy chat are blocked when opening/staging the plan;
workspace/session/endpoint/file changes invalidate the preview before staging.
No guarantee is made about user changes after sending; existing hash guards
remain essential. Reports and file contents are explicitly untrusted data.

## Verification

Full suite: 532 passed / 0 failed / 22 ignored. Full typecheck, architecture,
generated-index freshness, changed JS syntax and diff checks pass. Real browser
theme rendering and live-provider parallel execution have not been verified.
