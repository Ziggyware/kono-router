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
  // Byte-page the whole file: a line-capped read used to report long
  // files as "truncated" even when they fit the size limit.
  const parts = [];
  let offset = 0, sha = null, total = null;
  for (;;) {
    const r = await improvementTool(job, 'fs_read', { path: job.path, byte_offset: offset, byte_length: 16384, encoding: 'base64', ...(sha ? { expect_sha256: sha } : {}) });
    if (r.binary || typeof r.content !== 'string' || r.encoding !== 'base64') throw new Error('File is binary or changed while reading');
    if (total === null) { total = r.bytes; sha = r.sha256; }
    if (r.bytes !== total || r.sha256 !== sha || r.start_byte !== offset) throw new Error('File changed while reading');
    const raw = atob(r.content);
    if (raw.length !== r.range_bytes) throw new Error('Incomplete file page while reading');
    parts.push(Uint8Array.from(raw, (ch) => ch.charCodeAt(0)));
    offset = r.end_byte;
    if (r.next_byte_offset === null) break;
    if (r.next_byte_offset !== offset) throw new Error('File read made no progress');
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  if (at !== total) throw new Error('Incomplete file while reading');
  const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (content.length > 16000 || await improvementHash(content) !== sha) throw new Error('File is too large or changed while reading');
  return { source: content, sha, reason: 'Saved baseline', at: Date.now() };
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
