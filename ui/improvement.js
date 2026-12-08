const improvement = { job: null, applying: false, lastInput: Date.now(), next: 0, note: 'No passes scheduled', blocked: false };
globalThis.improvementSaving = () => Boolean(improvement.job?.saving);
function improvementStage(job, stage) {
  if (!job) return;
  job.stage = stage;
  improvementRender();
  if (typeof boostRenderRun === 'function') boostRenderRun();
}
function improvementJob(options = {}) {
  if (options.batch) return boostFileJob(options);
  const ed = $('#wi-ed'), path = wsp.editing;
  if (!ed || !BOOST_SOURCE.test(path || '') || ed.value.length > 16000 || wsp.dirty || wsp.stale || chatCtl || wsp.building || wsp.holdFix) throw new Error('Waiting for an idle, saved source file (maximum 16,000 characters)');
  return { ed, path, profile: boostParse(boostConfig), manual: false, base: apiBase(), key: improvementKey(path), source: ed.value, abort: new AbortController(), saving: false };
}
async function improvementRunLocked(action = 'improve', targetIndex = null, options = {}) {
  if (improvement.job) return;
  let job, record;
  const hold = wsp.holdFix;
  try {
    job = improvementJob(options); improvement.job = job; wsp.holdFix = true; improvementStage(job, 'Loading file history');
    record = await improvementLoad(job.key);
    if (action === 'recover') { await improvementRecover(job, record); return; }
    if (record.pending) throw new Error('An interrupted operation needs Recover before continuing');
    if (action === 'resume') {
      record.used = 0; record.paused = false; record.note = 'Resumed: at most three improvement attempts.';
      await improvementStore(job.key, record); improvement.blocked = false; if (boostSession) boostSession.emptyKey = null; improvement.note = record.note; improvement.next = Date.now() + preferences.improveInterval * 1000; return;
    }
    if (action === 'improve' && ((!preferences.improve && !job.manual) || record.paused || record.used >= 3)) { improvement.note = record.note || 'Paused: three-attempt budget reached. Resume explicitly.'; return { status: 'paused', reason: improvement.note }; }
    improvementStage(job, 'Reading saved source');
    const current = await improvementCurrent(job);
    if (job.batch && !job.ed) job.source = current.source;
    improvementFresh(job, action === 'improve');
    if (current.source !== job.source) throw new Error('Saved file changed; reload it first');
    improvementStage(job, 'Checking existing workspace diagnostics');
    const baseline = await improvementCheck(job);
    if (baseline.errors) throw new Error('Fix existing workspace errors before automatic improvement');
    let target;
    if (action === 'history') {
      target = record.versions[targetIndex];
      if (!target || current.sha !== record.versions[record.cursor]?.sha) throw new Error('History conflict: current file is not the selected version');
      improvementStage(job, 'Validating the proposed change');
      await boostValidate(job, target.source, baseline, current.sha);
    } else {
      if (record.versions.length >= 9) throw new Error('History is full. Export it, then clear it to continue');
      if (record.versions[record.cursor]?.sha !== current.sha) { record.versions.push(current); record.cursor = record.versions.length - 1; }
      record.used++; record.pending = { before: current, after: current }; record.note = 'Reviewing one focused improvement…';
      record = await improvementStore(job.key, record);
      improvement.note = record.note; improvementRender();
      improvementStage(job, 'Requesting a focused proposal from the model');
      const proposal = await improvementRequest(job);
      improvementFresh(job, true);
      if (!proposal.changed) { record.pending = null; record.paused = true; record.note = 'No change: ' + proposal.reason; await improvementStore(job.key, record); return { status: 'unchanged', reason: record.note }; }
      target = { source: proposal.source, sha: await improvementHash(proposal.source), reason: proposal.reason, at: Date.now() };
      improvementStage(job, 'Validating the proposed change');
      await boostValidate(job, target.source, baseline, current.sha);
    }
    record = await improvementCommit(job, record, target, baseline, action === 'history' ? targetIndex : null);
    improvement.note = record.note;
    if (wsp.live) await wspProbe().catch(() => {}); else await wsRefresh(true).catch(() => {});
    return { status: 'applied', reason: target.reason };
  } catch (e) {
    improvement.note = String(e.message).slice(0, 900); improvement.blocked = true;
    if (job && record) {
      try { const latest = await improvementLoad(job.key); if (latest.pending?.before.sha === latest.pending?.after.sha) latest.pending = null; latest.paused = true; if (latest.note.startsWith('Rolled back:')) improvement.note = latest.note; latest.note = improvement.note; await improvementStore(job.key, latest); } catch { /* retained pending journal is the recovery authority */ }
    }
    return { status: 'failed', reason: improvement.note };
  } finally {
    wsp.holdFix = hold; improvement.job = null;
    improvement.next = Date.now() + preferences.improveInterval * 1000;
    improvementRefresh();
  }
}
