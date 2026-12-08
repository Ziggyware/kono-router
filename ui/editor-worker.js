// Same-origin compiler asset; never fetch source or send editor contents out.
importScripts('/ui/editor-typescript-5.9.3.js', '/ui/editor-token.js', '/ui/editor-analysis.js');
const editorLibrary = fetch('/ui/editor-lib.es5-5.9.3.d.ts').then((r) => r.ok ? r.text() : null).catch(() => null);
self.onmessage = async ({ data }) => {
  if (!Number.isSafeInteger(data?.id) || typeof data.source !== 'string' || typeof data.path !== 'string') return;
  try {
    self.postMessage({ id: data.id, ...analyzeEditor(data.source, data.path, await editorLibrary, data.files || {}) });
  } catch {
    self.postMessage({ id: data.id, tokens: [], status: 'Syntax only: semantic analysis could not complete.' });
  }
};
