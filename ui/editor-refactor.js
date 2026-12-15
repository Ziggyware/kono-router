// Conservative, single-file TypeScript language-service rename. No I/O.
function planEditorRename(source, path, offset, newName) {
  if (typeof source !== 'string' || source.length > 2097152) throw new Error('Rename supports files up to 2,097,152 characters.');
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)) throw new Error('Semantic rename supports JavaScript and TypeScript only.');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > source.length) throw new Error('Invalid caret position.');
  if (!/^[A-Za-z_$][\w$]*$/.test(newName) || ts.stringToToken(newName) !== undefined) throw new Error('Enter a valid, non-keyword identifier.');
  const filename = '/' + path.replace(/^\/+/, '');
  const options = { allowJs: true, noLib: true, noResolve: true, target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve };
  const host = {
    getScriptFileNames: () => [filename], getScriptVersion: () => '1',
    getScriptSnapshot: (name) => name === filename ? ts.ScriptSnapshot.fromString(source) : undefined,
    getCurrentDirectory: () => '/', getCompilationSettings: () => options,
    getDefaultLibFileName: () => '/lib.d.ts', fileExists: (name) => name === filename,
    readFile: (name) => name === filename ? source : undefined,
    readDirectory: () => [], useCaseSensitiveFileNames: () => true,
  };
  const service = ts.createLanguageService(host);
  try {
    const program = service.getProgram(), file = program.getSourceFile(filename);
    if (!file || program.getSyntacticDiagnostics(file).length) throw new Error('Fix syntax errors before renaming.');
    let selected = null;
    function find(node) {
      if (node.getStart(file) <= offset && offset < node.end) {
        if (ts.isIdentifier(node)) selected = node;
        ts.forEachChild(node, find);
      }
    }
    find(file);
    if (!selected) throw new Error('Place the caret inside a local identifier.');
    const checker = program.getTypeChecker(), symbol = checker.getSymbolAtLocation(selected);
    const declarations = symbol?.declarations || [];
    // Limit changes to declarations nested in a function. A project-wide rename
    // needs a complete project graph; imported, exported and top-level symbols
    // must not be silently broken by a partial rename.
    const local = declarations.length > 0 && declarations.every((decl) => {
      if (!(ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl))) return false;
      let n = decl.parent;
      while (n && !ts.isSourceFile(n)) {
        if (ts.isFunctionLike(n)) return true;
        n = n.parent;
      }
      return false;
    });
    if (!local) throw new Error('Only function-local variables and parameters can be renamed safely here; project-wide rename is not supported.');
    const oldName = selected.text;
    if (oldName === newName) throw new Error('The new name is unchanged.');
    // Conservative collision check: reject any existing occurrence in this file.
    let collision = false;
    function scan(node) { if (ts.isIdentifier(node) && node.text === newName) collision = true; ts.forEachChild(node, scan); }
    scan(file);
    if (collision) throw new Error('The new name already occurs in this file; choose another to avoid a collision.');
    const info = service.getRenameInfo(filename, offset, { allowRenameOfImportPath: false });
    if (!info.canRename) throw new Error(info.localizedErrorMessage || 'This symbol cannot be renamed.');
    const locations = service.findRenameLocations(filename, offset, false, false, true) || [];
    if (!locations.length || locations.some((loc) => loc.fileName !== filename)) throw new Error('Could not determine a complete local rename.');
    const edits = locations.map((loc) => ({ start: loc.textSpan.start, end: loc.textSpan.start + loc.textSpan.length, text: (loc.prefixText || '') + newName + (loc.suffixText || '') }));
    edits.sort((a, b) => a.start - b.start);
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i];
      if (e.start < 0 || e.end > source.length || e.start >= e.end || (i && edits[i - 1].end > e.start)) throw new Error('Invalid rename locations.');
    }
    let next = source;
    for (const e of [...edits].reverse()) next = next.slice(0, e.start) + e.text + next.slice(e.end);
    const candidate = ts.createSourceFile(filename, next, ts.ScriptTarget.Latest, true, file.scriptKind);
    if (candidate.parseDiagnostics.length) throw new Error('The proposed edit contains syntax errors.');
    const lines = [...new Set(edits.map((e) => file.getLineAndCharacterOfPosition(e.start).line + 1))];
    const sourceLines = source.split(/\r?\n/), nextLines = next.split(/\r?\n/);
    const preview = lines.slice(0, 8).map((line) => ({ line, before: sourceLines[line - 1].slice(0, 160), after: nextLines[line - 1].slice(0, 160) }));
    return { oldName, newName, next, count: edits.length, lines, preview };
  } finally { service.dispose(); }
}
