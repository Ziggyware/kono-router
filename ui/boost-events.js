function boostReadForm() {
  const next = { ...boostConfig, weights: { ...boostConfig.weights } };
  for (const input of $$('#boost-config [data-boost]')) {
    if (!input.reportValidity()) throw new Error('Correct the invalid boost configuration');
    next[input.dataset.boost] = input.type === 'number' ? input.valueAsNumber : input.value;
  }
  for (const input of $$('#boost-config [data-weight]')) {
    if (!input.reportValidity()) throw new Error('Priority must be an integer from 0 to 5');
    next.weights[input.dataset.weight] = input.valueAsNumber;
  }
  return boostParse(next);
}
const boostNotice = (message) => { const el = $('#boost-config-status'); if (el) el.textContent = message; };
document.addEventListener('change', async (event) => {
  if (!event.target.closest('#boost-config')) return;
  try {
    if (event.target.id === 'boost-import') {
      const file = event.target.files[0]; if (!file) return;
      if (file.size > 50000) throw new Error('Profile bundle exceeds 50 KB');
      boostImport(await file.text()); boostRenderProfiles(); boostNotice('Profiles imported without overwriting existing names.');
    } else if (event.target.matches('[data-boost], [data-weight]')) {
      boostSaveConfig(boostReadForm()); boostNotice('Saved. Active runs keep their frozen configuration; changes apply to the next run.');
    }
  } catch (e) { boostNotice(e.message); }
});
document.addEventListener('click', async (event) => {
  if (event.target.closest('[data-boost-open]')) { globalThis.boostOneShot(); return; }
  const action = event.target.closest('[data-boost-action]')?.dataset.boostAction;
  if (!action) return;
  try {
    if (action === 'runs') { boostDownload('boost-runs.json', { version: 1, runs: boostRuns() }); return; }
    if (action === 'clear-runs') {
      if (boostSession?.active) throw new Error('Wait for the current run');
      if (!store.set(boostRunKey(), [])) throw new Error('Storage unavailable');
      boostSession = null; boostRenderRun(); boostNotice('Run summaries cleared; file history is unchanged.'); return;
    }
    if (action === 'stop') { boostStop(); return; }
    if (action === 'load') {
      const name = $('#boost-profile').value;
      const c = Object.hasOwn(BOOST_PRESETS, name) ? { ...boostConfig, ...BOOST_PRESETS[name] } : boostProfiles()[name];
      if (!c) throw new Error('Profile unavailable');
      boostSaveConfig(c); boostRenderConfig(); boostNotice('Loaded ' + name); return;
    }
    if (action === 'selection') {
      const path = wsp.sel || wsp.editing;
      if (!path) throw new Error('Select a file or folder in the workspace tree');
      boostSaveConfig({ ...boostReadForm(), scope: path.endsWith('/') ? 'folder' : 'file', path: path.replace(/\/+$/, '') });
      boostRenderConfig(); return;
    }
    boostSaveConfig(boostReadForm());
    if (action === 'save') { boostSaveProfile($('#boost-profile-name').value.trim(), boostConfig); boostRenderProfiles(); boostNotice('Custom profile saved.'); }
    if (action === 'export') { const profiles = boostProfiles(); boostDownload('boost-profiles.json', { version: 1, profiles: Object.keys(profiles).length ? profiles : { 'Current configuration': boostConfig } }); }
    if (action === 'delete') {
      const name = $('#boost-profile').value, profiles = boostProfiles();
      if (!Object.hasOwn(profiles, name)) throw new Error('Built-in profiles cannot be deleted');
      delete profiles[name]; if (!store.set('boost.profiles', profiles)) throw new Error('Profile storage unavailable');
      boostRenderProfiles(); boostNotice('Custom profile deleted.');
    }
    if (action === 'plan') {
      const plan = await boostPlan(boostConfig);
      $('#boost-plan').textContent = JSON.stringify({ eligible: plan.paths, skipped: plan.skipped.slice(0, 50), skipped_count: plan.skipped.length }, null, 2);
    }
    if (action === 'run') await boostStart();
    if (action === 'budget') confirmDialog('Resume model budgets for up to the configured file limit in this scope? Pending changes still require recovery.', async () => {
      try { boostNotice(`Resumed ${await boostResetBudgets()} file budgets.`); } catch (e) { boostNotice(e.message); }
    }, 'Resume budgets');
  } catch (e) { boostNotice(e.message); }
});
boostRenderConfig();

globalThis.boostConfigureScope = (path = '') => {
  try {
    boostSaveConfig({ ...boostConfig, scope: path ? path.endsWith('/') ? 'folder' : 'file' : 'workspace', path: path.replace(/\/+$/, '') });
    boostRenderConfig(); openSettings();
    requestAnimationFrame(() => $('[data-settings-target="settings-source"]')?.click());
  } catch (e) { toast(e.message, true); }
};

// Direct button acts on the current selection, falling back to the open file.
globalThis.boostOneShot = async (path = '') => {
  if (boostSession?.active || improvement.job) { toast('A boost is already running.', true); return; }
  path = path || wsp.sel || wsp.editing || '';
  if (!path) { toast('Select or open a file to boost.', true); return; }
  const config = { ...boostConfig, scope: path.endsWith('/') ? 'folder' : 'file', path: path.replace(/\/+$/, '') };
  try { await boostStart({ config }); } catch (e) { toast(e.message, true); }
};
