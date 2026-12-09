// Same-origin compiler asset; never fetch source or send editor contents out.
importScripts('/ui/editor-typescript-5.9.3.js', '/ui/editor-project.js', '/ui/editor-token.js', '/ui/editor-analysis.js');
const loadEditorLibrary = (url) => fetch(url).then((r) => r.ok ? r.text() : null).catch(() => null);
const editorLibrary = loadEditorLibrary('/ui/editor-lib.browser-5.9.3.d.ts').then(async browser => browser ? { browser } : { es5: await loadEditorLibrary('/ui/editor-lib.es5-5.9.3.d.ts'), dom: await loadEditorLibrary('/ui/editor-lib.dom-5.9.3.d.ts') });
self.onmessage = async ({ data }) => {
  if (!Number.isSafeInteger(data?.id) || typeof data.source !== 'string' || typeof data.path !== 'string') return;
  try {
    const library = await editorLibrary;
    self.postMessage({ id: data.id, ...analyzeEditor(data.source, data.path, library, data.files || {}) });
  } catch {
    self.postMessage({ id: data.id, tokens: [], status: 'Syntax only: semantic analysis could not complete.' });
  }
};
