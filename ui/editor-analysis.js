// Runs only in the editor worker (also exercised by the offline regression).
function analyzeEditor(source, path, library = null) {
  if (source.length > 100000) return { tokens: [], status: 'Syntax only: semantic analysis is limited to 100,000 characters.' };
  const options = { allowJs: true, checkJs: true, noLib: true, noResolve: true, target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve };
  const file = ts.createSourceFile(path, source, options.target, true);
  const lib = library ? ts.createSourceFile("lib.es5.d.ts", library, options.target, true) : null;
  const host = { getSourceFile: (name) => name === path ? file : name === "lib.es5.d.ts" ? lib : undefined, getDefaultLibFileName: () => '', writeFile() {}, getCurrentDirectory: () => '/', getDirectories: () => [], fileExists: (name) => name === path, readFile: () => undefined, getCanonicalFileName: (name) => name, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n' };
  const program = ts.createProgram(lib ? [path, "lib.es5.d.ts"] : [path], options, host);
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
      const decl = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      token.role = ts.isPropertyAssignment(node.parent) && node.parent.name === node ? 'property'
        : symbol?.declarations?.some((d) => d.name === node) ? 'declaration' : editorTokenRole(node, decl);
      if (symbol && decl) {
        let info = symbols.get(symbol);
        if (!info) {
          const at = decl.getStart(file), line = file.getLineAndCharacterOfPosition(at).line + 1;
          info = { id: String(at) + ':' + symbol.name, band: symbols.size % 4, line, initial: editorInitialValue(decl) };
          symbols.set(symbol, info);
        }
        token.symbol = info.id;
        token.band = info.band;
        const typeNode = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
        const type = checker.typeToString(checker.getTypeAtLocation(typeNode)).slice(0, 160);
        token.detail = `${node.text} · ${token.role} · type: ${type} · declaration line ${info.line} · ${info.initial}`;
      } else token.detail = `${node.text} · ${token.role} · type/value unavailable (single-file analysis)`;
    } else token.detail = `${token.kind} · ${source.slice(start, end).slice(0, 120)}`;
    tokens.push(token);
  };
  walk(file);
  return { tokens, status: `Single-file JS/TS analysis${lib ? ' with ES5 core types' : ' (core types unavailable)'}. Imports and newer platform types are not loaded; values are source literals, not runtime values.` };
}
function editorInitialValue(decl) {
  const value = decl.initializer;
  if (!value) return 'value: unknown';
  const literal = ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) || ts.isBigIntLiteral(value)
    || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind)
    || (ts.isPrefixUnaryExpression(value) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(value.operator) && ts.isNumericLiteral(value.operand));
  return literal ? 'literal initializer: ' + value.getText().slice(0, 120) : 'value: unknown (requires evaluation)';
}
