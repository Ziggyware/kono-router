
// Exact line-oriented replacement diff: common prefix/suffix are retained;
// the middle is shown as removed and added rather than claiming an optimal diff.
function improvementComparisonDiff(before, after) {
  const a = before.split('\n'), b = after.split('\n');
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  return [...a.slice(start, endA).map((x) => '- ' + x), ...b.slice(start, endB).map((x) => '+ ' + x)].join('\n') || '(no change)';
}
function improvementRenderComparison(record, running) {
  const box = $('#improvement-comparison'); if (!box) return;
  const key = JSON.stringify([improvementView.key, record?.rev, Boolean(record?.review), running]);
  if (box.dataset.renderKey === key) return;
  box.dataset.renderKey = key; box.replaceChildren();
  const review = record?.review; if (!review) return;
  const heading = document.createElement('h4'); heading.textContent = 'Compare original and candidates'; box.append(heading);
  const explanation = document.createElement('p'); explanation.textContent = 'The original stays saved until you choose a candidate. Diffs show changed lines; static checks do not prove behavior.'; box.append(explanation);
  const original = document.createElement('details'); original.open = true;
  const summary = document.createElement('summary'); summary.textContent = 'Original saved source'; original.append(summary);
  const text = document.createElement('pre'); text.textContent = review.original.source; original.append(text); box.append(original);
  const keep = document.createElement('button'); keep.type = 'button'; keep.dataset.improvement = 'keep'; keep.textContent = 'Keep current file and discard candidates'; keep.disabled = running; box.append(keep);
  review.candidates.forEach((c, i) => {
    const section = document.createElement('section');
    const title = document.createElement('h4'); title.textContent = `Candidate ${i + 1} · ${c.status}`; section.append(title);
    const reason = document.createElement('p'); reason.textContent = c.reason; section.append(reason);
    if (c.status === 'valid') {
      const diff = document.createElement('pre'); diff.textContent = improvementComparisonDiff(review.original.source, c.snapshot.source); section.append(diff);
      const button = document.createElement('button'); button.type = 'button'; button.dataset.improvement = 'choose'; button.dataset.candidate = String(i); button.textContent = `Apply candidate ${i + 1}`; button.disabled = running || Boolean(record.pending); section.append(button);
    }
    box.append(section);
  });
}
let improvementView = { key: '', record: null, error: '' };
function improvementRender() {
  const r = improvementView.record, busy = Boolean(improvement.job);
  const running = busy || Boolean(boostSession?.active);
  const wait = running ? '' : improvementWaitReason();
  const note = busy ? `${improvement.job.stage || 'Reviewing source'} · ${improvement.job.path}${improvement.job.saving ? ' · safety recovery will finish even if stopped.' : ''}`
    : boostSession?.active ? boostSession.note || 'Preparing source boost…'
    : improvementView.error ? 'History unavailable: ' + improvementView.error
    : r?.pending ? 'Interrupted write: Recover before continuing.'
    : r?.review ? (r.note || 'Review candidates below or keep the current file.')
    : (improvement.note.startsWith('No ') ? (wait ? wait + ' Last run: ' : '') + improvement.note : wait) || (r?.paused ? (r.note || 'This file is paused. Resume to continue.') : r?.used >= 3 ? 'This file’s attempt budget is exhausted. Resume explicitly.' : r?.note || 'Ready to plan a run.');
  for (const el of $$('.improvement-status')) {
    const text = `On demand · ${note}${r ? ` · ${r.used}/3 attempts · version ${r.cursor + 1}/${r.versions.length}` : ''}`;
    if (el.textContent !== text) el.textContent = text;
  }
  for (const b of $$('[data-improvement]')) {
    const a = b.dataset.improvement;
    b.disabled = running || !r || (a === 'previous' && (r.cursor <= 0 || Boolean(r.pending))) || (a === 'next' && (r.cursor >= r.versions.length - 1 || Boolean(r.pending))) || (a === 'recover' && !r.pending) || (['choose', 'keep'].includes(a) && Boolean(r.pending)) || (a === 'resume' && Boolean(r.pending || r.review)) || (['previous', 'next'].includes(a) && Boolean(r.review));
  }
  const badge = $('#improvement-state');
  if (badge) {
    const state = running ? 'Running' : improvementView.error ? 'History unavailable' : r?.pending ? 'Recovery needed' : r?.review ? 'Review' : improvement.blocked || r?.paused || r?.used >= 3 ? 'Paused' : wait ? 'Waiting' : 'Ready';
    if (badge.textContent !== state) badge.textContent = state;
  }
  if (typeof boostActivityRender === 'function') boostActivityRender(wait);
  improvementRenderComparison(r, running);
  const diff = $('#improvement-diff');
  if (diff) {
    const previous = r?.versions[r.cursor - 1], selected = r?.versions[r.cursor];
    const text = r?.pending ? `Pending candidate (not confirmed):\n${r.pending.after.source}` : selected ? `Version ${r.cursor + 1}: ${selected.reason}\n${previous ? 'BEFORE\n' + previous.source + '\nAFTER\n' : ''}${selected.source}` : 'No retained versions for this file.';
    if (diff.textContent !== text) diff.textContent = text;
  }
}
async function improvementRefresh() {
  const path = wsp.editing;
  if (!path) return;
  const key = improvementKey(path);
  try {
    const record = await improvementLoad(key);
    if (key !== improvementKey(wsp.editing)) return;
    improvementView = { key, record, error: '' };
    if (record.review) { const panel = $('#wsp-ed .improvement-panel'); if (panel) panel.open = true; }
  } catch (e) {
    if (!wsp.editing || key !== improvementKey(wsp.editing)) return;
    improvementView = { key, record: null, error: e.message };
  }
  improvementRender();
}
globalThis.improvementUI = (ed, path) => {
  if (improvementView.key !== improvementKey(path)) { improvement.blocked = false; improvement.lastInput = Date.now(); improvementView = { key: improvementKey(path), record: null, error: '' }; }
  const panel = document.createElement('details'); panel.className = 'improvement-panel';
  panel.innerHTML = '<summary>Source improvement: <span id="improvement-state">Ready</span> · view history</summary><p class="improvement-status" role="status"></p><div class="improvement-actions">' + [['resume', 'Resume budget (3)'], ['previous', 'Previous'], ['next', 'Next'], ['recover', 'Recover'], ['export', 'Export history'], ['clear', 'Clear history']].map(([a, label]) => `<button type="button" data-improvement="${a}">${label}</button>`).join('') + '</div><p>Previous/Next restore saved file contents and pause further changes. History keeps the original and selected checkpoints plus recent versions; older intermediate versions are discarded as it fills. Export history to retain them. Local history is not a backup.</p><div id="improvement-comparison"></div><pre id="improvement-diff"></pre>';
  ed.parentElement.before(panel);
  for (const event of ['input']) ed.addEventListener(event, () => { if (!improvement.applying) { improvement.lastInput = Date.now(); if (!improvement.job?.saving) improvement.job?.abort.abort(); } });
  improvementRefresh();
};
document.addEventListener('click', async (event) => {
  const action = event.target.closest('[data-improvement]')?.dataset.improvement;
  if (!action || improvement.job) return;
  if (['resume', 'recover', 'keep'].includes(action)) return improvementRun(action);
  if (action === 'choose') return improvementRun('choose', Number(event.target.closest('[data-improvement]').dataset.candidate));
  const r = improvementView.record;
  if (!r || improvementView.key !== improvementKey(wsp.editing)) return;
  if (['previous', 'next'].includes(action)) return improvementRun('history', r.cursor + (action === 'previous' ? -1 : 1));
  if (action === 'export') {
    const url = URL.createObjectURL(new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = 'improvement-history.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), (globalThis.konoTiming?.('timing_improvement_view_1') ?? 1000));
  }
  const key = improvementView.key;
  if (action === 'clear') confirmDialog('Permanently clear local history and recovery snapshots? Current saved files are kept. Export history first.', async () => {
    try { await improvementClear(key, r); improvementRefresh(); } catch (e) { toast(e.message, true); }
  }, 'Clear history');
});
