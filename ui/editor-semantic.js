// One worker per open editor. A new edit cancels stale queued/expensive analysis.
let editorDetach = () => {};
function editorAttach(ed, path) {
  const pre = $('#wi-hl'), code = $('code', pre), pane = $('#wsp-ed');
  const bar = document.createElement('div');
  bar.className = 'sem-panel';
  bar.id = 'sem-panel';
  bar.innerHTML = `<div class="sem-legend"><span>Local semantic analysis</span><span>·</span><span>Move the caret onto a token to inspect its type and source value.</span></div><p id="sem-help" class="sr-only">Move the caret onto a token to inspect its type and source value.</p><p class="sem-status"></p><output class="sem-detail" aria-live="polite"></output>`;
  const controls = document.createElement('span');
  controls.className = 'sem-controls';
  controls.innerHTML = `<button type="button" class="sem-toggle" aria-controls="sem-panel">Semantic analysis</button><label>Dock <select class="sem-dock" aria-label="Semantic inspector position"><option value="top">Top</option><option value="bottom">Bottom</option></select></label>`;
  pane.querySelector('.wi-acts').append(controls);
  const toggle = controls.querySelector('.sem-toggle'), dock = controls.querySelector('.sem-dock');
  let enabled = store.get('editor.semantic.enabled', true) !== false;
  dock.value = store.get('editor.semantic.dock', 'top') === 'bottom' ? 'bottom' : 'top';
  const place = () => {
    if (dock.value === 'bottom') ed.parentElement.after(bar);
    else ed.parentElement.before(bar);
  };
  const updateControls = () => {
    bar.hidden = !enabled; dock.disabled = !enabled;
    toggle.setAttribute('aria-pressed', String(enabled));
    toggle.textContent = `Semantic analysis ${enabled ? 'on' : 'off'}`;
  };
  place(); updateControls();
  ed.setAttribute('aria-describedby', 'sem-help');
  const status = $('.sem-status', bar), detail = $('.sem-detail', bar);
  let source = null, tokens = [], worker = null, busy = false, timer, deadline, revision = 0;
  const isHtml = /\.html?$/i.test(path);
  const supported = /\.(?:[cm]?[jt]s|[jt]sx|html?)$/i.test(path);
  const workspaceSources = async (currentPath, currentSource) => {
    if (typeof wsFiles === 'undefined' || typeof wsp === 'undefined' || typeof wspFetch !== 'function') return { files: { [currentPath]: currentSource }, note: 'Workspace snapshot unavailable.' };
    const chosen = editorProjectSelect(wsFiles, currentPath, currentSource);
    const missing = chosen.filter((f) => {
      const cached = wsp.cache.get(f.path);
      return !cached || cached.sig !== wspSig(f);
    });
    let failed = false;
    if (missing.length) try { await wspFetch(missing); } catch { failed = true; }
    const result = Object.create(null);
    for (const f of chosen) {
      const cached = wsp.cache.get(f.path);
      if (cached && cached.sig === wspSig(f) && !cached.binary && typeof cached.content === 'string' && cached.content.length <= 100000) result[f.path] = cached.content;
    }
    result[currentPath] = currentSource;
    const candidates = wsFiles.filter(f => editorProjectFile(f.path));
    const unavailable = chosen.filter(f => f.path !== currentPath && !Object.hasOwn(result, f.path)).length;
    const excluded = candidates.length - chosen.length;
    const note = excluded || unavailable || failed ? `Partial snapshot: ${excluded} file(s) outside limits, ${unavailable} unavailable${failed ? '; workspace read failed' : ''}.` : '';
    return { files: result, note };
  };
  const scroll = () => { pre.scrollTop = ed.scrollTop; pre.scrollLeft = ed.scrollLeft; };
  const inspect = () => {
    const token = tokens.find((t) => t.start <= ed.selectionStart && ed.selectionStart < t.end);
    detail.textContent = token?.detail || 'No token selected. Values requiring execution remain unknown.';
    globalThis.wspSemanticDockUpdate?.({ path, status: status.textContent, detail: detail.textContent });
  };
  const fallback = () => { code.innerHTML = highlightCode(ed.value, langOf(path)) + '\n'; scroll(); };
  const stop = () => { worker?.terminate(); worker = null; busy = false; clearTimeout(deadline); };
  const sync = () => {
    if (source === ed.value) { scroll(); return; }
    source = ed.value; tokens = []; revision++; clearTimeout(timer); if (busy) stop(); fallback();
    detail.textContent = 'Move the caret onto a token to inspect it.';
    globalThis.wspSemanticDockUpdate?.({ path, status: 'Analysis pending or unavailable.', detail: detail.textContent });
    if (!enabled) { status.textContent = 'Semantic analysis is off; syntax highlighting remains enabled.'; globalThis.wspSemanticDockUpdate?.({ path, status: status.textContent, detail: '' }); return; }
    if (!supported || source.length > 100000) {
      status.textContent = !supported ? 'Syntax only: semantic analysis supports JavaScript, TypeScript, and inline HTML scripts.' : 'Syntax only: semantic analysis is limited to 100,000 characters.';
      globalThis.wspSemanticDockUpdate?.({ path, status: status.textContent, detail: '' });
      return;
    }
    status.textContent = 'Analyzing locally…';
    const id = revision;
    timer = setTimeout(async () => {
      let timedOut = false;
      const fail = () => {
        if (id !== revision) return;
        timedOut = true; stop();
        status.textContent = 'Local analysis unavailable or timed out. Edit to retry.';
        globalThis.wspSemanticDockUpdate?.({ path, status: status.textContent, detail: '' });
      };
      deadline = setTimeout(fail, (globalThis.konoTiming?.('timing_editor_semantic_2') ?? 30000));
      try {
        status.textContent = 'Loading local imports…';
        let project;
        try { project = await workspaceSources(path, source); }
        catch { project = { files: { [path]: source }, note: 'Workspace snapshot unavailable.' }; }
        if (id !== revision || !ed.isConnected || timedOut) return;
        worker ??= new Worker('/ui/editor-worker.js');
        worker.onerror = (event) => { event.preventDefault(); fail(); };
        worker.onmessage = ({ data }) => {
          if (data.id !== revision || !ed.isConnected) return;
          clearTimeout(deadline); busy = false;
          tokens = data.tokens;
          status.textContent = data.status + (project.note ? ' ' + project.note : '');
          if (tokens.length) code.innerHTML = editorMarkup(source, tokens, isHtml) + '\n';
          scroll(); inspect();
        };
        busy = true; worker.postMessage({ id, path, source, files: project.files });
      } catch { clearTimeout(deadline); status.textContent = 'Syntax only: workers unavailable. Edit to retry.'; globalThis.wspSemanticDockUpdate?.({ path, status: status.textContent, detail: '' }); stop(); }
    }, (globalThis.konoTiming?.('timing_editor_semantic_1') ?? 180));
  };
  toggle.addEventListener('click', () => {
    enabled = !enabled; store.set('editor.semantic.enabled', enabled); updateControls();
    revision++; clearTimeout(timer); stop(); source = null; sync();
  });
  dock.addEventListener('change', () => { store.set('editor.semantic.dock', dock.value); place(); });
  globalThis.wspSemanticAtCaret = () => {
    if (!enabled || source !== ed.value || !ed.isConnected) return null;
    const token = tokens.find((t) => t.start <= ed.selectionStart && ed.selectionStart < t.end);
    if (!token?.symbol) return null;
    return { token, references: tokens.filter((t) => t.symbol === token.symbol), status: status.textContent };
  };
  for (const event of ['click', 'keyup', 'select']) ed.addEventListener(event, inspect);
  editorDetach = () => { revision++; clearTimeout(timer); stop(); globalThis.wspSemanticAtCaret = null; globalThis.wspSemanticDockUpdate?.(null); };
  return sync;
}
function editorGapMarkup(text) {
  let at = 0, result = '';
  const comments = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g;
  for (const match of text.matchAll(comments)) {
    result += esc(text.slice(at, match.index)) + `<span class="sem-comment">${esc(match[0])}</span>`;
    at = match.index + match[0].length;
  }
  return result + esc(text.slice(at));
}
function editorMarkup(source, tokens, htmlSource = false) {
  const gap = htmlSource ? esc : editorGapMarkup;
  let at = 0, html = '';
  for (const t of tokens) {
    html += `<span class="sem-gap">${gap(source.slice(at, t.start))}</span>`;
    html += `<span class="sem-token sem-${t.kind} sem-${t.role}"${t.symbol ? ` data-symbol="${esc(t.symbol)}"` : ''}>${esc(source.slice(t.start, t.end))}</span>`;
    at = t.end;
  }
  return html + `<span class="sem-gap">${gap(source.slice(at))}</span>`;
}
