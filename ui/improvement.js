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
  return { ed, path, profile: boostParse(boostConfig), manual: options.manual === true, base: apiBase(), key: improvementKey(path), source: ed.value, abort: new AbortController(), saving: false };
}
async function improvementRunLocked(action = 'improve', targetIndex = null, options = {}) {
  if (improvement.job) return;
  let job, record, attemptCharged = false;
  const hold = wsp.holdFix;
  try {
    job = improvementJob(options); improvement.job = job; wsp.holdFix = true; improvementStage(job, 'Loading file history');
    record = await improvementLoad(job.key);
    if (action === 'recover') { await improvementRecover(job, record); return; }
    if (record.pending) throw new Error('An interrupted operation needs Recover before continuing');
    if (record.review && !['choose', 'keep'].includes(action)) throw new Error('Choose or discard the pending comparison before continuing');
    if (action === 'keep') {
      if (!record.review) throw new Error('No comparison to discard');
      record.review = null; record.paused = true; record.note = 'Kept the current file; comparison discarded. Resume budget to run again.';
      await improvementStore(job.key, record); improvement.note = record.note; improvement.blocked = false;
      return { status: 'unchanged', reason: record.note };
    }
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
    if (baseline.errors) {
      const examples = baseline.diagnostics.filter((d) => d.severity === 'error').slice(0, 2).map((d) => `${d.path}: ${d.message}`).join('; ');
      throw new Error(`Fix ${baseline.errors} existing workspace error(s) before boosting${examples ? ': ' + examples : '.'}`);
    }
    let target;
    if (action === 'choose') {
      const review = record.review, candidate = review?.candidates[targetIndex];
      if (!review || !candidate || candidate.status !== 'valid') throw new Error('That candidate is unavailable');
      if (current.sha !== review.original.sha || current.source !== review.original.source) throw new Error('Original file changed since comparison; keep current file and generate a new comparison');
      target = candidate.snapshot;
      improvementStage(job, 'Revalidating selected candidate');
      await boostValidate(job, target.source, baseline, current.sha);
    } else if (action === 'improve' && job.batch?.manual) {
      improvementAppendVersion(record, current);
      record.review = { original: current, candidates: [] };
      record.note = 'Generating comparison candidates; the original remains unchanged.';
      record = await improvementStore(job.key, record);
      for (let i = record.used; i < 3; i++) {
        improvementFresh(job, true);
        record.used++; record = await improvementStore(job.key, record); attemptCharged = true;
        improvementStage(job, `Generating candidate ${i + 1} of 3`);
        let entry;
        try {
          const proposal = await improvementRequest(job, i + 1);
          attemptCharged = false;
          improvementFresh(job, true);
          if (!proposal.changed) entry = { status: 'unchanged', reason: proposal.reason, snapshot: null };
          else if (record.review.candidates.some((c) => c.snapshot?.source === proposal.source)) entry = { status: 'rejected', reason: 'Duplicate of an earlier candidate.', snapshot: null };
          else {
            const snapshot = { source: proposal.source, sha: await improvementHash(proposal.source), reason: proposal.reason, at: Date.now() };
            improvementStage(job, `Validating candidate ${i + 1} of 3`);
            await boostValidate(job, snapshot.source, baseline, current.sha);
            improvementFresh(job, true);
            entry = { status: 'valid', reason: proposal.reason, snapshot };
          }
        } catch (error) {
          if (error?.code === 'BOOST_UPSTREAM_UNAVAILABLE' || job.abort.signal.aborted) throw error;
          attemptCharged = false;
          improvementFresh(job, true); // cancellation and changed state abort the whole run
          entry = { status: 'rejected', reason: String(error.message || error).slice(0, 600), snapshot: null };
        }
        record.review.candidates.push(entry);
        record.note = `Comparison: ${record.review.candidates.length} candidate(s) generated; choose a version.`;
        record = await improvementStore(job.key, record);
      }
      const valid = record.review.candidates.filter((candidate) => candidate.status === 'valid').length;
      record.note = valid ? `Comparison ready: ${valid} valid candidate(s). Review before applying.` : 'No candidate passed validation or proposed a change. Review the reasons, keep the current file, then resume the budget to retry.';
      record = await improvementStore(job.key, record);
      improvement.note = record.note; improvement.blocked = false;
      return { status: 'review', reason: record.note };
    } else if (action === 'history') {
      target = record.versions[targetIndex];
      if (!target || current.sha !== record.versions[record.cursor]?.sha) throw new Error('History conflict: current file is not the selected version');
      improvementStage(job, 'Validating the proposed change');
      await boostValidate(job, target.source, baseline, current.sha);
    } else {
      improvementAppendVersion(record, current);
      record.used++; record.pending = { before: current, after: current }; record.note = 'Reviewing one focused improvement…';
      record = await improvementStore(job.key, record); attemptCharged = true;
      improvement.note = record.note; improvementRender();
      improvementStage(job, 'Requesting a focused proposal from the model');
      const proposal = await improvementRequest(job);
      attemptCharged = false;
      improvementFresh(job, true);
      if (!proposal.changed) { record.pending = null; record.paused = true; record.note = 'No change: ' + proposal.reason; await improvementStore(job.key, record); return { status: 'unchanged', reason: record.note }; }
      target = { source: proposal.source, sha: await improvementHash(proposal.source), reason: proposal.reason, at: Date.now() };
      improvementStage(job, 'Validating the proposed change');
      await boostValidate(job, target.source, baseline, current.sha);
    }
    record = await improvementCommit(job, record, target, baseline, action === 'history' ? targetIndex : null);
    if (action === 'choose') { record.review = null; record.paused = true; record.note = 'Selected candidate applied. Resume the budget explicitly to generate more candidates.'; record = await improvementStore(job.key, record); }
    improvement.note = record.note; improvement.blocked = false;
    if (wsp.live) await wspProbe().catch(() => {}); else await wsRefresh(true).catch(() => {});
    return { status: 'applied', reason: target.reason };
  } catch (e) {
    improvement.note = String(e.message).slice(0, 900); improvement.blocked = true;
    if (job && record) {
      try { const latest = await improvementLoad(job.key); if (latest.pending?.before.sha === latest.pending?.after.sha) latest.pending = null; if ((e?.code === 'BOOST_UPSTREAM_UNAVAILABLE' || job.abort.signal.aborted) && attemptCharged) { latest.used = Math.max(0, latest.used - 1); if (latest.review && latest.review.candidates.length === 0) latest.review = null; } latest.paused = true; if (latest.note.startsWith('Rolled back:')) improvement.note = latest.note; latest.note = improvement.note; await improvementStore(job.key, latest); } catch { /* retained pending journal is the recovery authority */ }
    }
    return { status: 'failed', reason: improvement.note };
  } finally {
    wsp.holdFix = hold; improvement.job = null;
    improvement.next = Date.now() + preferences.improveInterval * 1000;
    improvementRefresh();
  }
}
