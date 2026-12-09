// Untrusted model output is data: exact anchors only, no scripts/tool calls.
function improvementProposal(raw, before, profile = null) {
  const limits = profile ? { focused: [1, 1000], balanced: [3, 2500], deep: [3, 4000] }[profile.intensity] : [3, 4000];
  if (typeof raw !== 'string' || raw.length > 12000) throw new Error('Invalid improvement response');
  let p;
  try { p = JSON.parse(raw); } catch { throw new Error('The model returned an invalid improvement proposal instead of JSON; source was not changed. Try again or select a different model.'); }
  if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.reason !== 'string' || !p.reason.trim() || p.reason.length > 600 || !Array.isArray(p.edits) || p.edits.length > limits[0]) throw new Error('Expected a reason and at most three exact edits');
  let source = before, size = 0;
  for (const edit of p.edits) {
    if (!edit || typeof edit !== 'object' || typeof edit.old !== 'string' || !edit.old || typeof edit.new !== 'string') throw new Error('Invalid edit');
    size += edit.old.length + edit.new.length;
    if (size > limits[1] || source.indexOf(edit.old) < 0 || source.indexOf(edit.old) !== source.lastIndexOf(edit.old)) throw new Error('Edit is too large or its anchor is not unique');
    source = source.replace(edit.old, () => edit.new);
  }
  if (!source.trim() || source.length > 16000) throw new Error('Candidate is empty or exceeds 16,000 characters');
  return { source, reason: p.reason.trim(), changed: source !== before };
}
async function improvementHash(source) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))).slice(0, 16);
  return btoa(String.fromCharCode(...hash)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function improvementRecord(value) {
  if (value === null || value === undefined) return { rev: 0, used: 0, paused: false, versions: [], cursor: -1, pending: null, review: null, note: '' };
  const v = value;
  const snapshot = (s) => s && typeof s.source === 'string' && s.source.length <= 16000 && typeof s.sha === 'string' && /^[\w-]{22}$/.test(s.sha) && typeof s.reason === 'string' && s.reason.length <= 600 && Number.isSafeInteger(s.at);
  if (!v || typeof v !== 'object' || !Number.isSafeInteger(v.rev) || v.rev < 0 || !Number.isInteger(v.used) || v.used < 0 || v.used > 3 || typeof v.paused !== 'boolean' || !Array.isArray(v.versions) || v.versions.length > 10 || !v.versions.every(snapshot) || !Number.isInteger(v.cursor) || v.cursor < -1 || v.cursor >= v.versions.length || (v.versions.length > 0 && v.cursor < 0) || typeof v.note !== 'string' || v.note.length > 1000 || (v.pending !== null && (!snapshot(v.pending.before) || !snapshot(v.pending.after)))) throw new Error('Invalid improvement history; export or clear it before continuing');
  if (v.review !== undefined && v.review !== null) {
    const r = v.review;
    if (!r || !snapshot(r.original) || !Array.isArray(r.candidates) || r.candidates.length > 3 || r.candidates.some((c) => !c || !['valid', 'unchanged', 'rejected'].includes(c.status) || typeof c.reason !== 'string' || c.reason.length > 600 || (c.status === 'valid' ? !snapshot(c.snapshot) : c.snapshot !== null))) throw new Error('Invalid improvement comparison');
  }
  return structuredClone({ ...v, review: v.review ?? null });
}
const improvementKey = (path) => JSON.stringify([apiBase(), sessionId(), path]);

// Bounded rolling checkpoints. Keep the original and the selected version;
// remove the oldest other checkpoint only when adding a new one would exceed
// the limit. A pending write has its own before/after recovery journal.
function improvementAppendVersion(record, snapshot) {
  if (record.versions[record.cursor]?.sha === snapshot.sha) return;
  while (record.versions.length >= 10) {
    const remove = record.versions.findIndex((_, index) => index !== 0 && index !== record.cursor);
    if (remove < 0) throw new Error('Cannot safely compact improvement history');
    record.versions.splice(remove, 1);
    if (remove < record.cursor) record.cursor--;
  }
  record.versions.push(snapshot);
  record.cursor = record.versions.length - 1;
}
