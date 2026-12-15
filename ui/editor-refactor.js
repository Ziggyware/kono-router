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

// Move a top-level value (const/let/var, function, class, interface,
// type alias, enum) from one file to another, editing BOTH files: the
// declaration leaves the source, lands exported in the target, and the
// source gains an import back when it still references the name.
// Dependencies on other top-level source names are imported into the
// target when they are exported there; unexported dependencies refuse
// the move instead of silently breaking the target. Pure: no I/O.
function planMoveValue(source, sourcePath, offset, target, targetPath) {
  const jsPath = (p) => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(p);
  if (!jsPath(sourcePath) || !jsPath(targetPath)) throw new Error('Move value supports JavaScript and TypeScript files only.');
  if (sourcePath === targetPath) throw new Error('Source and target are the same file.');
  if (typeof source !== 'string' || typeof target !== 'string') throw new Error('Move value needs both file contents.');
  const parse = (text, path) => {
    const f = ts.createSourceFile('/' + path.replace(/^\/+/, ''), text, ts.ScriptTarget.Latest, true,
      /\.[jt]sx$/i.test(path) ? ts.ScriptKind.TSX : /\.ts$/i.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS);
    if (f.parseDiagnostics.length) throw new Error(`Fix syntax errors in ${path} before moving.`);
    return f;
  };
  const src = parse(source, sourcePath);
  const dst = parse(target, targetPath);
  const declName = (stmt) => {
    if (ts.isVariableStatement(stmt)) {
      const ds = stmt.declarationList.declarations;
      return ds.length === 1 && ts.isIdentifier(ds[0].name) ? ds[0].name.text : null;
    }
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) ||
      ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) return stmt.name.text;
    return null;
  };
  const stmt = src.statements.find((s) => declName(s) && s.getStart(src) <= offset && offset < s.end);
  if (!stmt) throw new Error('Place the caret inside a top-level const/let/var, function, class, interface, type, or enum declaration.');
  const name = declName(stmt);
  const topNames = new Map(); // name -> {exported}
  for (const s of src.statements) {
    const n = declName(s);
    if (n) topNames.set(n, { exported: (s.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword) });
    if (ts.isImportDeclaration(s) && s.importClause) {
      const c = s.importClause;
      if (c.name) topNames.set(c.name.text, { exported: false, imported: true });
      const nb = c.namedBindings;
      if (nb && ts.isNamedImports(nb)) for (const e of nb.elements) topNames.set(e.name.text, { exported: false, imported: true });
      if (nb && ts.isNamespaceImport(nb)) topNames.set(nb.name.text, { exported: false, imported: true });
    }
  }
  for (const s of dst.statements) {
    if (declName(s) === name) throw new Error(`${targetPath} already declares ${name}.`);
    if (ts.isImportDeclaration(s) && s.importClause) {
      const c = s.importClause;
      const bound = [c.name?.text, ...(c.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements.map((e) => e.name.text) : [])];
      if (bound.includes(name)) throw new Error(`${targetPath} already imports ${name}.`);
    }
  }
  const relSpec = (from, to) => {
    const fromDir = from.split('/').slice(0, -1);
    const toParts = to.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/i, '').split('/');
    let i = 0;
    while (i < fromDir.length && i < toParts.length && fromDir[i] === toParts[i]) i++;
    const rel = [...Array(fromDir.length - i).fill('..'), ...toParts.slice(i)].join('/');
    return rel.startsWith('.') ? rel : './' + rel;
  };
  // Identifiers the moved declaration references (excluding its own
  // name and property names).
  const refs = new Set();
  const collect = (node) => {
    if (ts.isIdentifier(node) && node.text !== name) {
      const parent = node.parent;
      const isProp = parent && ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node));
      if (!isProp) refs.add(node.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(stmt);
  const dstNames = new Set(dst.statements.map(declName).filter(Boolean));
  const deps = [...refs].filter((r) => topNames.has(r) && !dstNames.has(r));
  const unexported = deps.filter((r) => !topNames.get(r).exported);
  if (unexported.length) throw new Error(`${name} depends on unexported ${unexported.join(', ')} in ${sourcePath}; export ${unexported.length === 1 ? 'it' : 'them'} first or move ${unexported.length === 1 ? 'it' : 'them'} too.`);
  // Declaration text, exported in the target.
  let declText = source.slice(stmt.getStart(src), stmt.end).trim();
  const isType = ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt);
  if (!(stmt.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) declText = 'export ' + declText;
  declText = declText.replace(/^export\s+default\s+/, 'export ');
  // Source: remove the statement (and one trailing blank line).
  let cutStart = stmt.getStart(src), cutEnd = stmt.end;
  while (source[cutEnd] === '\n' && source[cutEnd + 1] === '\n') cutEnd++;
  if (source[cutEnd] === '\n') cutEnd++;
  let nextSource = source.slice(0, cutStart) + source.slice(cutEnd);
  // Still referenced in the source? Import it back from the target.
  const stillUsed = new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\b`).test(nextSource);
  const importLine = `import ${isType ? 'type ' : ''}{ ${name} } from '${relSpec(sourcePath, targetPath)}';\n`;
  if (stillUsed && !nextSource.includes(importLine.trim())) {
    const lastImport = [...src.statements].filter((s) => ts.isImportDeclaration(s)).at(-1);
    const at = lastImport && lastImport.end < cutStart ? lastImport.end + (source[lastImport.end] === '\n' ? 1 : 0) : 0;
    nextSource = nextSource.slice(0, at) + importLine + nextSource.slice(at);
  }
  // Target: dependency imports first, then the declaration appended.
  let nextTarget = target;
  if (deps.length) {
    const depLine = `import { ${deps.sort().join(', ')} } from '${relSpec(targetPath, sourcePath)}';\n`;
    if (!nextTarget.includes(depLine.trim())) nextTarget = depLine + nextTarget;
  }
  nextTarget = nextTarget.replace(/\n*$/, '\n') + (nextTarget.trim() ? '\n' : '') + declText + '\n';
  parse(nextSource, sourcePath);
  parse(nextTarget, targetPath);
  return { name, kind: ts.isVariableStatement(stmt) ? 'value' : isType ? 'type' : 'declaration',
    nextSource, nextTarget, importedBack: stillUsed, deps };
}

// Object lifecycle: every occurrence of the identifier at the caret,
// categorized — defined, constructed (new X / factory call assigned),
// cloned (structuredClone, spread, Object.assign, JSON round-trip),
// mutated (assignment/property write/delete/++/--), or referenced.
// Pure AST walk, no I/O; the editor shows it as a grouped results list.
function planObjectLifecycle(source, path, offset) {
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)) throw new Error('Object lifecycle supports JavaScript and TypeScript only.');
  const file = ts.createSourceFile('/' + path.replace(/^\/+/, ''), source, ts.ScriptTarget.Latest, true,
    /\.[jt]sx$/i.test(path) ? ts.ScriptKind.TSX : /\.ts$/i.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  if (file.parseDiagnostics.length) throw new Error('Fix syntax errors before analyzing.');
  let selected = null;
  const find = (node) => {
    if (node.getStart(file) <= offset && offset < node.end) {
      if (ts.isIdentifier(node)) selected = node;
      ts.forEachChild(node, find);
    }
  };
  find(file);
  if (!selected) throw new Error('Place the caret inside an identifier.');
  const name = selected.text;
  const lines = source.split('\n');
  const entries = [];
  const isDeclName = (node) => {
    const p = node.parent;
    return p && ((ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) ||
      ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p) ||
      ts.isParameter(p) || ts.isBindingElement(p) || ts.isImportSpecifier(p) ||
      ts.isNamespaceImport(p)) && p.name === node) ||
      (p && ts.isImportClause(p) && p.name === node);
  };
  const classify = (node) => {
    const p = node.parent;
    if (isDeclName(node)) return 'defined';
    if (!p) return 'referenced';
    if (ts.isPropertyAccessExpression(p) && p.name === node) return null; // obj.name — not this object
    if ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p)) && p.name === node) return null;
    if (ts.isNewExpression(p) && p.expression === node) return 'constructed';
    if (ts.isSpreadAssignment(p) || ts.isSpreadElement(p)) return 'cloned';
    if (ts.isCallExpression(p)) {
      const callee = p.expression.getText(file);
      if (callee === 'structuredClone' || callee === 'Object.assign' && p.arguments.indexOf(node) > 0) return 'cloned';
      if (callee === 'JSON.stringify' && ts.isCallExpression(p.parent) &&
        p.parent.expression.getText(file) === 'JSON.parse') return 'cloned';
    }
    if (ts.isBinaryExpression(p) && p.left === node &&
      p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
      return 'mutated';
    if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) &&
      (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) return 'mutated';
    if (ts.isDeleteExpression(p)) return 'mutated';
    // obj.prop = … / delete obj.prop: the object itself is mutated.
    if (ts.isPropertyAccessExpression(p) && p.expression === node) {
      const gp = p.parent;
      if (gp && ts.isBinaryExpression(gp) && gp.left === p &&
        gp.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && gp.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
        return 'mutated';
      if (gp && ts.isDeleteExpression(gp)) return 'mutated';
    }
    if (ts.isExportSpecifier(p) || ts.isImportSpecifier(p)) return 'referenced';
    return 'referenced';
  };
  const walk = (node) => {
    if (ts.isIdentifier(node) && node.text === name) {
      const kind = classify(node);
      if (kind) {
        const pos = file.getLineAndCharacterOfPosition(node.getStart(file));
        entries.push({ kind, line: pos.line + 1, col: pos.character + 1,
          text: (lines[pos.line] ?? '').trim().slice(0, 140) });
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(file);
  const counts = {};
  for (const e of entries) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  return { name, entries, counts };
}
