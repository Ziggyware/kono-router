// Local, bounded IntelliSense-style suggestions; no source leaves the browser.
function editorCompletionAttach(ed, path) {
  const pane = $('#wsp-ed'), wrap = ed.parentElement, acts = $('.wi-acts', pane);
  const supported = /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path);
  const toggle = document.createElement('button'); toggle.type = 'button'; toggle.textContent = 'suggestions';
  toggle.title = 'Toggle local JS/TS suggestions (Ctrl/⌘+Space)';
  let enabled = store.get('editor.completion.enabled', true) !== false;
  toggle.setAttribute('aria-pressed', String(enabled)); acts.append(toggle);
  const box = document.createElement('div'); box.className = 'editor-completion'; box.hidden = true;
  box.innerHTML = '<div class="editor-completion-head" role="status"></div><div class="editor-completion-list" role="listbox" aria-label="Code suggestions"></div>';
  wrap.append(box);
  const head = $('.editor-completion-head', box), list = $('.editor-completion-list', box);
  let worker = null, timer = null, deadline = null, revision = 0, chosen = 0, snapshot = null, items = [], applying = false, fetching = false, pendingContext = null;
  const stop = () => { clearTimeout(timer); clearTimeout(deadline); };
  const terminate = () => { stop(); worker?.terminate(); worker = null; };
  // Start loading the compiler while the user starts editing, not on the first request.
  if (enabled && supported) {
    try { worker = new Worker('/ui/editor-completion-worker.js'); worker.onerror = (e) => { e.preventDefault(); terminate(); }; } catch {}
  }
  const close = () => { revision++; stop(); pendingContext = null; box.hidden = true; items = []; snapshot = null; };
  // Mirror textarea typography and wrapping to measure the real caret, including tabs and scroll.
  const position = () => {
    if (typeof getComputedStyle !== 'function' || !wrap.getBoundingClientRect) return;
    const style = getComputedStyle(ed), mirror = document.createElement('div'), marker = document.createElement('span');
    const props = ['fontFamily','fontSize','fontWeight','fontStyle','fontStretch','lineHeight','letterSpacing','wordSpacing','textTransform','textIndent','tabSize','paddingTop','paddingRight','paddingBottom','paddingLeft','borderTopWidth','borderRightWidth','borderBottomWidth','borderLeftWidth','boxSizing'];
    Object.assign(mirror.style, {position:'absolute', visibility:'hidden', pointerEvents:'none', left:'0', top:'0', width:ed.clientWidth + 'px', whiteSpace:style.whiteSpace, overflowWrap:style.overflowWrap, wordBreak:style.wordBreak});
    for (const prop of props) mirror.style[prop] = style[prop];
    mirror.textContent = ed.value.slice(0, ed.selectionStart); marker.textContent = '\u200b'; mirror.append(marker); wrap.append(mirror);
    const rect = marker.getBoundingClientRect(), parent = wrap.getBoundingClientRect(), line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5;
    const x = rect.left - parent.left + ed.offsetLeft - ed.scrollLeft, y = rect.top - parent.top + ed.offsetTop - ed.scrollTop;
    mirror.remove();
    const width = Math.min(box.offsetWidth || 330, wrap.clientWidth), height = box.offsetHeight || 160;
    box.style.left = Math.max(0, Math.min(x, wrap.clientWidth - width)) + 'px';
    box.style.top = Math.max(0, Math.min(y + line + height <= wrap.clientHeight ? y + line : y - height, wrap.clientHeight - height)) + 'px';
  };
  const render = () => {
    list.replaceChildren();
    items.forEach((item, i) => {
      const button = document.createElement('button'); button.type = 'button'; button.setAttribute('role', 'option'); button.setAttribute('aria-selected', String(i === chosen));
      const name = document.createElement('span'); name.textContent = item.name;
      const kind = document.createElement('small'); kind.textContent = item.kind;
      button.append(name, kind); button.addEventListener('pointerdown', (e) => e.preventDefault()); button.addEventListener('click', () => accept(i)); list.append(button);
    });
    list.children[chosen]?.scrollIntoView({ block: 'nearest' });
  };
  const accept = (index) => {
    const item = items[index], snap = snapshot;
    if (!item || !snap || !ed.isConnected || ed.value !== snap.source || ed.selectionStart !== snap.offset || ed.selectionEnd !== snap.offset) { close(); return; }
    close(); ed.focus({ preventScroll: true }); ed.setRangeText(item.name, snap.start, snap.offset, 'end');
    applying = true;
    try { ed.dispatchEvent(new Event('input', { bubbles: true })); } finally { applying = false; }
  };
  const request = (manual = false) => {
    close();
    if (!enabled) return;
    if (!supported || ed.value.length > 100000) {
      if (manual) { box.hidden = false; head.textContent = !supported ? 'Suggestions support JS/TS files.' : 'Suggestions are limited to 100,000 characters.'; list.replaceChildren(); position(); }
      return;
    }
    const source = ed.value, offset = ed.selectionStart;
    if (offset !== ed.selectionEnd) return;
    const prefix = /[\p{L}\p{N}_$]*$/u.exec(source.slice(0, offset))[0];
    if (!manual && prefix.length < 2 && source[offset - 1] !== '.') return;
    const id = revision;
    pendingContext = { id, source, offset, manual };
    timer = setTimeout(async () => {
      let timedOut = false;
      const failed = (message) => { if (id !== revision) return; timedOut = true; terminate(); if (manual && ed.isConnected) { box.hidden = false; head.textContent = message; list.replaceChildren(); position(); } };
      deadline = setTimeout(() => failed('Suggestions timed out. Try again.'), 15000);
      try {
        const files = Object.create(null);
        if (typeof wsFiles !== 'undefined' && typeof wspFetch === 'function') {
          const selected = []; let bytes = 0;
          for (const f of wsFiles) {
            if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(f.path) || selected.length >= 120 || bytes + (f.bytes || 0) > 2000000) continue;
            selected.push(f); bytes += f.bytes || 0;
          }
          const missing = selected.filter((f) => wsp.cache.get(f.path)?.sig !== wspSig(f));
          if (missing.length && !fetching) {
            fetching = true;
            wspFetch(missing).then(() => {
              const loaded = missing.some(f => wsp.cache.get(f.path)?.sig === wspSig(f));
              fetching = false;
              const pending = pendingContext;
              if (loaded && pending && pending.id === revision && ed.isConnected && document.activeElement === ed && ed.value === pending.source && ed.selectionStart === pending.offset && ed.selectionEnd === pending.offset) request(pending.manual);
            }).catch(() => {}).finally(() => { fetching = false; });
          }
          for (const f of selected) { const c = wsp.cache.get(f.path); if (c && c.sig === wspSig(f) && !c.binary && typeof c.content === 'string' && c.content.length <= 100000) files[f.path] = c.content; }
        }
        if (id !== revision || timedOut || !ed.isConnected || document.activeElement !== ed || ed.value !== source || ed.selectionStart !== offset || ed.selectionEnd !== offset) return;
        if (!worker) worker = new Worker('/ui/editor-completion-worker.js');
        worker.onerror = (e) => { e.preventDefault(); failed('Suggestions unavailable.'); };
        worker.onmessage = ({ data }) => {
          if (data.id !== revision || !ed.isConnected || document.activeElement !== ed || ed.value !== source || ed.selectionStart !== offset || ed.selectionEnd !== offset) return;
          stop();
          if (!data.ok || !Array.isArray(data.items) || !Number.isInteger(data.start) || data.start < 0 || data.start > offset || data.end !== offset) { if (manual) { box.hidden = false; head.textContent = 'Suggestions unavailable.'; list.replaceChildren(); position(); } return; }
          items = data.items.filter((v) => v && typeof v.name === 'string' && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(v.name) && typeof v.kind === 'string').slice(0, 40);
          snapshot = { source, offset, start: data.start }; chosen = 0;
          if (!items.length) { if (manual) { box.hidden = false; head.textContent = data.libraries?.dom === false ? 'No suggestions. Browser type declarations unavailable.' : 'No local suggestions at this position.'; list.replaceChildren(); position(); } return; }
          box.hidden = false; head.textContent = `${items.length}${data.truncated ? '+' : ''} suggestions${data.libraries?.dom === false ? ' · browser types unavailable' : ''} · ↑↓ choose · Tab/Enter insert · Esc close`; render(); position();
        };
        worker.postMessage({ id, path, source, offset, files });
      } catch { failed('Suggestions unavailable.'); }
    }, manual ? 0 : (typeof preferences !== 'undefined' ? preferences.editorSuggestionDelay : 80));
  };
  const input = (event) => { if (!applying && !event?.isComposing) request(false); };
  const keydown = (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if ((e.ctrlKey || e.metaKey) && e.code === 'Space' && !e.altKey) { e.preventDefault(); e.stopImmediatePropagation(); request(true); return; }
    if (box.hidden || !items.length) { if (e.key === 'Escape') { if (!box.hidden) { e.preventDefault(); e.stopImmediatePropagation(); } close(); } return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopImmediatePropagation(); chosen = (chosen + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; render(); }
    else if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); e.stopImmediatePropagation(); accept(chosen); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
    else if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) close();
  };
  const click = () => close();
  const scroll = () => { if (!box.hidden) position(); };
  ed.addEventListener('input', input); ed.addEventListener('keydown', keydown); ed.addEventListener('click', click); ed.addEventListener('scroll', scroll);
  toggle.addEventListener('click', () => { enabled = !enabled; store.set('editor.completion.enabled', enabled); toggle.setAttribute('aria-pressed', String(enabled)); close(); });
  return () => { close(); terminate(); ed.removeEventListener('scroll', scroll); ed.removeEventListener('input', input); ed.removeEventListener('keydown', keydown); ed.removeEventListener('click', click); };
}
