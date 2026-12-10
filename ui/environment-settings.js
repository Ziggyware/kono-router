// Admin environment editor. Values and credentials are never copied to local storage.
(() => {
  const load = document.querySelector('#environment-load');
  const form = document.querySelector('#environment-form');
  const fields = document.querySelector('#environment-fields');
  const status = document.querySelector('#environment-status');
  const filter = document.createElement('input');
  filter.type = 'search'; filter.placeholder = 'Find a setting by purpose, tool or variable';
  filter.setAttribute('aria-label', 'Filter server settings');
  fields.before(filter); filter.hidden = true;
  filter.addEventListener('input', () => {
    const query = filter.value.trim().toLowerCase();
    for (const section of fields.children) {
      let matches = 0;
      for (const row of section.querySelectorAll('.setrow')) {
        row.hidden = !row.textContent.toLowerCase().includes(query);
        if (!row.hidden) matches++;
      }
      section.hidden = matches === 0;
      if (query && matches) section.open = true;
    }
  });
  let snapshot = null, identity = '', busy = false;
  const controls = new Map();
  // Bind the form to the exact authenticated endpoint/identity. Never fall back
  // to another router for privileged writes.
  const currentIdentity = () => JSON.stringify(creds());
  function render(data) {
    snapshot = data; filter.hidden = false; filter.value = "";
    fields.replaceChildren(); controls.clear();
    for (const group of [...new Set(data.settings.map((rule) => rule.group))]) {
      const section = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = group;
      section.append(heading);
      for (const rule of data.settings.filter((rule) => rule.group === group)) {
        const row = document.createElement('div'); row.className = 'setrow';
        const copy = document.createElement('div');
        const label = document.createElement('label'); label.className = 'lbl';
        label.htmlFor = `env-${rule.name}`; label.textContent = rule.label;
        const hint = document.createElement('small'); hint.id = `${label.htmlFor}-help`;
        hint.textContent = `${rule.description} Integer ${rule.min}–${rule.max} ${rule.unit}. Default: ${rule.default}. Source: ${rule.source}. Variable: ${rule.name}.${rule.dependsOn?.length ? ` Related controls: ${rule.dependsOn.join(", ")}.` : ""}`;
        copy.append(label, hint);
        const input = document.createElement('input');
        input.id = label.htmlFor; input.type = 'number'; input.min = rule.min;
        input.max = rule.max; input.step = '1'; input.required = true;
        input.value = String(rule.value); input.setAttribute('aria-describedby', hint.id);
        const restore = document.createElement('button'); restore.type = 'button';
        restore.className = 'btn q'; restore.textContent = 'Restore';
        restore.setAttribute('aria-label', `Restore ${rule.name} to server startup value`);
        const entry = { input, restore, rule, reset: false };
        restore.addEventListener('click', () => {
          entry.reset = !entry.reset; input.disabled = entry.reset;
          restore.textContent = entry.reset ? 'Undo restore' : 'Restore';
        });
        const control = document.createElement('div'); control.className = 'environment-control';
        control.append(input, restore); row.append(copy, control); section.append(row);
        controls.set(rule.name, entry);
      }
      fields.append(section);
    }
    form.hidden = false;
  }
  function lock(on) {
    busy = on; load.disabled = on;
    form.querySelector('button[type="submit"]').disabled = on;
    for (const entry of controls.values()) {
      entry.input.disabled = on || entry.reset;
      entry.restore.disabled = on;
    }
  }
  load.addEventListener('click', async () => {
    if (busy) return;
    form.hidden = true; filter.hidden = true; fields.replaceChildren(); controls.clear(); snapshot = null;
    if (!creds().admin) { status.textContent = 'Save an admin secret under Connection first.'; return; }
    lock(true); status.textContent = 'Authenticating…';
    const requestedIdentity = currentIdentity();
    try {
      const data = await req('/v1/admin/environment', { admin: true, strict: true });
      if (requestedIdentity !== currentIdentity()) throw new Error('Connection changed; load settings again.');
      identity = requestedIdentity; render(data);
      status.textContent = 'Authenticated. Settings are process-local and not saved to your deployment.';
    } catch (error) { status.textContent = error.message; }
    finally { lock(false); }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !snapshot || !form.reportValidity()) return;
    if (identity !== currentIdentity()) {
      form.hidden = true; snapshot = null;
      status.textContent = 'Connection changed; authenticate and load settings again.'; return;
    }
    const values = {};
    for (const [name, entry] of controls) {
      if (entry.reset) values[name] = null;
      else if (entry.input.valueAsNumber !== entry.rule.value) values[name] = entry.input.valueAsNumber;
    }
    const names = Object.keys(values);
    if (!names.length) { status.textContent = 'No changes to apply.'; return; }
    if (!confirm(`Apply ${names.length} server setting change(s) to ${creds().url}?\n\n${names.join('\n')}\n\nThis affects all users of this process until restart.`)) return;
    lock(true); status.textContent = 'Applying validated changes…';
    try {
      const data = await req('/v1/admin/environment', { method: 'PUT', admin: true, strict: true, body: { revision: snapshot.revision, values } });
      if (identity !== currentIdentity()) throw new Error('Connection changed. Reload to verify the previous server update.');
      render(data); status.textContent = 'Applied to this running process only. Deployment environment was not changed.';
    } catch (error) { status.textContent = `${error.message} Reload settings before retrying if the result is uncertain.`; }
    finally { lock(false); }
  });
})();
