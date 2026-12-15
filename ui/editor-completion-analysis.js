// Worker-only TypeScript completion on a bounded, in-memory workspace snapshot.
// Reuse the service and document registry across edits; versions invalidate only changed files.
let completionProject = null;
function completeEditor(source, path, offset, files = {}, library = null) {
  if (typeof source !== 'string' || source.length > 2097152 || !Number.isSafeInteger(offset) || offset < 0 || offset > source.length) throw new Error('Completion position or file size is invalid');
  const isHtml = /\.html?$/i.test(path);
  if (!isHtml && !/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)) throw new Error('Completion supports JavaScript, TypeScript, and inline HTML scripts only');
  const analysisSource = isHtml ? editorHtmlScript(source, offset) : source;
  if (analysisSource === null) return { start: offset, end: offset, items: [], truncated: false, reason: 'Place the caret inside an inline JavaScript script element.' };
  const normalize = (p) => ts.getNormalizedAbsolutePath('/' + String(p).replace(/^\/+/, '').replace(/\\/g, '/'), '/');
  const content = new Map();
  for (const [name, text] of Object.entries(files || {}).slice(0, 120)) if (typeof text === 'string' && text.length <= 2097152) content.set(normalize(name), text);
  let current = normalize(path);
  if (isHtml) {
    content.set(current, source);
    current = normalize(path + '.js');
    while (content.has(current)) current = current.slice(0, -3) + '_.js';
  }
  const htmlTypes = editorHtmlTypes(content);
  content.set(current, analysisSource);
  if (htmlTypes) {
    let declaration = '/.kono-internal/html-elements.d.ts';
    while (content.has(declaration)) declaration = declaration.replace(/\.d\.ts$/, '_.d.ts');
    content.set(declaration, htmlTypes);
  }
  const es5 = typeof library === 'string' ? library : library?.es5;
  const dom = typeof library === 'object' && library ? library.dom : null;
  const browser = typeof library === 'object' && library ? library.browser : null;
  if (typeof es5 === 'string') content.set('/lib.es5.d.ts', es5);
  if (typeof dom === 'string') content.set('/lib.dom.d.ts', dom);
  if (typeof browser === 'string') content.set('/lib.browser.d.ts', browser);
  if (!completionProject) {
    const state = { content: new Map(), versions: new Map(), projectVersion: 0, resolutionsDirty: true };
    state.options = editorProjectOptions(ts, content, current);
    const host = {
      getScriptFileNames: () => [...state.content.keys()].filter(name => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name) && (!/(?:^|\/)node_modules\//.test(name) || name === state.current)), getScriptVersion: (name) => String(state.versions.get(normalize(name)) || 0),
      getProjectVersion: () => String(state.projectVersion),
      hasInvalidatedResolutions: () => state.resolutionsDirty,
      getScriptSnapshot: (name) => state.content.has(normalize(name)) ? ts.ScriptSnapshot.fromString(state.content.get(normalize(name))) : undefined,
      getCurrentDirectory: () => '/', getCompilationSettings: () => state.options,
      getDefaultLibFileName: () => '/lib.es5.d.ts', fileExists: (name) => state.content.has(normalize(name)),
      readFile: (name) => state.content.get(normalize(name)), readDirectory: () => [], directoryExists: () => true, getDirectories: () => [],
    };
    state.service = ts.createLanguageService(host);
    completionProject = state;
  }
  const state = completionProject;
  const options = editorProjectOptions(ts, content, current);
  if (JSON.stringify(state.options) !== JSON.stringify(options) || state.current !== current) { state.options = options; state.current = current; state.resolutionsDirty = true; state.projectVersion++; }
  for (const name of state.content.keys()) if (!content.has(name)) { state.content.delete(name); state.resolutionsDirty = true; state.versions.set(name, (state.versions.get(name) || 0) + 1); state.projectVersion++; }
  for (const [name, text] of content) if (state.content.get(name) !== text) { if (!state.content.has(name) || /(?:^|\/)package\.json$/i.test(name)) state.resolutionsDirty = true; state.content.set(name, text); state.versions.set(name, (state.versions.get(name) || 0) + 1); state.projectVersion++; }
  const service = state.service;
    const prefix = /[\p{L}\p{N}_$]*$/u.exec(source.slice(0, offset))[0];
    const start = offset - prefix.length;
    const result = service.getCompletionsAtPosition(current, offset, { includeCompletionsForModuleExports: false, includeCompletionsWithInsertText: false });
    state.resolutionsDirty = false;
    const entries = (result?.entries || []).filter((e) => !e.hasAction && !e.source && !e.isSnippet && !e.insertText && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(e.name) && e.name.toLowerCase().startsWith(prefix.toLowerCase()));
    const suffix = /^[\p{L}\p{N}_$]*/u.exec(source.slice(offset))[0];
    return { start, end: offset + suffix.length, items: entries.slice(0, 1000).map((e) => ({ name: e.name, kind: e.kind })), truncated: entries.length > 1000 };
}
