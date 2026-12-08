// The source stays in this same-origin worker; no network calls carry code.
importScripts('/ui/editor-typescript-5.9.3.js', '/ui/editor-refactor.js');
self.onmessage = ({ data }) => {
  try { self.postMessage({ ok: true, plan: planEditorRename(data.source, data.path, data.offset, data.newName) }); }
  catch (error) { self.postMessage({ ok: false, error: error.message || 'Rename analysis failed.' }); }
};
