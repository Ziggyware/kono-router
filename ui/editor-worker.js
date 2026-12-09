// Same-origin compiler asset; never fetch source or send editor contents out.
importScripts('/ui/editor-typescript-5.9.3.js', '/ui/editor-token.js', '/ui/editor-analysis.js');
const loadEditorLibrary = (url) => fetch(url).then((r) => r.ok ? r.text() : null).catch(() => null);
const editorLibrary = Promise.all([loadEditorLibrary('/ui/editor-lib.es5-5.9.3.d.ts'), loadEditorLibrary('/ui/editor-lib.dom-5.9.3.d.ts')]);
self.onmessage = async ({ data }) => {
  if (!Number.isSafeInteger(data?.id) || typeof data.source !== 'string' || typeof data.path !== 'string') return;
  try {
    const [es5, dom] = await editorLibrary;
    self.postMessage({ id: data.id, ...analyzeEditor(data.source, data.path, { es5, dom }, data.files || {}) });
  } catch {
    self.postMessage({ id: data.id, tokens: [], status: 'Syntax only: semantic analysis could not complete.' });
  }
};
