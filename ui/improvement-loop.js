// The status and scheduler share the same gates; never relax edit safety to
// make the UI appear active. The interval is measured from the latest input
// or the end of the previous run, whichever is later.
function improvementWaitReason(now = Date.now()) {
  if (!preferences.improve) return 'Automatic source boosting is off.';
  if (improvement.blocked) return improvement.note || 'Source boosting is paused.';
  if (document.hidden) return 'Return to this tab to start a run.';
  if (!wsp.open) return 'Open the workspace to start a run.';
  if (current !== 'chat') return 'Return to Chat to start a run.';
  if (wsp.dirty) return 'Save or discard unsaved edits before boosting.';
  if (wsp.stale) return 'Resolve the stale file before boosting.';
  if (chatCtl) return 'Wait for the current chat response to finish.';
  if (wsp.building) return 'Wait for the workspace build to finish.';
  if (wsp.holdFix) return 'Wait for the workspace safety operation to finish.';
  if (boostSession?.emptyKey && boostSession.emptyKey === boostIdleKey()) return 'No eligible files in this scope. Change the scope, files, or resume file budgets to try again.';
  const readyAt = Math.max(improvement.next, improvement.lastInput + preferences.improveInterval * 1000);
  if (now < readyAt) return `Waiting ${Math.ceil((readyAt - now) / 1000)}s for the idle interval or cooldown; edits reset the idle timer.`;
  return '';
}
let improvementPreferenceState = null;
function improvementPreferences() {
  const state = `${preferences.improve}:${preferences.improveInterval}`;
  if (state !== improvementPreferenceState) {
    if (improvementPreferenceState !== null) {
      const enabling = !improvementPreferenceState.startsWith('true:') && preferences.improve;
      improvement.lastInput = enabling ? Date.now() - preferences.improveInterval * 1000 : Date.now();
      if (enabling) improvement.next = 0;
      improvement.blocked = false;
    }
    improvementPreferenceState = state;
  }
  if (!preferences.improve) {
    if (improvement.job && !improvement.job.manual && !improvement.job.saving) improvement.job.abort.abort();
    if (!boostSession?.active) improvement.note = 'No passes scheduled';
  }
  improvementRender();
}
globalThis.improvementSettings = improvementPreferences;
function improvementTick() {
  const job = improvement.job;
  if (job && !job.saving && (document.hidden || !wsp.open || current !== 'chat' || (!job.batch && wsp.editing !== job.path) || chatCtl || job.key !== improvementKey(job.path))) job.abort.abort();
  improvementRender();
  if (boostSession?.active || improvement.job || improvementWaitReason()) return;
  boostStart({ automatic: true });
}
setInterval(improvementTick, 1000);
