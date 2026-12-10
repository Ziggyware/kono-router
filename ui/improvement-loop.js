// Boost is explicitly started by the user; legacy automatic preferences are ignored.
function improvementWaitReason() {
  if (improvement.blocked) return improvement.note || 'Source boosting is paused.';
  if (document.hidden) return 'Return to this tab to start a run.';
  if (!wsp.open) return 'Open the workspace to start a run.';
  if (current !== 'chat') return 'Return to Chat to start a run.';
  if (wsp.dirty) return 'Save or discard unsaved edits before boosting.';
  if (wsp.stale) return 'Resolve the stale file before boosting.';
  if (chatCtl) return 'Wait for the current chat response to finish.';
  if (wsp.building) return 'Wait for the workspace build to finish.';
  if (wsp.holdFix) return 'Wait for the workspace safety operation to finish.';
  return '';
}
function improvementPreferences() { improvementRender(); }
globalThis.improvementSettings = improvementPreferences;
function improvementTick() {
  const job = improvement.job;
  if (job && !job.saving && (document.hidden || !wsp.open || current !== 'chat' || (!job.batch && wsp.editing !== job.path) || chatCtl || job.key !== improvementKey(job.path))) job.abort.abort();
  improvementRender();
}
// Safety monitoring only: this never starts a run.
setInterval(improvementTick, (globalThis.konoTiming?.('timing_improvement_loop_1') ?? 1000));
