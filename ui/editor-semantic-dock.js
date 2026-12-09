// Application-wide view of the current editor's local semantic snapshot.
// It does not inspect chat messages or execute source.
(() => {
  const toggle = document.getElementById('semantic-dock-toggle');
  const dock = document.getElementById('semantic-global-dock');
  const position = document.getElementById('semantic-global-position');
  const close = document.getElementById('semantic-global-close');
  const file = document.getElementById('semantic-global-file');
  const status = document.getElementById('semantic-global-status');
  const detail = document.getElementById('semantic-global-detail');
  if (!toggle || !dock || !position || !close || !file || !status || !detail) return;
  let open = store.get('editor.semantic.globalOpen', false) === true;
  position.value = store.get('editor.semantic.globalPosition', 'bottom') === 'top' ? 'top' : 'bottom';
  const render = () => {
    dock.hidden = !open;
    dock.dataset.position = position.value;
    toggle.setAttribute('aria-expanded', String(open));
  };
  toggle.addEventListener('click', () => { open = !open; store.set('editor.semantic.globalOpen', open); render(); });
  close.addEventListener('click', () => { open = false; store.set('editor.semantic.globalOpen', false); render(); toggle.focus(); });
  position.addEventListener('change', () => { store.set('editor.semantic.globalPosition', position.value); render(); });
  globalThis.wspSemanticDockUpdate = (value) => {
    file.textContent = value?.path ? `Open editor: ${value.path}` : 'Open a workspace file and select a symbol.';
    status.textContent = value?.status || '';
    detail.textContent = value?.detail || '';
  };
  render();
})();
