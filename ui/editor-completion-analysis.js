// Worker-only TypeScript completion on a bounded, in-memory workspace snapshot.
// Reuse the service and document registry across edits; versions invalidate only changed files.
let completionProject = null;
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
  if (!completionProject) {
    const state = { content: new Map(), versions: new Map(), projectVersion: 0 };
    const options = { allowJs: true, checkJs: true, noLib: true, noEmit: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve };
    const host = {
      getScriptFileNames: () => [...state.content.keys()], getScriptVersion: (name) => String(state.versions.get(normalize(name)) || 0),
      getProjectVersion: () => String(state.projectVersion),
      getScriptSnapshot: (name) => state.content.has(normalize(name)) ? ts.ScriptSnapshot.fromString(state.content.get(normalize(name))) : undefined,
      getCurrentDirectory: () => '/', getCompilationSettings: () => options,
      getDefaultLibFileName: () => '/lib.es5.d.ts', fileExists: (name) => state.content.has(normalize(name)),
      readFile: (name) => state.content.get(normalize(name)), readDirectory: () => [], directoryExists: () => true, getDirectories: () => [],
    };
    state.service = ts.createLanguageService(host);
    completionProject = state;
  }
  const state = completionProject;
  for (const name of state.content.keys()) if (!content.has(name)) { state.content.delete(name); state.versions.set(name, (state.versions.get(name) || 0) + 1); state.projectVersion++; }
  for (const [name, text] of content) if (state.content.get(name) !== text) { state.content.set(name, text); state.versions.set(name, (state.versions.get(name) || 0) + 1); state.projectVersion++; }
  const service = state.service;
    const prefix = /[\p{L}\p{N}_$]*$/u.exec(source.slice(0, offset))[0];
    const start = offset - prefix.length;
    const result = service.getCompletionsAtPosition(current, offset, { includeCompletionsForModuleExports: false, includeCompletionsWithInsertText: false });
    const entries = (result?.entries || []).filter((e) => !e.hasAction && !e.source && !e.isSnippet && !e.insertText && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(e.name) && e.name.toLowerCase().startsWith(prefix.toLowerCase()));
    const suffix = /^[\p{L}\p{N}_$]*/u.exec(source.slice(offset))[0];
    return { start, end: offset + suffix.length, items: entries.slice(0, 1000).map((e) => ({ name: e.name, kind: e.kind })), truncated: entries.length > 1000 };
}
