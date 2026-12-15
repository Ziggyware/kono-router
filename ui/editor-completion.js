// Local, bounded IntelliSense-style suggestions; no source leaves the browser.
function editorCompletionAttach(ed, path) {
  const pane = $('#wsp-ed'), wrap = ed.parentElement, acts = $('.wi-acts', pane);
  const supported = /\.(?:[cm]?[jt]s|[jt]sx|html?)$/i.test(path);
  const toggle = document.createElement('button'); toggle.type = 'button'; toggle.textContent = 'suggestions';
  toggle.title = 'Toggle local JS/TS suggestions (Ctrl/⌘+Space)';
  let enabled = store.get('editor.completion.enabled', true) !== false;
  toggle.setAttribute('aria-pressed', String(enabled)); acts.append(toggle);
  const box = document.createElement('div'); box.className = 'editor-completion'; box.hidden = true;
  box.innerHTML = '<div class="editor-completion-head" role="status"></div><div class="editor-completion-list" role="listbox" aria-label="Code suggestions"></div>';
  wrap.append(box);
  const head = $('.editor-completion-head', box), list = $('.editor-completion-list', box);
  let worker = null, timer = null, deadline = null, revision = 0, chosen = 0, snapshot = null, items = [], applying = false, fetching = false, pendingContext = null, visibleCount = 0, pageSize = 40, truncated = false;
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
    const props = ['fontFamily','fontSize','fontWeight','fontStyle','fontStretch','fontVariantLigatures','fontKerning','textRendering','lineHeight','letterSpacing','wordSpacing','textTransform','textIndent','tabSize','paddingTop','paddingRight','paddingBottom','paddingLeft','borderTopWidth','borderRightWidth','borderBottomWidth','borderLeftWidth','boxSizing'];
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
  const updateHead = () => {
    head.textContent = `${visibleCount} of ${items.length}${truncated ? '+' : ''} suggestions · ↑↓ browse · Tab/Enter insert · Esc close${visibleCount < items.length ? ' · scroll for more' : ''}`;
  };
  const render = (revealSelection = false) => {
    const previousScroll = list.scrollTop;
    list.replaceChildren();
    items.slice(0, visibleCount).forEach((item, i) => {
      const button = document.createElement('button'); button.type = 'button'; button.setAttribute('role', 'option'); button.setAttribute('aria-selected', String(i === chosen));
      const name = document.createElement('span'); name.textContent = item.name;
      const kind = document.createElement('small'); kind.textContent = item.kind;
      button.append(name, kind); button.addEventListener('pointerdown', (e) => e.preventDefault()); button.addEventListener('click', () => accept(i)); list.append(button);
    });
    if (revealSelection) list.children[chosen]?.scrollIntoView({ block: 'nearest' });
    else list.scrollTop = previousScroll;
    updateHead();
  };
  const accept = (index) => {
    const item = items[index], snap = snapshot;
    if (!item || !snap || !ed.isConnected || ed.value !== snap.source || ed.selectionStart !== snap.offset || ed.selectionEnd !== snap.offset) { close(); return; }
    close(); ed.focus({ preventScroll: true });
    let done = false;
    if (typeof document.execCommand === "function") {
      ed.setSelectionRange(snap.start, snap.end);
      try { done = document.execCommand("insertText", false, item.name); } catch { done = false; }
    }
    if (!done) ed.setRangeText(item.name, snap.start, snap.end, 'end');
    applying = true;
    try { ed.dispatchEvent(new Event('input', { bubbles: true })); } finally { applying = false; }
  };
  const request = (manual = false) => {
    close();
    if (!enabled) return;
    if (!supported || ed.value.length > 2097152) {
      if (manual) { box.hidden = false; head.textContent = !supported ? 'Suggestions support JS/TS files and inline HTML scripts.' : 'Suggestions are limited to 2,097,152 characters.'; list.replaceChildren(); position(); }
      return;
    }
    const source = ed.value, offset = ed.selectionStart;
    if (offset !== ed.selectionEnd) return;
    const prefix = /[\p{L}\p{N}_$]*$/u.exec(source.slice(0, offset))[0];
    const memberAccess = /\.\s*[\p{L}\p{N}_$]*$/u.test(source.slice(0, offset));
    if (!manual && prefix.length < 2 && !memberAccess) return;
    const id = revision;
    pendingContext = { id, source, offset, manual };
    timer = setTimeout(async () => {
      let timedOut = false;
      const failed = (message) => { if (id !== revision) return; timedOut = true; terminate(); if (ed.isConnected && document.activeElement === ed) { box.hidden = false; head.textContent = message; list.replaceChildren(); position(); } };
      deadline = setTimeout(() => failed('Suggestions timed out. Try again.'), (globalThis.konoTiming?.('timing_editor_completion_1') ?? 30000));
      try {
        const files = Object.create(null);
        if (typeof wsFiles !== 'undefined' && typeof wspFetch === 'function') {
          const selected = editorProjectSelect(wsFiles, path, source);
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
          for (const f of selected) { const c = wsp.cache.get(f.path); if (c && c.sig === wspSig(f) && !c.binary && typeof c.content === 'string' && c.content.length <= 2097152) files[f.path] = c.content; }
        }
        if (id !== revision || timedOut || !ed.isConnected || document.activeElement !== ed || ed.value !== source || ed.selectionStart !== offset || ed.selectionEnd !== offset) return;
        if (!worker) worker = new Worker('/ui/editor-completion-worker.js');
        worker.onerror = (e) => { e.preventDefault(); failed('Suggestions unavailable.'); };
        worker.onmessage = ({ data }) => {
          if (data.id !== revision || !ed.isConnected || document.activeElement !== ed || ed.value !== source || ed.selectionStart !== offset || ed.selectionEnd !== offset) return;
          stop();
          if (!data.ok || !Array.isArray(data.items) || !Number.isInteger(data.start) || data.start < 0 || data.start > offset || !Number.isInteger(data.end) || data.end < offset || data.end > source.length) { box.hidden = false; head.textContent = 'Suggestions unavailable. Check that the editor worker and compiler assets can load.'; list.replaceChildren(); position(); return; }
          pageSize = typeof preferences !== 'undefined' ? preferences.editorSuggestionCount : 40;
          items = data.items.filter((v) => v && typeof v.name === 'string' && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(v.name) && typeof v.kind === 'string').slice(0, 1000);
          truncated = Boolean(data.truncated) || data.items.length > 1000;
          visibleCount = Math.min(pageSize, items.length);
          snapshot = { source, offset, start: data.start, end: data.end }; chosen = 0;
          if (!items.length) { if (manual || memberAccess) { box.hidden = false; head.textContent = data.reason ? data.reason : data.libraries?.dom === false ? 'No suggestions. Browser type declarations unavailable.' : memberAccess ? 'No inferred members. Check the object type and imports.' : 'No local suggestions at this position.'; list.replaceChildren(); position(); } return; }
          box.hidden = false; render(true); if (data.libraries?.dom === false) head.textContent += ' · browser types unavailable'; position();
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
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopImmediatePropagation(); chosen = (chosen + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; if (chosen >= visibleCount) visibleCount = Math.min(items.length, Math.ceil((chosen + 1) / pageSize) * pageSize); render(true); }
    else if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); e.stopImmediatePropagation(); accept(chosen); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
    else if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) close();
  };
  const more = () => { if (items.length > visibleCount && list.scrollTop + list.clientHeight >= list.scrollHeight - 20) { visibleCount = Math.min(items.length, visibleCount + pageSize); render(); } };
  list.addEventListener('scroll', more);
  const click = () => close();
  const scroll = () => { if (!box.hidden) position(); };
  const onResize = () => { if (!box.hidden) position(); };
  ed.addEventListener('input', input); ed.addEventListener('keydown', keydown); ed.addEventListener('click', click); ed.addEventListener('scroll', scroll);
  globalThis.addEventListener?.('resize', onResize);
  toggle.addEventListener('click', () => { enabled = !enabled; store.set('editor.completion.enabled', enabled); toggle.setAttribute('aria-pressed', String(enabled)); close(); });
  return () => { close(); terminate(); list.removeEventListener('scroll', more); ed.removeEventListener('scroll', scroll); ed.removeEventListener('input', input); ed.removeEventListener('keydown', keydown); ed.removeEventListener('click', click); globalThis.removeEventListener?.('resize', onResize); };
}
