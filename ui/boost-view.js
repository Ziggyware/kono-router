function boostRenderConfig() {
  const box = $('#boost-config'); if (!box) return;
  const c = boostConfig;
  const options = (list, selected) => Object.entries(list).map(([v, label]) => `<option value="${v}"${selected === v ? ' selected' : ''}>${label}</option>`).join('');
  box.innerHTML = `<h4>Boost scope &amp; objectives</h4><p>Modern standardized implementations are preferred within your target. Correctness, security and preserved behavior remain mandatory. Manual runs generate up to three candidates per file for comparison; no candidate is applied until chosen. Runs are serial, bounded, and may partially complete.</p><div class="boost-grid">
<label>Scope<select data-boost="scope">${options({ file: 'Single file', folder: 'Folder (recursive)', workspace: 'Entire workspace' }, c.scope)}</select></label>
<label>Path (blank = selection/open file)<input data-boost="path" maxlength="300" value="${esc(c.path)}" placeholder="src/components"></label>
<label>Runtime target<select data-boost="target">${options({ existing: 'Existing runtime, modern stable APIs', web2024: 'Web: ES2024 / stable modern browsers', node22: 'Node 22', deno2: 'Deno 2' }, c.target)}</select></label>
<label>Change depth<select data-boost="intensity">${options({ focused: 'Focused: 1 edit / 1,000 characters', balanced: 'Balanced: 3 edits / 2,500 characters', deep: 'Deep: 3 edits / 4,000 characters' }, c.intensity)}</select></label>
<label>Files per run (1–25)<input data-boost="maxFiles" type="number" min="1" max="25" value="${c.maxFiles}"></label>
<label>Model override (blank = chat model)<input data-boost="model" maxlength="120" value="${esc(c.model)}"></label>
<label>Include globs (comma-separated)<input data-boost="include" maxlength="600" value="${esc(c.include)}"></label>
<label>Exclude globs (comma-separated)<input data-boost="exclude" maxlength="600" value="${esc(c.exclude)}"></label></div>
<p>Priority weights: 0 = not targeted, 5 = highest. Zero never disables safety requirements.</p><div class="boost-weights">${Object.entries(c.weights).map(([name, value]) => `<label>${name}<input data-weight="${name}" type="number" min="0" max="5" value="${value}"></label>`).join('')}</div>
<label class="boost-objectives">Additional objectives<textarea data-boost="objectives" rows="3" maxlength="1200">${esc(c.objectives)}</textarea></label>
<div class="boost-actions">${[['selection', 'Use selected file/folder'], ['plan', 'Preview plan'], ['run', 'Boost selected scope now'], ['stop', 'Stop'], ['budget', 'Resume scope budgets'], ['runs', 'Export run summaries'], ['clear-runs', 'Clear run summaries']].map(([a, title]) => `<button type="button" data-boost-action="${a}">${title}</button>`).join('')}</div>
<h4>Configuration profiles</h4><div class="boost-actions"><select id="boost-profile" aria-label="Boost profile"></select><button type="button" data-boost-action="load">Load</button><input id="boost-profile-name" maxlength="40" aria-label="New custom profile name" placeholder="Profile name"><button type="button" data-boost-action="save">Save current profile</button><button type="button" data-boost-action="delete">Delete custom profile</button><button type="button" data-boost-action="export">Export profiles</button><label>Import profiles<input id="boost-import" type="file" accept="application/json,.json"></label></div>
<p id="boost-config-status" role="status"></p><pre id="boost-plan"></pre><div id="boost-run-output" role="status"></div>`;
  boostRenderProfiles(); boostRenderRun();
}
function boostRenderProfiles() {
  const select = $('#boost-profile'); if (!select) return;
  try { select.replaceChildren(...[...Object.keys(BOOST_PRESETS), ...Object.keys(boostProfiles())].map((name) => new Option(name, name))); }
  catch (e) { $('#boost-config-status').textContent = e.message; }
}
function boostRenderRun() {
  const out = $('#boost-run-output'); if (!out) return;
  const b = boostSession?.base === apiBase() && boostSession.session === sessionId() ? boostSession : null;
  try {
    const r = b || boostRuns()[0];
    if (!r) { out.textContent = 'No source boost run in this session.'; return; }
    out.replaceChildren();
    const title = document.createElement('p'); title.textContent = `${r.active && b ? 'Running' : r.active ? 'Interrupted run; inspect per-file recovery' : 'Last run'}: ${r.note || ''}`; out.append(title);
    for (const row of r.results || []) {
      const button = document.createElement('button'); button.type = 'button'; button.disabled = Boolean(b?.active);
      button.textContent = `${row.path}: ${row.status} — ${row.reason}`;
      button.onclick = () => { wspEdit(row.path); if (row.status === 'review') toast('Open Source improvement history in the editor to compare candidates.'); }; out.append(button);
    }
  } catch (e) { out.textContent = e.message; }
}

// Compact, always-visible explanation in the workspace; no source content is
// inserted as HTML. Detailed per-file results stay in Source boosting settings.
function boostActivityRender(wait) {
  const box = $('#boost-activity'), title = $('#boost-activity-title'), detail = $('#boost-activity-detail');
  if (!box || !title || !detail) return;
  const b = boostSession?.base === apiBase() && boostSession.session === sessionId() ? boostSession : null;
  const job = improvement.job, active = Boolean(b?.active);
  const label = active ? 'Source boost running' : improvement.blocked ? 'Source boost paused' : preferences.improve ? 'Automatic source boost' : 'Source boosting off';
  const text = active ? (job ? `${job.stage || 'Reviewing source'} · ${job.path}` : b.note)
    : improvement.blocked ? improvement.note
    : preferences.improve ? (b?.note && b.results.length ? `Last run: ${b.note} ${wait || ''}` : wait || b?.note || 'Ready to inspect the configured scope.')
    : b?.note ? `Automatic boosting is off. Last run: ${b.note}` : 'Enable in settings to run automatically when the workspace is idle.';
  if (title.textContent !== label) title.textContent = label;
  if (detail.textContent !== text) detail.textContent = text;
  box.dataset.state = active ? 'running' : improvement.blocked ? 'paused' : preferences.improve ? 'enabled' : 'off';
  const progress = $('#boost-activity-progress');
  if (progress) { progress.hidden = !active || !b.paths.length; if (active && b.paths.length) { progress.max = b.paths.length; progress.value = b.results.length; } }
  const stop = $('#boost-activity-stop'); if (stop) stop.hidden = !active;
}
$('#boost-activity-stop')?.addEventListener('click', boostStop);
$('#boost-activity-settings')?.addEventListener('click', () => {
  // Opening settings must not silently change the chosen boost scope.
  openSettings(); requestAnimationFrame(() => $('[data-settings-target="settings-source"]')?.click());
});
