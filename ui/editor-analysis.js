// Runs only in the editor worker (also exercised by the offline regression).
// Workspace files stay local to the browser; relative JS/TS imports resolve
// against the bounded virtual project snapshot supplied by the main thread.
function analyzeEditor(source, path, library = null, workspaceFiles = {}) {
  if (source.length > 100000) return { tokens: [], status: 'Syntax only: semantic analysis is limited to 100,000 characters.' };
  const options = {
    allowJs: true, checkJs: true, noLib: true, noResolve: false, noEmit: true,
    target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
  };
  const canonical = (name) => ts.getNormalizedAbsolutePath("/" + String(name).replace(/^\/+/, "").replace(/\\/g, "/"), "/");
  const files = new Map();
  for (const [name, text] of Object.entries(workspaceFiles || {})) {
    if (typeof text === "string" && text.length <= 100000) files.set(canonical(name), text);
  }
  const current = canonical(path);
  files.set(current, source);
  const es5 = typeof library === 'string' ? library : library?.es5;
  const dom = typeof library === 'object' && library ? library.dom : null;
  if (typeof es5 === 'string') files.set("/lib.es5.d.ts", es5);
  if (typeof dom === 'string') files.set("/lib.dom.d.ts", dom);
  const sourceFiles = new Map();
  const getSource = (name) => {
    const key = canonical(name), text = files.get(key);
    if (text === undefined) return undefined;
    if (!sourceFiles.has(key)) sourceFiles.set(key, ts.createSourceFile(key, text, options.target, true));
    return sourceFiles.get(key);
  };
  const host = {
    getSourceFile: (name) => getSource(name),
    getDefaultLibFileName: () => "/lib.es5.d.ts",
    writeFile() {},
    getCurrentDirectory: () => "/",
    getDirectories: () => [],
    fileExists: (name) => files.has(canonical(name)),
    readFile: (name) => files.get(canonical(name)),
    getCanonicalFileName: canonical,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };
  // Only the open file is a root; TypeScript loads just the relative import graph
  // it needs through this virtual host, so unrelated project files stay cheap.
  const roots = [current, ...(es5 ? ["/lib.es5.d.ts"] : []), ...(dom ? ["/lib.dom.d.ts"] : [])];
  const program = ts.createProgram(roots, options, host);
  const file = getSource(current);
  const syntax = program.getSyntacticDiagnostics(file);
  if (syntax.length) return { tokens: [], status: 'Syntax only: ' + ts.flattenDiagnosticMessageText(syntax[0].messageText, ' ').slice(0, 180) };
  const checker = program.getTypeChecker(), tokens = [], symbols = new Map();
  const walk = (node) => {
    const children = node.getChildren(file);
    if (children.length) { children.forEach(walk); return; }
    const start = node.getStart(file), end = node.end;
    if (end <= start) return;
    const token = { start, end, kind: editorTokenKind(node), role: '', symbol: '', band: 0, detail: '' };
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      // Shorthand properties refer to their value binding, not the property symbol.
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      let resolved = symbol;
      if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) {
        try { resolved = checker.getAliasedSymbol(symbol) || symbol; } catch { resolved = symbol; }
      }
      const decl = resolved?.valueDeclaration ?? resolved?.declarations?.[0] ?? symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      token.role = ts.isPropertyAssignment(node.parent) && node.parent.name === node ? 'property'
        : symbol?.declarations?.some((d) => d.name === node) ? 'declaration' : editorTokenRole(node, decl);
      if (symbol && decl) {
        if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl)) token.kind = 'function';
        else if (ts.isClassDeclaration(decl) || ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl) || ts.isEnumDeclaration(decl)) token.kind = 'type';
        let info = symbols.get(symbol);
        if (!info) {
          const declFile = decl.getSourceFile();
          const at = decl.getStart(declFile), line = declFile.getLineAndCharacterOfPosition(at).line + 1;
          info = { id: canonical(declFile.fileName) + ":" + at + ":" + symbol.name, band: symbols.size % 4, line, initial: editorInitialValue(decl) };
          symbols.set(symbol, info);
        }
        token.symbol = info.id;
        const declarationFile = canonical(decl.getSourceFile().fileName);
        if (!['/lib.es5.d.ts', '/lib.dom.d.ts'].includes(declarationFile) && files.has(declarationFile)) {
          const position = decl.getSourceFile().getLineAndCharacterOfPosition(decl.getStart(decl.getSourceFile()));
          token.definition = { path: declarationFile.slice(1), line: position.line + 1, col: position.character + 1 };
        }
        token.band = info.band;
        const typeNode = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
        const type = checker.typeToString(checker.getTypeAtLocation(typeNode)).slice(0, 160);
        const origin = canonical(decl.getSourceFile().fileName) === current ? `declaration line ${info.line}` : `workspace declaration ${decl.getSourceFile().fileName}:${info.line}`;
        token.detail = `${node.text} · ${token.role} · type: ${type} · ${origin} · ${info.initial}`;
      } else token.detail = `${node.text} · ${token.role} · type/value unavailable (unresolved external import or missing workspace file)`;
    } else token.detail = `${token.kind} · ${source.slice(start, end).slice(0, 120)}`;
    tokens.push(token);
  };
  walk(file);
  const modules = [...files.keys()].filter((name) => name !== current && name !== "/lib.es5.d.ts" && name !== "/lib.dom.d.ts" && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name)).length;
  return { tokens, status: `Workspace-aware JS/TS analysis · ${modules} local module(s) indexed${es5 ? ' with ES5 core types' : ''}${dom ? ' and browser types' : ''}. Relative imports resolve only when their target is in this loaded workspace snapshot; external packages and runtime values are not fetched or executed.` };
}
function editorInitialValue(decl) {
  const value = decl.initializer;
  if (!value) return 'value: unknown';
  const literal = ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) || ts.isBigIntLiteral(value)
    || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind)
    || (ts.isPrefixUnaryExpression(value) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(value.operator) && ts.isNumericLiteral(value.operand));
  return literal ? 'literal initializer: ' + value.getText().slice(0, 120) : 'value: unknown (requires evaluation)';
}
