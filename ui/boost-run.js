let boostSession = null;
const boostRunKey = (base = apiBase(), session = sessionId()) => 'boost.runs.' + JSON.stringify([base, session]);
function boostRuns(base, session) {
  const list = store.get(boostRunKey(base, session), []);
  if (!Array.isArray(list) || list.length > 10) throw new Error('Invalid run summaries; clear them before boosting');
  for (const r of list) {
    if (!r || typeof r.id !== 'string' || r.id.length > 80 || !Number.isSafeInteger(r.at) || typeof r.active !== 'boolean' || typeof r.note !== 'string' || r.note.length > 900 || !Array.isArray(r.paths) || r.paths.length > 25 || r.paths.some((p) => typeof p !== 'string' || p.length > 512) || !Array.isArray(r.results) || r.results.length > 25 || r.results.some((v) => !v || !r.paths.includes(v.path) || !['applied', 'failed', 'paused', 'unchanged', 'review'].includes(v.status) || typeof v.reason !== 'string' || v.reason.length > 900)) throw new Error('Invalid run summary; clear summaries before boosting');
    boostParse(r.config);
  }
  return list;
}
// Suppress repeated empty automatic plans until the scope or workspace changes.
function boostIdleKey() {
  return JSON.stringify([apiBase(), sessionId(), boostConfig, wsp.sel || '', wsp.editing || '',
    (typeof wsFiles === 'undefined' ? [] : wsFiles.map((f) => [f.path, f.bytes, f.mtime]))]);
}
function boostSaveRun(b) {
  const run = { id: b.id, at: b.at, config: b.config, paths: b.paths, results: b.results, active: b.active, note: String(b.note || '').slice(0, 900) };
  const previous = boostRuns(b.base, b.session).filter((r) => r?.id !== b.id);
  if (!store.set(boostRunKey(b.base, b.session), [run, ...previous].slice(0, 10))) throw new Error('Run summary storage unavailable; boosting paused');
}
async function boostStart({ automatic = false } = {}) {
  if (boostSession?.active || improvement.job) return;
  const b = { id: crypto.randomUUID(), at: Date.now(), active: true, stop: false, results: [], paths: [], base: apiBase(), session: sessionId(), config: boostParse(boostConfig), startPath: wsp.editing, activity: improvement.lastInput, manual: !automatic, note: 'Planning scope…' };
  boostSession = b; improvementRender(); boostRenderRun();
  try {
    if (document.hidden || !wsp.open || current !== 'chat' || wsp.dirty || wsp.stale || chatCtl) throw new Error('Open an idle workspace and save edits before boosting');
    // Persist before network planning so a reload cannot silently erase an interrupted run.
    boostSaveRun(b);
    const plan = await boostPlan(b.config);
    if (b.stop || boostSession !== b || b.base !== apiBase() || b.session !== sessionId() || b.startPath !== wsp.editing || b.activity !== improvement.lastInput || document.hidden || !wsp.open || current !== 'chat' || wsp.dirty || wsp.stale || chatCtl || (!b.manual && !preferences.improve)) throw new Error(b.stop ? 'Stop requested during planning' : 'Workspace or activity changed during planning; retry');
    b.paths = plan.paths; b.note = `${b.paths.length} eligible files; ${plan.skipped.length} skipped. Run configuration is frozen.`;
    boostSaveRun(b); boostRenderRun();
    if (!b.paths.length) {
      b.note = plan.skipped.length ? `No eligible files: ${plan.skipped.length} skipped. Preview the plan to see why.` : 'No matching source files. Select a file or adjust the boost scope and filters.';
      improvement.note = b.note;
      if (automatic) b.emptyKey = boostIdleKey();
      return;
    }
    for (const path of b.paths) {
      if (b.stop) break;
      const job = boostFileJob({ batch: b, path }); boostFresh(job);
      b.note = 'Boosting ' + path; boostRenderRun();
      const result = await improvementExclusive(job.key, () => improvementRunLocked('improve', null, { batch: b, path }));
      b.results.push({ path, status: result?.status || 'paused', reason: String(result?.reason || 'Paused').slice(0, 900) });
      boostSaveRun(b); boostRenderRun();
      if (!result || result.status === 'failed') { b.stop = true; b.note = result?.reason || 'File run paused'; break; }
    }
  } catch (e) { b.note = String(e.message).slice(0, 900); b.stop = true; }
  finally {
    b.active = false;
    b.note = b.stop ? 'Stopped: ' + b.note : b.paths.length ? `Completed ${b.results.length}/${b.paths.length} files: ${b.results.filter((r) => r.status === 'applied').length} changed, ${b.results.filter((r) => r.status === 'review').length} awaiting comparison, ${b.results.filter((r) => !['applied', 'review'].includes(r.status)).length} unchanged or paused. Static checks do not prove runtime behavior.` : b.note;
    try { boostSaveRun(b); } catch (e) { b.note = e.message; }
    improvement.next = Date.now() + preferences.improveInterval * 1000;
    improvementRender(); boostRenderRun();
  }
}
function boostStop() {
  if (boostSession?.active) { boostSession.stop = true; boostSession.note = 'Stop requested; any save/check/recovery already underway will finish.'; }
  if (!improvement.job?.saving) improvement.job?.abort.abort();
  improvementRender(); boostRenderRun();
}
async function boostResetBudgets() {
  if (boostSession?.active || improvement.job) throw new Error('Wait for the current run');
  const plan = await boostPlan(boostConfig, true);
  for (const path of plan.paths) {
    if (plan.session !== sessionId() || plan.base !== apiBase()) throw new Error('Session/router changed while resuming budgets; some files may already be resumed');
    const key = JSON.stringify([plan.base, plan.session, path]);
    await improvementExclusive(key, async () => {
      const record = await improvementLoad(key);
      if (plan.session !== sessionId() || plan.base !== apiBase()) throw new Error('Session/router changed while resuming budgets; some files may already be resumed');
      if (record.pending || record.review) throw new Error(path + ': recover or resolve the pending comparison first');
      record.used = 0; record.paused = false; record.note = 'Boost scope budget resumed.';
      await improvementStore(key, record);
    });
  }
  improvement.blocked = false; if (boostSession) boostSession.emptyKey = null; improvement.next = Date.now() + preferences.improveInterval * 1000;
  return plan.paths.length;
}
