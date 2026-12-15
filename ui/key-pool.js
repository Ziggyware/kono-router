// Provider key pool admin panel. Keys are sent once to the server and
// cleared from the form; stored on the server, never in this browser.
(() => {
  const $ = id => document.getElementById(id);
  const status = $('keypool-status'), controls = $('keypool-controls');
  if (!status || !controls) return;
  let busy = false;
  const render = data => {
    controls.hidden = false;
    const sel = $('keypool-provider'), keep = sel.value;
    sel.replaceChildren();
    for (const p of data.providers.filter(p => p.kind === 'llm')) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = `${p.name} — ${p.total_keys} key${p.total_keys === 1 ? '' : 's'}${p.usable ? ' · usable' : ''}`;
      sel.append(o);
    }
    if (keep) sel.value = keep;
    const list = $('keypool-list');
    list.replaceChildren();
    for (const p of data.providers) {
      const row = document.createElement('div');
      row.className = 'setrow';
      const label = document.createElement('span');
      label.textContent = p.kind === 'llm'
        ? `${p.name}: ${p.total_keys} pooled (${p.env_keys} env + ${p.added_keys} added)${p.usable ? ' · in dispatch' : p.total_keys ? ' · needs base URL/model' : ''} · ${p.env_names[0]}`
        : `${p.name}: not an LLM key — never pooled`;
      row.append(label);
      list.append(row);
    }
  };
  async function run(method, body) {
    if (busy) return;
    busy = true;
    try {
      const data = await req('/v1/admin/key-pool' + (method === 'GET' ? '' : '/keys'),
        { method, admin: true, strict: true, ...(body ? { body } : {}) });
      render(data);
      if (method === 'POST') {
        // Only a confirmed store clears the form. Clearing on failure
        // made rejected keys look saved.
        $('keypool-keys').value = '';
        const prov = data.providers?.find(p => p.id === $('keypool-provider').value);
        status.textContent = (data.added === 0
          ? `No new keys — everything pasted was already pooled; pool holds ${data.total} for this provider`
          : `Added ${data.added} new key${data.added === 1 ? '' : 's'}; pool now holds ${data.total} for this provider`)
          + `${data.stored ? ' — stored on the server, survives restarts' : ' — WARNING: server storage is volatile, keys will not survive a restart'}`
          + `${prov?.usable ? ' · in dispatch now' : ' · not dispatchable yet: needs a base URL/model (see list below)'}.`;
      } else {
        status.textContent = `Pool loaded${data.storage?.persistent ? ' (added keys stored on the server)' : ' (WARNING: server storage is volatile)'}. Counts only — key values are never shown.`;
      }
    } catch (err) {
      // Keep the pasted keys in the form and say why: nothing was stored.
      status.textContent = `NOT stored — ${err?.message || 'operation failed'}. Keys are still in the form above; fix the cause and retry.`;
    } finally {
      busy = false;
    }
  }
  $('keypool-load').onclick = () => void run('GET');
  $('keypool-add').onclick = () => void run('POST',
    { provider: $('keypool-provider').value, keys: $('keypool-keys').value });
  $('keypool-clear').onclick = () => void run('DELETE',
    { provider: $('keypool-provider').value });
})();
