// Worker-only TypeScript completion on a bounded, in-memory workspace snapshot.
function completeEditor(source, path, offset, files = {}, library = null) {
  if (typeof source !== 'string' || source.length > 100000 || !Number.isSafeInteger(offset) || offset < 0 || offset > source.length) throw new Error('Completion position or file size is invalid');
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)) throw new Error('Completion supports JavaScript and TypeScript only');
  const normalize = (p) => ts.getNormalizedAbsolutePath('/' + String(p).replace(/^\/+/, '').replace(/\\/g, '/'), '/');
  const current = normalize(path), content = new Map();
  for (const [name, text] of Object.entries(files || {}).slice(0, 120)) if (typeof text === 'string' && text.length <= 100000) content.set(normalize(name), text);
  content.set(current, source);
  const es5 = typeof library === 'string' ? library : library?.es5;
  const dom = typeof library === 'object' && library ? library.dom : null;
  if (typeof es5 === 'string') content.set('/lib.es5.d.ts', es5);
  if (typeof dom === 'string') content.set('/lib.dom.d.ts', dom);
  const options = { allowJs: true, checkJs: true, noLib: true, noEmit: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve };
  const host = {
    getScriptFileNames: () => [...content.keys()], getScriptVersion: () => '1',
    getScriptSnapshot: (name) => content.has(normalize(name)) ? ts.ScriptSnapshot.fromString(content.get(normalize(name))) : undefined,
    getCurrentDirectory: () => '/', getCompilationSettings: () => options,
    getDefaultLibFileName: () => '/lib.es5.d.ts', fileExists: (name) => content.has(normalize(name)),
    readFile: (name) => content.get(normalize(name)), readDirectory: () => [], directoryExists: () => true, getDirectories: () => [],
  };
  const service = ts.createLanguageService(host);
  try {
    const prefix = /[\p{L}\p{N}_$]*$/u.exec(source.slice(0, offset))[0];
    const start = offset - prefix.length;
    const result = service.getCompletionsAtPosition(current, offset, { includeCompletionsForModuleExports: false, includeCompletionsWithInsertText: false });
    const entries = (result?.entries || []).filter((e) => !e.hasAction && !e.source && !e.isSnippet && !e.insertText && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(e.name) && e.name.toLowerCase().startsWith(prefix.toLowerCase()));
    return { start, end: offset, items: entries.slice(0, 40).map((e) => ({ name: e.name, kind: e.kind })), truncated: entries.length > 40 };
  } finally { service.dispose(); }
}
