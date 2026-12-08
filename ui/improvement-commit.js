// Persist the recovery journal BEFORE any server write. Writes and rollback
// use the existing file-tool hash preconditions; they are not a transaction.
async function improvementCommit(job, record, target, baseline, cursor = null) {
  if (await improvementHash(target.source) !== target.sha) throw new Error('History hash mismatch');
  improvementFresh(job, cursor === null);
  const current = await improvementCurrent(job);
  if (current.source !== job.source) throw new Error('Saved file changed; reload it before improving');
  const listing = await improvementTool(job, 'fs_list', { limit: 1 });
  if (listing.sig !== baseline.workspaceSig) throw new Error('Workspace changed during improvement; no change applied');
  improvementFresh(job, cursor === null);
  record.pending = { before: current, after: target };
  record.note = 'Write/check pending. Recover if interrupted.';
  record = await improvementStore(job.key, record);
  job.saving = true; improvementStage(job, 'Saving and checking the change');
  const readonly = job.ed?.readOnly;
  if (job.ed) job.ed.readOnly = true;
  let written = false;
  try {
    improvementFresh(job, cursor === null);
    await improvementTool(job, 'fs_write', { path: job.path, content: target.source, expect_sha256: current.sha });
    written = true;
    const after = await improvementCheck(job);
    if (improvementRegressed(baseline, after)) throw new Error('Workspace static checks regressed');
    const actual = await improvementCurrent(job);
    if (actual.sha !== target.sha) throw new Error('File changed after validation');
    if (cursor === null) { record.versions.push(target); record.cursor = record.versions.length - 1; }
    else { record.cursor = cursor; record.paused = true; }
    record.pending = null;
    record.note = cursor === null ? `Applied: ${target.reason}. Static checks passed; runtime behavior is not proven.` : 'History version restored. Automatic improvement paused; Resume to continue.';
    record = await improvementStore(job.key, record);
    written = false;
    improvementPublish(job, target);
    return record;
  } catch (error) {
    // If a response was lost, written may be false although the server saved.
    // Keep that journal pending: explicit recovery reconciles actual hashes.
    if (written) {
      improvementStage(job, 'Rolling back after a failed check');
      try {
        await improvementTool(job, 'fs_write', { path: job.path, content: current.source, expect_sha256: target.sha });
        record = await improvementLoad(job.key);
        record.pending = null; record.paused = true;
        record.note = `Rolled back: ${error.message}`.slice(0, 1000);
        await improvementStore(job.key, record);
        improvementPublish(job, current);
      } catch { /* keep durable pending journal; never overwrite a conflicting edit */ }
    }
    throw error;
  } finally { if (job.ed) job.ed.readOnly = readonly; job.saving = false; }
}
function improvementPublish(job, snapshot) {
  if (!job.ed || job.key !== improvementKey(job.path) || wsp.editing !== job.path || !job.ed.isConnected) return;
  if (job.ed.value !== job.source && job.ed.value !== snapshot.source) { wsp.stale = job.path; return; }
  const { selectionStart: a, selectionEnd: b, scrollTop: y, scrollLeft: x } = job.ed;
  improvement.applying = true;
  try {
    job.ed.value = snapshot.source;
    job.ed.dispatchEvent(new Event('input', { bubbles: true }));
    job.ed.setSelectionRange(Math.min(a, snapshot.source.length), Math.min(b, snapshot.source.length));
    job.ed.scrollTo(x, y); job.ed.dispatchEvent(new Event('scroll'));
    wsp.dirty = false; wsp.buffer = null; wsp.stale = null;
    wsp.cache.set(job.path, { content: snapshot.source, sha: snapshot.sha, sig: '', binary: false });
    wspPanes();
  } finally { improvement.applying = false; }
}
async function improvementRecover(job, record) {
  const p = record.pending;
  if (!p) return record;
  improvementFresh(job);
  if (await improvementHash(p.before.source) !== p.before.sha || await improvementHash(p.after.source) !== p.after.sha) throw new Error('Recovery journal hash mismatch');
  const actual = await improvementCurrent(job);
  if (actual.source !== job.source) throw new Error('Reload the saved file before recovery');
  const readonly = job.ed.readOnly;
  job.saving = true; job.ed.readOnly = true; improvementRender();
  try {
    if (actual.sha !== p.before.sha) {
      if (actual.sha !== p.after.sha) throw new Error('Recovery conflict: file changed externally; no overwrite performed');
      await improvementTool(job, 'fs_write', { path: job.path, content: p.before.source, expect_sha256: p.after.sha });
      improvementPublish(job, p.before);
    }
    record.pending = null; record.paused = true; record.note = 'Recovered to the pre-change version. Resume explicitly to continue.';
    return await improvementStore(job.key, record);
  } finally { job.ed.readOnly = readonly; job.saving = false; }
}
