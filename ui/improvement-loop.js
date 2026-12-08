function improvementPreferences() {
  improvement.lastInput = Date.now(); improvement.blocked = false;
  if (!preferences.improve) { if (!improvement.job?.saving) improvement.job?.abort.abort(); improvement.note = 'No passes scheduled'; }
  improvementRender();
}
globalThis.improvementSettings = improvementPreferences;
function improvementTick() {
  const job = improvement.job;
  if (job && !job.saving && (document.hidden || !wsp.open || current !== 'chat' || (!job.batch && wsp.editing !== job.path) || chatCtl || job.key !== improvementKey(job.path))) job.abort.abort();
  if (boostSession?.active) return;
  if (!preferences.improve || improvement.job || improvement.blocked || document.hidden || !wsp.open || current !== 'chat' || Date.now() < Math.max(improvement.next, improvement.lastInput + preferences.improveInterval * 1000)) return;
  if (wsp.dirty || wsp.stale || chatCtl || wsp.building || wsp.holdFix) return;
  boostStart({ automatic: true });
}
setInterval(improvementTick, 1000);
