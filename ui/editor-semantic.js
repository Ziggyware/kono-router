// One worker per open editor. A new edit cancels stale queued/expensive analysis.
let editorDetach = () => {};
function editorAttach(ed, path) {
  const pre = $('#wi-hl'), code = $('code', pre), pane = $('#wsp-ed');
  const bar = document.createElement('div');
  bar.className = 'sem-panel';
  bar.innerHTML = `<div class="sem-legend"><button type="button" aria-pressed="${store.get('wsp.bands') !== 'off'}">Token bands</button><span>tint = binding identity · solid = declaration · dotted = read · double = write · wavy = read/write · dashed = property</span></div><p id="sem-help">Move the caret onto a token to inspect its type and source value.</p><p class="sem-status"></p><output class="sem-detail" aria-live="polite"></output>`;
  pane.insertBefore(bar, ed.parentElement);
  ed.setAttribute('aria-describedby', 'sem-help');
  const button = $('button', bar), status = $('.sem-status', bar), detail = $('.sem-detail', bar);
  const toggle = () => pre.classList.toggle('sem-off', button.getAttribute('aria-pressed') !== 'true');
  button.onclick = () => { button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true')); store.set('wsp.bands', button.getAttribute('aria-pressed') === 'true' ? 'on' : 'off'); toggle(); };
  toggle();
  let source = null, tokens = [], worker = null, busy = false, timer, deadline, revision = 0;
  const supported = /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path);
  const scroll = () => { pre.scrollTop = ed.scrollTop; pre.scrollLeft = ed.scrollLeft; };
  const inspect = () => {
    const token = tokens.find((t) => t.start <= ed.selectionStart && ed.selectionStart < t.end);
    detail.textContent = token?.detail || 'No token selected. Values requiring execution remain unknown.';
    for (const span of code.querySelectorAll('[data-symbol]')) span.classList.toggle('sem-active', Boolean(token?.symbol && span.dataset.symbol === token.symbol));
  };
  const fallback = () => { code.innerHTML = highlightCode(ed.value, langOf(path)) + '\n'; scroll(); };
  const stop = () => { worker?.terminate(); worker = null; busy = false; clearTimeout(deadline); };
  const sync = () => {
    if (source === ed.value) { scroll(); return; }
    source = ed.value; tokens = []; revision++; clearTimeout(timer); if (busy) stop(); fallback();
    detail.textContent = 'Move the caret onto a token to inspect it.';
    if (!supported || source.length > 100000) {
      status.textContent = !supported ? 'Syntax only: semantic bands support JavaScript and TypeScript files.' : 'Syntax only: semantic analysis is limited to 100,000 characters.';
      return;
    }
    status.textContent = 'Analyzing locally…';
    const id = revision;
    timer = setTimeout(() => {
      try {
        worker ??= new Worker('/ui/editor-worker.js');
        const fail = () => { stop(); status.textContent = 'Syntax only: analysis unavailable or timed out. Edit to retry.'; };
        worker.onerror = (event) => { event.preventDefault(); fail(); };
        deadline = setTimeout(fail, 10000);
        worker.onmessage = ({ data }) => {
          if (data.id !== revision || !ed.isConnected) return;
          clearTimeout(deadline); busy = false;
          tokens = data.tokens;
          status.textContent = data.status;
          if (tokens.length) code.innerHTML = editorMarkup(source, tokens) + '\n';
          scroll(); inspect();
        };
        busy = true; worker.postMessage({ id, path, source });
      } catch { status.textContent = 'Syntax only: workers unavailable. Edit to retry.'; stop(); }
    }, 180);
  };
  for (const event of ['click', 'keyup', 'select']) ed.addEventListener(event, inspect);
  editorDetach = () => { clearTimeout(timer); stop(); };
  return sync;
}
function editorMarkup(source, tokens) {
  let at = 0, html = '';
  for (const t of tokens) {
    html += `<span class="sem-gap">${esc(source.slice(at, t.start))}</span>`;
    html += `<span class="sem-token sem-${t.kind} sem-${t.role} sem-band-${t.band}"${t.symbol ? ` data-symbol="${esc(t.symbol)}"` : ''}>${esc(source.slice(t.start, t.end))}</span>`;
    at = t.end;
  }
  return html + `<span class="sem-gap">${esc(source.slice(at))}</span>`;
}
