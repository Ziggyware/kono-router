function editorTokenKind(node) {
  const k = ts.SyntaxKind;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return 'name';
  if (ts.isStringLiteralLike(node) || [k.TemplateHead, k.TemplateMiddle, k.TemplateTail, k.RegularExpressionLiteral, k.JsxText].includes(node.kind)) return 'string';
  if (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node)) return 'number';
  if ([k.TrueKeyword, k.FalseKeyword, k.NullKeyword].includes(node.kind)) return 'literal';
  if (node.kind >= k.FirstKeyword && node.kind <= k.LastKeyword) return 'keyword';
  return 'punctuation';
}
function editorTokenRole(node, decl) {
  const p = node.parent;
  if (decl?.name === node || (ts.isBindingElement(p) && p.name === node)) return 'declaration';
  if ((ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isPropertyAssignment(p) && p.name === node)) return 'property';
  let target = node;
  while (editorTargetParent(target)) target = target.parent;
  const parent = target.parent;
  if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === target) return 'write';
  if (ts.isBinaryExpression(parent) && parent.left === target) {
    if (parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return 'write';
    if (parent.operatorToken.kind >= ts.SyntaxKind.FirstCompoundAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastCompoundAssignment) return 'readwrite';
  }
  if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(p.operator)) return 'readwrite';
  return decl ? 'read' : 'unresolved';
}

function editorTargetParent(node) {
  const p = node.parent;
  return ts.isParenthesizedExpression(p) || ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p)
    || ts.isSpreadElement(p) || ts.isSpreadAssignment(p) || ts.isShorthandPropertyAssignment(p)
    || (ts.isPropertyAssignment(p) && p.initializer === node);
}
