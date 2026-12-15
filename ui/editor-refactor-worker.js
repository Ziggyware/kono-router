// The source stays in this same-origin worker; no network calls carry code.
importScripts('/ui/editor-typescript-5.9.3.js', '/ui/editor-refactor.js');
self.onmessage = ({ data }) => {
  try {
    const plan = data.op === 'move'
      ? planMoveValue(data.source, data.path, data.offset, data.target, data.targetPath)
      : data.op === 'lifecycle'
      ? planObjectLifecycle(data.source, data.path, data.offset)
      : planEditorRename(data.source, data.path, data.offset, data.newName);
    self.postMessage({ ok: true, plan });
  } catch (error) { self.postMessage({ ok: false, error: error.message || 'Refactor analysis failed.' }); }
};
