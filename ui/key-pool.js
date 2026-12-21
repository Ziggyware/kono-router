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

// Google account card: sign in with Google, then provision provider keys
// from the user's own "API keys" sheet. Counts only — key values never
// touch this browser.
(() => {
  const $ = id => document.getElementById(id);
  const status = $('googleauth-status'), summary = $('googleauth-summary');
  if (!status || !summary) return;
  const signin = $('googleauth-signin'), sync = $('googleauth-sync'), signout = $('googleauth-signout');
  let busy = false;

  const renderSummary = (data) => {
    if (!data) { summary.replaceChildren(); return; }
    const parts = [];
    for (const p of data.providers || []) {
      parts.push(`${p.name}: +${p.added} new, ${p.total} pooled${p.usable ? ' · in dispatch' : ' · needs a model/base URL'}${p.base_url ? ` · ${p.base_url}` : ''}${p.model ? ` · ${p.model}` : ''}`);
    }
    for (const n of data.non_llm || []) {
      parts.push(`${n.label}: ${n.count} token(s) recognised — ${n.note}`);
    }
    for (const s of data.skipped || []) {
      parts.push(`${s.label}: not provisioned — ${s.reason}`);
    }
    const box = document.createElement('div');
    const head = document.createElement('p');
    head.className = 'dim';
    head.textContent = `Last sync from sheet ${data.sheet_id}: ${parts.length ? '' : 'no keys found.'}`;
    box.append(head);
    for (const line of parts) {
      const row = document.createElement('div');
      row.className = 'setrow';
      const span = document.createElement('span');
      span.textContent = line;
      row.append(span);
      box.append(row);
    }
    summary.replaceChildren(box);
  };

  const render = (data) => {
    if (!data.configured) {
      status.textContent = typeof data.setup === 'object' && data.setup?.error
        ? data.setup.error
        : 'Google sign-in is not configured on this server.';
      signin.hidden = true; sync.hidden = true; signout.hidden = true;
      return;
    }
    if (data.signed_in) {
      status.textContent = `Signed in with Google as ${data.email}${data.last_sync_at ? ` · keys last synced ${new Date(data.last_sync_at).toLocaleString()}` : ' · keys not synced yet'}.`;
      signin.hidden = true; sync.hidden = false; signout.hidden = false;
      renderSummary(data.last_sync);
    } else {
      status.textContent = 'Not signed in. Sign in with Google to use the keys from your key sheet.';
      signin.hidden = false; sync.hidden = true; signout.hidden = true;
      renderSummary(null);
    }
  };

  async function load() {
    try {
      const res = await fetch('/v1/auth/google/status', { credentials: 'same-origin' });
      render(await res.json());
    } catch (err) {
      status.textContent = `Could not read Google sign-in status: ${err?.message || 'request failed'}.`;
    }
  }

  async function act(path, body) {
    if (busy) return;
    busy = true;
    status.textContent = path.includes('sync') ? 'Syncing keys from your sheet…' : 'Working…';
    try {
      const res = await fetch(path, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : '{}',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      if (path.includes('logout')) { await load(); return; }
      status.textContent = 'Keys provisioned from your sheet (counts below). They are stored on the server and join dispatch immediately.';
      const fresh = await fetch('/v1/auth/google/status', { credentials: 'same-origin' }).then(r => r.json()).catch(() => null);
      if (fresh) render(fresh);
      renderSummary(data);
    } catch (err) {
      status.textContent = `Failed: ${err?.message || 'request failed'}. Nothing was changed on the server.`;
    } finally {
      busy = false;
    }
  }

  if (signin) signin.href = '/v1/auth/google/start?return=' + encodeURIComponent(location.pathname + location.search);
  if (sync) sync.onclick = () => void act('/v1/auth/google/sync-keys');
  if (signout) signout.onclick = () => void act('/v1/auth/google/logout');
  void load();
})();
