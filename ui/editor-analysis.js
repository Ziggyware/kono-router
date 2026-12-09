// Runs only in the editor worker (also exercised by the offline regression).
// Workspace files stay local to the browser; relative JS/TS imports resolve
// against the bounded virtual project snapshot supplied by the main thread.
function analyzeEditor(source, path, library = null, workspaceFiles = {}) {
  if (source.length > 100000) return { tokens: [], status: 'Syntax only: semantic analysis is limited to 100,000 characters.' };
  if (/\.html?$/i.test(path)) {
    const blocks = editorHtmlScan(source).scripts;
    const selected = blocks.slice(0, 4), tokens = [];
    const files = { ...workspaceFiles, [path]: source };
    let invalid = 0;
    for (let i = 0; i < selected.length; i++) {
      const block = selected[i];
      const masked = editorHtmlScript(source, block.start);
      let virtual = path + '.inline-' + i + '.js';
      while (Object.hasOwn(files, virtual)) virtual += '.js';
      const result = analyzeEditor(masked, virtual, library, files);
      if (!result.tokens.length && result.status.startsWith('Syntax only:')) { invalid++; continue; }
      for (const token of result.tokens) {
        if (token.definition?.path === virtual) token.definition.path = path;
        // Each script has an isolated symbol space; never merge same-named bindings.
        tokens.push(token);
      }
    }
    const note = blocks.length > selected.length ? ` ${blocks.length - selected.length} script(s) outside the four-script limit.` : '';
    const errors = invalid ? ` ${invalid} script(s) skipped because of syntax errors.` : '';
    return { tokens, status: `Inline HTML script analysis · ${selected.length - invalid} script(s) analyzed separately; cross-script globals may be unresolved. HTML ID types are approximate.${note}${errors}` };
  }
  const canonical = (name) => ts.getNormalizedAbsolutePath("/" + String(name).replace(/^\/+/, "").replace(/\\/g, "/"), "/");
  const files = new Map();
  for (const [name, text] of Object.entries(workspaceFiles || {})) {
    if (typeof text === "string" && text.length <= 100000) files.set(canonical(name), text);
  }
  const current = canonical(path);
  files.set(current, source);
  // IDs are a bounded workspace heuristic, not evidence of the live DOM.
  // Keep the synthetic declaration private so navigation never targets it.
  const htmlTypes = editorHtmlTypes(files);
  let htmlDeclaration = '';
  if (htmlTypes && (library?.browser || library?.dom)) {
    htmlDeclaration = '/.kono-internal/html-elements.d.ts';
    while (files.has(htmlDeclaration)) htmlDeclaration = htmlDeclaration.replace(/\.d\.ts$/, '_.d.ts');
    files.set(htmlDeclaration, htmlTypes);
  }
  const options = editorProjectOptions(ts, files, current);
  const es5 = typeof library === 'string' ? library : library?.es5;
  const dom = typeof library === 'object' && library ? library.dom : null;
  const browser = typeof library === 'object' && library ? library.browser : null;
  if (typeof es5 === 'string') files.set("/lib.es5.d.ts", es5);
  if (typeof dom === 'string') files.set("/lib.dom.d.ts", dom);
  if (typeof browser === 'string') files.set("/lib.browser.d.ts", browser);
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
    directoryExists: () => true,
    fileExists: (name) => files.has(canonical(name)),
    readFile: (name) => files.get(canonical(name)),
    getCanonicalFileName: canonical,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };
  // Include workspace ambient declarations as roots; imported modules resolve
  // through the in-memory host without filesystem or network access.
  const ambient = [...files.keys()].filter(name => /\.d\.[cm]?ts$/i.test(name) && !/(?:^|\/)node_modules\//.test(name) && !['/lib.es5.d.ts', '/lib.dom.d.ts', '/lib.browser.d.ts', current].includes(name));
  const roots = [current, ...ambient, ...(es5 ? ["/lib.es5.d.ts"] : []), ...(dom ? ["/lib.dom.d.ts"] : []), ...(browser ? ["/lib.browser.d.ts"] : [])];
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
      const unresolvedAlias = Boolean(symbol && (symbol.flags & ts.SymbolFlags.Alias) && resolved && !resolved.declarations?.length);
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
        if (declarationFile !== htmlDeclaration && !['/lib.es5.d.ts', '/lib.dom.d.ts', '/lib.browser.d.ts'].includes(declarationFile) && files.has(declarationFile)) {
          const position = decl.getSourceFile().getLineAndCharacterOfPosition(decl.getStart(decl.getSourceFile()));
          token.definition = { path: declarationFile.slice(1), line: position.line + 1, col: position.character + 1 };
        }
        token.band = info.band;
        const typeNode = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
        const type = checker.typeToString(checker.getTypeAtLocation(typeNode)).slice(0, 160);
        const origin = declarationFile === htmlDeclaration ? "inferred from static workspace HTML IDs (approximate)" : declarationFile === current ? `declaration line ${info.line}` : `${["/lib.es5.d.ts", "/lib.dom.d.ts", "/lib.browser.d.ts"].includes(declarationFile) ? "standard library" : "workspace declaration"} ${decl.getSourceFile().fileName}:${info.line}`;
        if (unresolvedAlias) {
          let importNode = symbol.declarations?.[0];
          while (importNode && !ts.isImportDeclaration(importNode) && !ts.isExportDeclaration(importNode)) importNode = importNode.parent;
          const specifier = importNode?.moduleSpecifier && ts.isStringLiteralLike(importNode.moduleSpecifier) ? importNode.moduleSpecifier.text : '';
          token.detail = `${node.text} · ${token.role} · import ${specifier ? JSON.stringify(specifier) : 'target'} could not be resolved in the loaded workspace snapshot, or the export is missing · type: unknown · value: unknown`;
        } else token.detail = `${node.text} · ${token.role} · type: ${type} · ${origin} · ${info.initial}`;
      } else if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) {
        const receiver = checker.getTypeAtLocation(node.parent.expression);
        const receiverType = checker.typeToString(receiver).slice(0, 160);
        token.detail = receiver.flags & ts.TypeFlags.Any
          ? `${node.text} · property · receiver type is any; member type cannot be inferred`
          : `${node.text} · property · not found on type ${receiverType}`;
      } else token.detail = `${node.text} · ${token.role} · name is not declared in the loaded project or standard libraries`;
    } else token.detail = `${token.kind} · ${source.slice(start, end).slice(0, 120)}`;
    tokens.push(token);
  };
  walk(file);
  const modules = [...files.keys()].filter((name) => name !== current && name !== htmlDeclaration && name !== "/lib.es5.d.ts" && name !== "/lib.dom.d.ts" && name !== "/lib.browser.d.ts" && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name)).length;
  return { tokens, status: `Workspace-aware JS/TS analysis · ${modules} local module(s) indexed${es5 ? ' with ES5 core types' : ''}${dom ? ' and browser types' : ''}${browser ? ' with ES2022 and browser types' : ''}${htmlDeclaration ? ' · static HTML ID types are approximate' : ''}. Imports and declaration files resolve only from this loaded workspace snapshot; external packages and runtime values are not fetched or executed.` };
}
function editorInitialValue(decl) {
  const value = decl.initializer;
  if (!value) return 'value: unknown';
  const literal = ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) || ts.isBigIntLiteral(value)
    || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind)
    || (ts.isPrefixUnaryExpression(value) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(value.operator) && ts.isNumericLiteral(value.operand));
  return literal ? 'literal initializer: ' + value.getText().slice(0, 120) : 'value: unknown (requires evaluation)';
}
