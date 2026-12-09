// Source stays in this worker; only same-origin compiler assets are loaded.
importScripts('/ui/editor-typescript-5.9.3.js', '/ui/editor-completion-analysis.js');
const loadLibrary = (url) => fetch(url).then((r) => r.ok ? r.text() : null).catch(() => null);
const completionLibrary = Promise.all([loadLibrary('/ui/editor-lib.es5-5.9.3.d.ts'), loadLibrary('/ui/editor-lib.dom-5.9.3.d.ts')]);
self.onmessage = async ({ data }) => {
  if (!Number.isSafeInteger(data?.id)) return;
  try {
    const [es5, dom] = await completionLibrary;
    self.postMessage({ id: data.id, ok: true, libraries: { es5: !!es5, dom: !!dom }, ...completeEditor(data.source, data.path, data.offset, data.files, { es5, dom }) });
  }
  catch (error) { self.postMessage({ id: data.id, ok: false, error: String(error?.message || 'Completion unavailable').slice(0, 200) }); }
};
