function boostFileJob({ batch, path }) {
  if (!BOOST_SOURCE.test(path) || wsp.dirty || wsp.stale || chatCtl || wsp.building || wsp.holdFix || !batch.paths.includes(path)) throw new Error('Boost requires an idle workspace with no unsaved/stale buffer');
  const ed = wsp.editing === path ? $('#wi-ed') : null;
  return { batch, path, profile: batch.config, manual: batch.manual, ed, base: batch.base, key: JSON.stringify([batch.base, batch.session, path]), source: ed?.value || '', abort: new AbortController(), saving: false };
}
function boostFresh(job) {
  const b = job.batch;
  if (!b.active || b.stop || boostSession !== b || b.base !== apiBase() || b.session !== sessionId() || b.startPath !== wsp.editing || b.activity !== improvement.lastInput || wsp.dirty || wsp.stale || chatCtl || document.hidden || !wsp.open || current !== 'chat' || (!b.manual && !preferences.improve) || job.abort.signal.aborted || (job.ed && (!job.ed.isConnected || job.ed.value !== job.source))) throw new Error('Boost paused: scope, editor, session or activity changed');
}
async function boostValidate(job, source, baseline, sha) {
  if (/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(job.path)) await improvementValidate(job, source);
  const candidate = await improvementTool(job, 'ws_check', { candidate: { path: job.path, content: source, expect_sha256: sha }, limit: 200 });
  if (!improvementDiagnosticsValid(candidate) || candidate.sig !== baseline.workspaceSig || !Array.isArray(candidate.diagnostics) || candidate.truncated || !candidate.semantic || candidate.semantic.skipped || candidate.candidate?.path !== job.path || candidate.candidate?.sha !== await improvementHash(source)) throw new Error('Complete dry-run candidate validation unavailable');
  if (improvementRegressed(baseline, candidate)) throw new Error('Candidate introduces workspace errors or warnings');
}
async function boostPlan(config, includePaused = false) {
  const c = boostParse(config), session = sessionId(), base = apiBase();
  const response = await req(base + '/v1/tools/execute', { method: 'POST', admin: true, body: { name: 'fs_list', arguments: { limit: 1000 } } });
  const r = response.results?.[0];
  if (!r?.ok || !Array.isArray(r.result?.files) || r.result.files.length > 1000 || !Number.isSafeInteger(r.result.total_files) || r.result.total_files !== r.result.files.length) throw new Error('Boost planning requires a complete file listing (maximum 1,000 files)');
  if (session !== sessionId() || base !== apiBase()) throw new Error('Session/router changed while planning');
  const selected = wsp.sel || wsp.editing || '';
  const candidates = r.result.files.filter((f) => typeof f.path === 'string' && boostMatches(c, f.path, selected)).sort((a, b) => a.path.localeCompare(b.path));
  const paths = [], skipped = [];
  for (const f of candidates) {
    if (f.bytes > 64000) { skipped.push({ path: f.path, reason: 'File exceeds bounded source size' }); continue; }
    const record = await improvementLoad(JSON.stringify([base, session, f.path]));
    if (!includePaused && (record.pending || record.paused || record.used >= 3 || record.versions.length >= 9)) { skipped.push({ path: f.path, reason: record.pending ? 'Recovery needed' : 'Paused, budget exhausted or history full' }); continue; }
    if (paths.length < c.maxFiles) paths.push(f.path);
    else skipped.push({ path: f.path, reason: 'Run file budget' });
  }
  return { paths, skipped, sig: r.result.sig, config: c, base, session };
}
