// One worker per open editor. A new edit cancels stale queued/expensive analysis.
let editorDetach = () => {};
function editorAttach(ed, path) {
  const pre = $('#wi-hl'), code = $('code', pre), pane = $('#wsp-ed');
  const bar = document.createElement('div');
  bar.className = 'sem-panel';
  bar.innerHTML = `<div class="sem-legend"><span>Local semantic analysis</span><span>·</span><span>Move the caret onto a token to inspect its type and source value.</span></div><p id="sem-help" class="sr-only">Move the caret onto a token to inspect its type and source value.</p><p class="sem-status"></p><output class="sem-detail" aria-live="polite"></output>`;
  pane.insertBefore(bar, ed.parentElement);
  ed.setAttribute('aria-describedby', 'sem-help');
  const status = $('.sem-status', bar), detail = $('.sem-detail', bar);
  let source = null, tokens = [], worker = null, busy = false, timer, deadline, revision = 0;
  const supported = /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path);
  const workspaceSources = async (currentPath, currentSource) => {
    if (typeof wsFiles === 'undefined' || typeof wsp === 'undefined' || typeof wspFetch !== 'function') return { [currentPath]: currentSource };
    const candidates = wsFiles.filter((f) => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(f.path)).slice(0, 120);
    const chosen = [];
    let bytes = 0;
    for (const f of candidates) {
      const size = f.bytes || 0;
      if (chosen.length >= 120 || bytes + size > 2000000) continue;
      chosen.push(f); bytes += size;
    }
    const missing = chosen.filter((f) => {
      const cached = wsp.cache.get(f.path);
      return !cached || cached.sig !== wspSig(f);
    });
    if (missing.length) await wspFetch(missing);
    const result = Object.create(null);
    for (const f of chosen) {
      const cached = wsp.cache.get(f.path);
      if (cached && !cached.binary && typeof cached.content === 'string' && cached.content.length <= 100000) result[f.path] = cached.content;
    }
    result[currentPath] = currentSource;
    return result;
  };
  const scroll = () => { pre.scrollTop = ed.scrollTop; pre.scrollLeft = ed.scrollLeft; };
  const inspect = () => {
    const token = tokens.find((t) => t.start <= ed.selectionStart && ed.selectionStart < t.end);
    detail.textContent = token?.detail || 'No token selected. Values requiring execution remain unknown.';
  };
  const fallback = () => { code.innerHTML = highlightCode(ed.value, langOf(path)) + '\n'; scroll(); };
  const stop = () => { worker?.terminate(); worker = null; busy = false; clearTimeout(deadline); };
  const sync = () => {
    if (source === ed.value) { scroll(); return; }
    source = ed.value; tokens = []; revision++; clearTimeout(timer); if (busy) stop(); fallback();
    detail.textContent = 'Move the caret onto a token to inspect it.';
    if (!supported || source.length > 100000) {
      status.textContent = !supported ? 'Syntax only: semantic analysis supports JavaScript and TypeScript files.' : 'Syntax only: semantic analysis is limited to 100,000 characters.';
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
      };
      deadline = setTimeout(fail, 15000);
      try {
        status.textContent = 'Loading local imports…';
        let files;
        try { files = await workspaceSources(path, source); }
        catch { files = { [path]: source }; }
        if (id !== revision || !ed.isConnected || timedOut) return;
        worker ??= new Worker('/ui/editor-worker.js');
        worker.onerror = (event) => { event.preventDefault(); fail(); };
        worker.onmessage = ({ data }) => {
          if (data.id !== revision || !ed.isConnected) return;
          clearTimeout(deadline); busy = false;
          tokens = data.tokens;
          status.textContent = data.status;
          if (tokens.length) code.innerHTML = editorMarkup(source, tokens) + '\n';
          scroll(); inspect();
        };
        busy = true; worker.postMessage({ id, path, source, files });
      } catch { clearTimeout(deadline); status.textContent = 'Syntax only: workers unavailable. Edit to retry.'; stop(); }
    }, 180);
  };
  for (const event of ['click', 'keyup', 'select']) ed.addEventListener(event, inspect);
  editorDetach = () => { clearTimeout(timer); stop(); };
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
function editorMarkup(source, tokens) {
  let at = 0, html = '';
  for (const t of tokens) {
    html += `<span class="sem-gap">${editorGapMarkup(source.slice(at, t.start))}</span>`;
    html += `<span class="sem-token sem-${t.kind} sem-${t.role}"${t.symbol ? ` data-symbol="${esc(t.symbol)}"` : ''}>${esc(source.slice(t.start, t.end))}</span>`;
    at = t.end;
  }
  return html + `<span class="sem-gap">${editorGapMarkup(source.slice(at))}</span>`;
}
