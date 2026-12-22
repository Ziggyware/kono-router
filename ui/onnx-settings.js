// Admin editor for the local ONNX fallback model (used when every provider
// fails, or exclusively). Values and credentials are never copied to local
// storage; deployment KONO_ONNX_* variables are the persistent configuration.
(() => {
  const $ = (id) => document.getElementById(id);
  const load = $('onnx-load'), form = $('onnx-form'), status = $('onnx-status');
  if (!load || !form || !status) return;
  let snapshot = null, busy = false;
  const target = () => creds().url;
  let loadedTarget = '';
  const num = (id) => { const el = $(id); const v = el.value.trim(); return v === '' ? NaN : Number(v); };
  const int = (id) => Math.round(num(id));

  function render(data) {
    snapshot = data; loadedTarget = target();
    const s = data.settings;
    $('onnx-enabled').checked = Boolean(s.only || s.enabled);
    $('onnx-enabled').disabled = Boolean(s.only); // only implies enabled
    $('onnx-only').checked = Boolean(s.only);
    const select = $('onnx-model');
    select.replaceChildren();
    for (const entry of data.catalog) {
      const option = document.createElement('option');
      option.value = entry.id;
      option.textContent = `${entry.label} · ${entry.params} · ${entry.download}`;
      option.title = entry.note;
      select.append(option);
    }
    const known = data.catalog.some((entry) => entry.id === s.model);
    if (!known) {
      const option = document.createElement('option');
      option.value = s.model;
      option.textContent = `Custom: ${s.model}`;
      select.append(option);
    }
    select.value = s.model;
    $('onnx-custom').value = '';
    $('onnx-dtype').value = s.dtype;
    $('onnx-max-tokens').value = String(s.maxNewTokens);
    $('onnx-temperature').value = String(s.temperature);
    $('onnx-top-p').value = String(s.topP);
    $('onnx-top-k').value = String(s.topK);
    $('onnx-repetition-penalty').value = String(s.repetitionPenalty);
    $('onnx-input-chars').value = String(s.maxInputChars);
    $('onnx-load-seconds').value = String(Math.round(s.loadTimeoutMs / 1000));
    $('onnx-infer-seconds').value = String(Math.round(s.inferTimeoutMs / 1000));
    $('onnx-idle-seconds').value = String(Math.round(s.idleUnloadMs / 1000));
    $('onnx-seed').value = s.seed === null ? '' : String(s.seed);
    const overridden = Object.entries(data.sources || {}).filter(([, v]) => v === 'runtime').map(([k]) => k);
    const runtime = data.runtime || {};
    form.hidden = false;
    status.textContent = `Loaded. ${overridden.length ? `Overriding deployment values for: ${overridden.join(', ')}. ` : 'Showing deployment values. '}` +
      `The local model is ${runtime.model_loaded ? 'currently loaded in memory' : 'not loaded (loads on first fallback)'}. ` +
      'Process-local: a restart returns to deployment values.';
  }

  function lock(on) {
    busy = on; load.disabled = on;
    form.querySelector('button[type="submit"]').disabled = on;
    $('onnx-restore').disabled = on;
  }

  function values() {
    const custom = $('onnx-custom').value.trim();
    const seedRaw = $('onnx-seed').value.trim();
    const only = $('onnx-only').checked;
    return {
      enabled: only ? true : $('onnx-enabled').checked,
      only,
      model: custom || $('onnx-model').value,
      dtype: $('onnx-dtype').value,
      maxNewTokens: int('onnx-max-tokens'),
      temperature: num('onnx-temperature'),
      topP: num('onnx-top-p'),
      topK: int('onnx-top-k'),
      repetitionPenalty: num('onnx-repetition-penalty'),
      maxInputChars: int('onnx-input-chars'),
      loadTimeoutMs: int('onnx-load-seconds') * 1000,
      inferTimeoutMs: int('onnx-infer-seconds') * 1000,
      idleUnloadMs: int('onnx-idle-seconds') * 1000,
      ...(seedRaw === '' ? { seed: null } : { seed: int('onnx-seed') }),
    };
  }

  async function run(method, body) {
    if (busy) return;
    if (method !== 'GET' && (!snapshot || loadedTarget !== target())) { status.textContent = 'Connection changed; load configuration again.'; return; }
    busy = true; load.disabled = true;
    const origin = target();
    try {
      const data = method === 'GET'
        ? await req('/v1/admin/onnx', { method: 'GET', admin: true, strict: true })
        : method === 'DELETE'
          ? await req('/v1/admin/onnx', { method: 'DELETE', admin: true, strict: true })
          : await req('/v1/admin/onnx', { method: 'PUT', admin: true, strict: true, body: { revision: snapshot.revision, values: body } });
      if (origin !== target()) { snapshot = null; form.hidden = true; status.textContent = 'Connection changed during request. Reload configuration.'; return; }
      render(data);
      if (method !== 'GET') status.textContent = method === 'DELETE'
        ? 'Restored deployment values.'
        : 'Applied in this running process only — restart returns to deployment values. KONO_ONNX_* variables are the persistent configuration.';
    } catch (error) {
      status.textContent = `Operation failed. ${error && error.message ? error.message : 'Check admin authentication and try again.'}`;
    } finally {
      busy = false; load.disabled = false;
    }
  }

  $('onnx-only').addEventListener('change', () => {
    const only = $('onnx-only').checked;
    $('onnx-enabled').disabled = only;
    if (only) $('onnx-enabled').checked = true;
  });
  load.addEventListener('click', () => void run('GET'));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    void run('PUT', values());
  });
  $('onnx-restore').addEventListener('click', () => void run('DELETE'));
})();
