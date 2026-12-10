function improvementFresh(job, enabled = false) {
  if (job.batch) return boostFresh(job);
  if (job.key !== improvementKey(job.path) || wsp.editing !== job.path || !job.ed.isConnected || wsp.dirty || job.ed.value !== job.source || chatCtl || (enabled && ((!preferences.improve && !job.manual) || document.hidden || !wsp.open || current !== 'chat' || job.abort.signal.aborted))) throw new Error('Paused: editor, session, connection, or chat changed');
}
async function improvementTool(job, name, args) {
  if (job.key !== improvementKey(job.path)) throw new Error('Session or router changed; return to the original session to recover');
  const response = await req(job.base + '/v1/tools/execute', { method: 'POST', admin: true, body: { name, arguments: args } });
  const result = response.results?.[0];
  if (!result?.ok) throw new Error(result?.error || 'Workspace tool failed');
  return result.result;
}
async function improvementCurrent(job) {
  const r = await improvementTool(job, 'fs_read', { path: job.path, limit: 5000 });
  if (r.binary || r.truncated || typeof r.content !== 'string' || r.content.length > 16000 || await improvementHash(r.content) !== r.sha256) throw new Error('File is binary, too large, truncated, or changed while reading');
  return { source: r.content, sha: r.sha256, reason: 'Saved baseline', at: Date.now() };
}
async function improvementCheck(job) {
  const start = await improvementTool(job, 'fs_list', { limit: 1 });
  const r = await improvementTool(job, 'ws_check', { limit: 200 });
  if (!improvementDiagnosticsValid(r)) throw new Error('Complete workspace static validation is unavailable');
  const end = await improvementTool(job, 'fs_list', { limit: 1 });
  if (start.sig !== end.sig) throw new Error('Workspace changed during checks');
  return { ...r, workspaceSig: end.sig };
}
function improvementRegressed(before, after) {
  const signature = (d) => JSON.stringify([d.path, d.severity, d.source, d.message]);
  const previous = before.diagnostics.map(signature);
  return after.diagnostics.some((d) => { const at = previous.indexOf(signature(d)); if (at < 0) return true; previous.splice(at, 1); return false; });
}
function improvementValidate(job, after) {
  return new Promise((resolve, reject) => {
    let worker, timer;
    const done = (error) => { clearTimeout(timer); worker?.terminate(); job.abort.signal.removeEventListener('abort', canceled); error ? reject(error) : resolve(); };
    const canceled = () => done(new Error('Improvement canceled'));
    try {
      if (job.abort.signal.aborted) return canceled();
      worker = new Worker('/ui/improvement-worker.js');
      worker.onerror = (e) => { e.preventDefault(); done(new Error('Candidate validation unavailable')); };
      worker.onmessage = ({ data }) => done(data.ok === true ? null : new Error(data.error || 'Candidate failed validation'));
      job.abort.signal.addEventListener('abort', canceled, { once: true });
      timer = setTimeout(() => done(new Error('Candidate validation timed out')), (globalThis.konoTiming?.('timing_improvement_io_1') ?? 30000));
      worker.postMessage({ path: job.path, before: job.source, after });
    } catch (e) { done(e); }
  });
}

function improvementDiagnosticsValid(r) {
  return r && !(!Number.isSafeInteger(r.errors) || !Number.isSafeInteger(r.warnings) || !Number.isSafeInteger(r.files_checked) || r.files_checked < 1 || r.errors < 0 || r.warnings < 0 || r.truncated || !r.semantic || r.semantic.skipped || !Array.isArray(r.diagnostics) || typeof r.sig !== 'string' || r.diagnostics.length !== r.errors + r.warnings || r.diagnostics.some((d) => !d || typeof d.path !== 'string' || typeof d.message !== 'string' || !['error', 'warning'].includes(d.severity)));
}
