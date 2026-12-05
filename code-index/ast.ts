/** TypeScript compiler API extractor: symbols, routes, closure captures, banners, eval-order reads. */
import ts from "npm:typescript@5.9.3";
import type { CollectedFile } from "./collect.ts";
import type { FileRecord, ImportEdge, SymbolKind, SymbolRecord } from "./types.ts";

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "all"]);
const TOOL_NAME_RE = /^(?:fs|app|wsp|memory|rag|vec|vector|web|http|calc|json|crypto|text|time|task|clipboard|mesh|agent|forge|router|workspace|sandbox|file|data|code|shell|kv)_[a-z0-9_]+$/;
const MAX_DOC = 600;

export interface AstFileResult {
  file: FileRecord;
  symbols: SymbolRecord[];
  aliases: Record<string, string>; // `wspKit.onTurnDone` -> `kitOnTurnDone`
  topLevelReads: string[];         // identifiers evaluated at top level (outside function bodies)
}

/** Exact UTF-16 position -> UTF-8 byte offset table for one file. */
function byteTable(text: string): Uint32Array {
  const table = new Uint32Array(text.length + 1);
  let b = 0;
  for (let i = 0; i < text.length; i++) {
    table[i] = b;
    const c = text.charCodeAt(i);
    if (c < 0x80) b += 1;
    else if (c < 0x800) b += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const lo = text.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) { b += 4; table[++i] = b - 2; } else b += 3;
    } else b += 3;
  }
  table[text.length] = b;
  return table;
}

function cleanComment(raw: string): string {
  return raw
    .replace(/^\/\*\*?/, "").replace(/\*\/$/, "").replace(/^\/\/?/, "")
    .split("\n")
    .map((l) => l.replace(/^\s*\*?\s?/, "").replace(/\s+$/, ""))
    .filter((l) => l && !/^[=\-_*#]{4,}$/.test(l) && !/^={3,}|^-{4,}/.test(l))
    .join(" ")
    .replace(/[=-]{4,}.*$/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function summarizeFile(text: string): string {
  const head = text.slice(0, 4000);
  const block = /^\/\*\*([\s\S]*?)\*\//.exec(head) ?? /^(?:\/\/[^\n]*\n){2,}/.exec(head);
  if (!block) {
    const firstLine = text.split("\n").slice(0, 12).find((l) => /^\/\/\s*\S/.test(l) && !/={3,}|-{4,}|lint-ignore/.test(l));
    return firstLine ? cleanComment(firstLine).slice(0, 240) : "";
  }
  const sentences = cleanComment(block[0]).replace(/^={2,}.*?={2,}\s*/, "");
  return sentences.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ").slice(0, 280);
}

function parseSections(text: string): Array<{ line: number; title: string }> {
  const lines = text.split("\n");
  const sections: Array<{ line: number; title: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m = /^\s*\/\/\s*-{3,}\s*([^-\s].*?)\s*-{3,}\s*$/.exec(l);
    if (m && !/^[=\-]{3,}$/.test(m[1])) { sections.push({ line: i + 1, title: m[1].trim() }); continue; }
    m = /^\s*\/\/\s*[=\-]{3,}\s*$/.exec(l);
    if (m && i + 1 < lines.length) {
      const parts: string[] = [];
      for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
        const nx = /^\s*\/\/\s*(.*?)\s*$/.exec(lines[j]);
        if (!nx || !nx[1]) break;
        if (/^[=\-]{3,}$/.test(nx[1])) break;
        parts.push(nx[1]);
        if (/^[=\-]{3,}$/.test((lines[j + 1] ?? "").replace(/^\s*\/\/\s*/, "").trim())) break;
      }
      if (parts.length) {
        const title = parts.join(" ").trim();
        sections.push({ line: i + 1, title: title.length > 140 ? title.slice(0, 137) + "…" : title });
        i += parts.length;
        if (/^\s*\/\/\s*[=\-]{3,}\s*$/.test(lines[i + 1] ?? "")) i++;
      }
      continue;
    }
    m = /^\s*\/\/\s*(\d+\.\s+[A-Z][^=\-]{3,}|[A-Z][A-Z0-9 &/+'’—:().-]{5,})\s*$/.exec(l);
    if (m && !/^[=\-\s]+$/.test(m[1]) && !/={3,}|-{4,}/.test(m[1])) sections.push({ line: i + 1, title: m[1].trim() });
  }
  return sections;
}

function bindingNames(name: ts.BindingName | ts.EntityName | undefined, into: Set<string>): void {
  if (!name) return;
  if (ts.isIdentifier(name)) { into.add(name.text); return; }
  if (ts.isPropertyName(name) && ts.isIdentifier(name)) return;
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) bindingNames(el.name, into);
    }
  }
}

function oneLine(s: string, max = 180): string {
  const flat = s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

function signatureOf(node: ts.Node, sf: ts.SourceFile): string {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const params = node.parameters.map((p) => p.getText(sf)).join(", ");
    const ret = node.type ? `: ${node.type.getText(sf)}` : "";
    const name = ts.isArrowFunction(node) ? "" : node.name?.getText(sf) ?? "";
    const pre = `${node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ? "async " : ""}${node.asteriskToken ? "*" : ""}${name}`;
    return oneLine(`${pre}(${params})${ret}`);
  }
  if (ts.isVariableDeclaration(node)) {
    const init = node.initializer;
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
      return oneLine(`${node.name.getText(sf)} = ${signatureOf(init, sf)}`);
    }
    const initText = init ? oneLine(init.getText(sf), 90) : "";
    return oneLine(`${node.name.getText(sf)}${node.type ? `: ${node.type.getText(sf)}` : ""}${initText ? ` = ${initText}` : ""}`);
  }
  if (ts.isCallExpression(node)) {
    const args = node.arguments.slice(0, 1).map((a) => a.getText(sf)).join(", ");
    return oneLine(`${node.expression.getText(sf)}(${args}, …)`);
  }
  if (ts.isClassDeclaration(node)) return oneLine(`class ${node.name?.text ?? ""}${node.heritageClauses ? " " + node.heritageClauses.map((h) => h.getText(sf)).join(" ") : ""}`);
  if (ts.isInterfaceDeclaration(node)) return oneLine(`interface ${node.name.text}${node.typeParameters ? `<${node.typeParameters.map((t) => t.getText(sf)).join(", ")}>` : ""}`);
  if (ts.isTypeAliasDeclaration(node)) return oneLine(`type ${node.name.text} = ${node.type.getText(sf)}`, 140);
  if (ts.isEnumDeclaration(node)) return oneLine(`enum ${node.name.text} { ${node.members.map((m) => m.name.getText(sf)).join(", ")} }`);
  return oneLine(node.getText(sf));
}

export function extractAst(input: CollectedFile): AstFileResult {
  const kind = input.path.endsWith(".ts") ? ts.ScriptKind.TS : input.path.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(input.path, input.text, ts.ScriptTarget.Latest, true, kind);
  const bt = byteTable(input.text);
  const text = input.text;
  const sections = parseSections(text);
  const sectionAt = (line: number): string => {
    let title = "";
    for (const s of sections) { if (s.line <= line) title = s.title; else break; }
    return title;
  };
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(Math.min(pos, text.length)).line + 1;
  const leadDoc = (node: ts.Node): string => {
    const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
    const parts: string[] = [];
    let prevEnd = -1;
    for (const r of ranges) {
      const between = text.slice(prevEnd < 0 ? node.getFullStart() : prevEnd, r.pos);
      if (parts.length && between.split("\n").length > 2) parts.length = 0;
      const c = cleanComment(text.slice(r.pos, r.end));
      if (c && !/^[=-]{3,}/.test(c) && !/^\d+\.\s+[A-Z]/.test(c) || r.kind === ts.SyntaxKind.MultiLineCommentTrivia) {
        if (c && !/^lint-/.test(c)) parts.push(c);
      }
      prevEnd = r.end;
    }
    return parts.join(" ").replace(/\s{2,}/g, " ").slice(0, MAX_DOC);
  };

  const imports: ImportEdge[] = [];
  const importLocals = new Set<string>();
  const exports = new Set<string>();
  const reExports: FileRecord["reExports"] = [];
  const symbols: SymbolRecord[] = [];
  const aliases: Record<string, string> = {};
  const topLevelReads = new Set<string>();
  const idCounts = new Map<string, number>();

  const moduleLocals = new Set<string>();
  const collectTopBinding = (name: ts.BindingName) => bindingNames(name, moduleLocals);

  const makeSymbol = (
    name: string, symKind: SymbolKind, node: ts.Node, fnLike: ts.FunctionLikeDeclaration | null,
    opts: { exported?: boolean; scope?: SymbolRecord["scope"]; routes?: string[]; docNode?: ts.Node } = {},
  ): SymbolRecord => {
    const n = (idCounts.get(name) ?? 0) + 1;
    idCounts.set(name, n);
    const id = `${input.path}#${name}${n > 1 ? `#${n}` : ""}`;
    const start = node.getStart(sf);
    const end = node.getEnd();
    const callees = new Set<string>();
    const captures = new Set<string>();
    const routes = new Set<string>(opts.routes ?? []);
    const tools = new Set<string>();
    const tests: string[] = [];
    let nestedFunctions = 0;

    if (fnLike) {
      // Index named helper functions declared directly inside large module-level registrars/functions
      // (e.g. registerChat) so split plans and feature maps can see inside big closures.
      if (symKind !== "route" && symKind !== "effect" && input.role !== "test" && fnLike.body && ts.isBlock(fnLike.body) && fnLike.body.statements.length >= 8) {
        for (const inner of fnLike.body.statements) {
          if (ts.isFunctionDeclaration(inner) && inner.name && inner.body && inner.end - inner.getStart(sf) > 160) {
            const nested = makeSymbol(inner.name.text, "function", inner, inner, { scope: "nested" });
            nested.name = `${name}.${inner.name.text}`;
          }
        }
      }
      const locals = new Set<string>();
      if ((ts.isFunctionDeclaration(fnLike) || ts.isFunctionExpression(fnLike)) && fnLike.name) locals.add(fnLike.name.text);
      for (const p of fnLike.parameters) bindingNames(p.name, locals);
      const walkBody = (cur: ts.Node, isRoot: boolean) => {
        if (!isRoot && (ts.isFunctionDeclaration(cur) || ts.isFunctionExpression(cur) || ts.isArrowFunction(cur))) {
          nestedFunctions++;
          const inner = new Set(locals);
          if ((ts.isFunctionDeclaration(cur) || ts.isFunctionExpression(cur)) && cur.name) inner.add(cur.name.text);
          for (const p of cur.parameters) bindingNames(p.name, inner);
          // Walk nested body with inner params/locals excluded too.
          const saved = new Set(locals);
          for (const x of inner) locals.add(x);
          ts.forEachChild(cur, (ch) => walkBody(ch, false));
          locals.clear();
          for (const x of saved) locals.add(x);
          return;
        }
        if (ts.isVariableDeclaration(cur)) bindingNames(cur.name, locals);
        else if (ts.isFunctionDeclaration(cur) && cur.name) locals.add(cur.name.text);
        else if (ts.isClassDeclaration(cur) && cur.name) locals.add(cur.name.text);
        else if (ts.isCatchClause(cur) && cur.variableDeclaration) bindingNames(cur.variableDeclaration.name, locals);

        if (ts.isCallExpression(cur)) {
          const ex = cur.expression;
          if (ts.isIdentifier(ex)) callees.add(ex.text);
          else if (ts.isPropertyAccessExpression(ex)) {
            callees.add(ex.name.text);
            if (ts.isIdentifier(ex.expression) || ts.isPropertyAccessExpression(ex.expression)) callees.add(ex.expression.getText(sf));
            const method = ex.name.text.toLowerCase();
            if (HTTP_METHODS.has(method) && cur.arguments.length > 0 && ts.isStringLiteralLike(cur.arguments[0])) {
              const p = cur.arguments[0].text;
              if (p.startsWith("/")) {
                const key = `${method.toUpperCase()} ${p}`;
                routes.add(key);
                if (symKind !== "route" && !input.path.startsWith("tests/")) {
                  const inlineFn = [...cur.arguments].reverse().map((a) => handlerFn(a)).find((f): f is ts.FunctionLikeDeclaration => f !== null);
                  const named = cur.arguments.slice(1).filter(ts.isIdentifier).map((a) => a.text);
                  for (const nm of named) callees.add(nm);
                  const exists = symbols.some((existing) => existing.kind === "route" && existing.name === key && existing.startLine === lineOf(cur.getStart(sf)));
                  if (!exists && (inlineFn || named.length > 0)) {
                    const rs = makeSymbol(key, "route", cur, inlineFn ?? null, { scope: "module", routes: [key] });
                    if (!inlineFn && named.length) rs.callees = [...new Set([...rs.callees, ...named])].sort();
                  }
                }
              }
            }
          }
          const first = cur.arguments[0];
          if (first && ts.isStringLiteralLike(first)) {
            if (cur.arguments.length >= 2 && ts.isStringLiteralLike(cur.arguments[1])) {
              const tname = `${first.text} :: ${cur.arguments[1].text}`;
              if (/^(Deno\.)?test$/.test(ex.getText(sf))) tests.push(tname);
            } else if (TOOL_NAME_RE.test(first.text)) tools.add(first.text);
          }
        } else if (ts.isStringLiteralLike(cur)) {
          if (TOOL_NAME_RE.test(cur.text) && cur.text.length > 3) tools.add(cur.text);
        } else if (ts.isPropertyAccessExpression(cur)) {
          if (ts.isIdentifier(cur.expression)) captures.add(cur.expression.text);
        } else if (ts.isIdentifier(cur)) {
          const parent = cur.parent;
          const isPropName = parent && (
            (ts.isPropertyAccessExpression(parent) && parent.name === cur) ||
            (ts.isPropertyAssignment(parent) && parent.name === cur && !ts.isShorthandPropertyAssignment(parent)) ||
            (ts.isPropertySignature(parent) && parent.name === cur) ||
            (ts.isMethodDeclaration(parent) && parent.name === cur) ||
            (ts.isBindingElement(parent) && parent.propertyName === cur) ||
            ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) ||
            (ts.isTypeReferenceNode(parent)) ||
            (ts.isParameter(parent) && parent.name === cur) ||
            (ts.isVariableDeclaration(parent) && parent.name === cur) ||
            (ts.isBreakOrContinueStatement(parent))
          );
          if (!isPropName && !locals.has(cur.text)) captures.add(cur.text);
        }
        ts.forEachChild(cur, (ch) => walkBody(ch, false));
      };
      if (fnLike.body) {
        // Pre-pass local declarations so hoisted vars/functions aren't marked captures.
        const pre = (cur: ts.Node) => {
          if (cur !== fnLike.body && (ts.isFunctionDeclaration(cur) || ts.isFunctionExpression(cur) || ts.isArrowFunction(cur))) return;
          if (ts.isVariableDeclaration(cur)) bindingNames(cur.name, locals);
          else if (ts.isFunctionDeclaration(cur) && cur.name) locals.add(cur.name.text);
          ts.forEachChild(cur, pre);
        };
        pre(fnLike.body);
        walkBody(fnLike.body, true);
      }
      for (const l of locals) captures.delete(l);
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
          if (ts.isIdentifier(prop.initializer)) aliases[`${name}.${prop.name.text}`] = prop.initializer.text;
        }
      }
    }

    const startLine = lineOf(start);
    const endLine = lineOf(Math.max(start, end - 1));
    const exported = opts.exported ?? false;
    const scope: SymbolRecord["scope"] = opts.scope ?? (input.scope === "classic-script" && (symKind === "function" || symKind === "const" || symKind === "let" || symKind === "class" || symKind === "arrow") ? "classic-global" : "module");
    const sym: SymbolRecord = {
      id, name, kind: symKind, file: input.path, scope, exported,
      async: Boolean(fnLike?.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)),
      generator: Boolean(fnLike?.asteriskToken),
      startLine, endLine, startByte: bt[start], endByte: bt[end], bytes: bt[end] - bt[start],
      signature: signatureOf(node, sf),
      doc: leadDoc(opts.docNode ?? node),
      section: sectionAt(startLine),
      nestedFunctions,
      callees: [...callees].sort(),
      calls: [], callers: [],
      captures: [...captures].sort(), captureRefs: [],
      routes: [...routes].sort(), tools: [...tools].sort(), tests, features: [],
    };
    symbols.push(sym);
    return sym;
  };

  const hasExport = (node: ts.Node): boolean =>
    Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword));

  const handlerFn = (expr: ts.Expression | undefined): ts.FunctionLikeDeclaration | null =>
    expr && (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) ? expr : null;

  const collectEvalReads = (node: ts.Node, into: Set<string>) => {
    const walk = (cur: ts.Node) => {
      if (ts.isFunctionDeclaration(cur) || ts.isFunctionExpression(cur) || ts.isArrowFunction(cur)) {
        // Only an immediately-invoked function's body evaluates during script load.
        let p: ts.Node = cur.parent;
        while (p && ts.isParenthesizedExpression(p)) p = p.parent;
        if (p && ts.isCallExpression(p) && p.expression === (ts.isParenthesizedExpression(cur.parent) ? cur.parent : cur) && cur.body) {
          ts.forEachChild(cur.body, walk);
        }
        return;
      }
      if (ts.isIdentifier(cur)) {
        const p = cur.parent;
        if (!(ts.isPropertyAccessExpression(p) && p.name === cur) && !(ts.isPropertyAssignment(p) && p.name === cur) &&
            !(ts.isVariableDeclaration(p) && p.name === cur)) into.add(cur.text);
      } else if (ts.isPropertyAccessExpression(cur) && ts.isIdentifier(cur.expression)) into.add(cur.expression.text);
      ts.forEachChild(cur, walk);
    };
    walk(node);
  };

  const visitTop = (stmt: ts.Statement) => {
    if (input.scope === "classic-script") collectEvalReads(stmt, topLevelReads);
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      const from = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      const names: string[] = [];
      if (clause?.name) { names.push(clause.name.text); importLocals.add(clause.name.text); moduleLocals.add(clause.name.text); }
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) { names.push(`${clause.namedBindings.name.text}.*`); importLocals.add(clause.namedBindings.name.text); moduleLocals.add(clause.namedBindings.name.text); }
        else for (const el of clause.namedBindings.elements) { names.push(el.name.text); importLocals.add(el.name.text); moduleLocals.add(el.name.text); }
      }
      imports.push({ from, names, typeOnly: Boolean(clause?.isTypeOnly), sideEffect: !clause });
      return;
    }
    if (ts.isExportDeclaration(stmt)) {
      const from = stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        const names = stmt.exportClause.elements.map((e) => e.name.text);
        for (const nm of names) exports.add(nm);
        if (from) reExports.push({ from, names });
      } else if (from) reExports.push({ from, names: ["*"] });
      return;
    }
    if (ts.isExportAssignment(stmt)) { exports.add("default"); return; }

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const exported = hasExport(stmt);
      if (exported) exports.add(stmt.name.text);
      moduleLocals.add(stmt.name.text);
      makeSymbol(stmt.name.text, "function", stmt, stmt, { exported });
      return;
    }
    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const exported = hasExport(stmt);
      const cname = stmt.name.text;
      if (exported) exports.add(cname);
      moduleLocals.add(cname);
      makeSymbol(cname, "class", stmt, null, { exported });
      for (const mem of stmt.members) {
        if ((ts.isMethodDeclaration(mem) || ts.isGetAccessor(mem) || ts.isSetAccessor(mem)) && mem.body) {
          const mname = ts.isIdentifier(mem.name) || ts.isStringLiteralLike(mem.name) ? mem.name.text : mem.name.getText(sf);
          makeSymbol(`${cname}.${mname}`, "method", mem, mem, { scope: "member", exported });
        }
      }
      return;
    }
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
      const exported = hasExport(stmt);
      const name = stmt.name.text;
      if (exported) exports.add(name);
      moduleLocals.add(name);
      makeSymbol(name, ts.isInterfaceDeclaration(stmt) ? "interface" : ts.isTypeAliasDeclaration(stmt) ? "type" : "enum", stmt, null, { exported });
      return;
    }
    if (ts.isVariableStatement(stmt)) {
      const exported = hasExport(stmt);
      const isLet = Boolean(stmt.declarationList.flags & ts.NodeFlags.Let);
      for (const decl of stmt.declarationList.declarations) {
        collectTopBinding(decl.name);
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        if (exported) exports.add(name);
        const fn = handlerFn(decl.initializer);
        const sym = makeSymbol(name, fn ? "arrow" : isLet ? "let" : "const", decl, fn, { exported, docNode: stmt });
        if (decl.initializer && ts.isObjectLiteralExpression(decl.initializer)) {
          for (const prop of decl.initializer.properties) {
            const pname = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) ? prop.name.text : null;
            if (!pname) continue;
            if (ts.isMethodDeclaration(prop) && prop.body) {
              makeSymbol(`${name}.${pname}`, "method", prop, prop, { scope: "member", exported });
            } else if (ts.isPropertyAssignment(prop)) {
              const pfn = handlerFn(prop.initializer);
              if (pfn) makeSymbol(`${name}.${pname}`, "method", prop, pfn, { scope: "member", exported });
              else if (ts.isIdentifier(prop.initializer)) aliases[`${name}.${pname}`] = prop.initializer.text;
            }
          }
        } else if (!fn && decl.initializer) {
          void sym;
        }
      }
      return;
    }
    if (ts.isExpressionStatement(stmt)) {
      const ex = stmt.expression;
      if (ts.isCallExpression(ex) && (ts.isIdentifier(ex.expression) || ts.isPropertyAccessExpression(ex.expression))) {
        const calleeText = ex.expression.getText(sf);
        if (/^(?:Deno\.)?test$/.test(calleeText) || /^(?:Deno\.)?test(?:\.\w+)?$/.test(calleeText)) {
          let tname = "anonymous";
          let fn: ts.FunctionLikeDeclaration | null = null;
          const a0 = ex.arguments[0];
          if (a0 && ts.isStringLiteralLike(a0)) { tname = a0.text; fn = handlerFn(ex.arguments[1]); }
          else if (a0 && ts.isObjectLiteralExpression(a0)) {
            for (const p of a0.properties) {
              if (ts.isPropertyAssignment(p) && p.name.getText(sf) === "name" && ts.isStringLiteralLike(p.initializer)) tname = p.initializer.text;
              if ((ts.isPropertyAssignment(p) && p.name.getText(sf) === "fn") || (ts.isMethodDeclaration(p) && p.name.getText(sf) === "fn")) {
                fn = ts.isMethodDeclaration(p) ? p : handlerFn(p.initializer);
              }
            }
          }
          if (fn) {
            const sym = makeSymbol(`test: ${tname}`, "effect", stmt, fn, { scope: "module" });
            sym.tests = [`${input.path} :: ${tname}`];
            return;
          }
        }
      }
      if (ts.isCallExpression(ex) && ts.isPropertyAccessExpression(ex.expression)) {
        const method = ex.expression.name.text.toLowerCase();
        if (HTTP_METHODS.has(method) && ex.arguments.length >= 2 && ts.isStringLiteralLike(ex.arguments[0]) && ex.arguments[0].text.startsWith("/")) {
          const routeKey = `${method.toUpperCase()} ${ex.arguments[0].text}`;
          const lastFn = [...ex.arguments].reverse().map((a) => handlerFn(a)).find((f) => f !== null) ?? null;
          if (lastFn) {
            makeSymbol(routeKey, "route", stmt, lastFn, { routes: [routeKey] });
            return;
          }
          const named = ex.arguments.filter(ts.isIdentifier).map((a) => a.text);
          const sym = makeSymbol(routeKey, "route", stmt, null, { routes: [routeKey] });
          sym.callees = [...new Set([...named, ...ex.arguments.slice(1).filter(ts.isCallExpression).flatMap((a) => ts.isIdentifier(a.expression) ? [a.expression.text] : [])])];
          return;
        }
      }
      if (ts.isBinaryExpression(ex) && ex.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(ex.left)) {
        const fn = handlerFn(ex.right);
        if (fn && ts.isIdentifier(ex.left.expression)) {
          const name = `${ex.left.expression.text}.${ex.left.name.text}`;
          makeSymbol(name, "method", stmt, fn, { scope: "member" });
          return;
        }
      }
    }
  };

  if (!input.generated) for (const stmt of sf.statements) visitTop(stmt);
  symbols.sort((a, b) => a.startByte - b.startByte);

  const usedOutsideImports = new Set<string>();
  const collectIds = (n: ts.Node) => { if (ts.isIdentifier(n)) usedOutsideImports.add(n.text); ts.forEachChild(n, collectIds); };
  for (const stmt of sf.statements) if (!ts.isImportDeclaration(stmt)) collectIds(stmt);
  const unusedImports = [...importLocals].filter((n) => !usedOutsideImports.has(n)).sort();

  const file: FileRecord = {
    path: input.path,
    bytes: input.bytes,
    lines: input.lines,
    hash: input.hash,
    role: input.role,
    scope: input.scope,
    loadOrder: input.loadOrder,
    summary: summarizeFile(text),
    sections,
    imports,
    unusedImports,
    exports: [...exports].sort(),
    reExports,
    importedBy: [],
    providesGlobals: input.scope === "classic-script" ? [...moduleLocals].sort() : [],
    consumesGlobals: [],
    evalOrderDeps: [],
    evalOrderHazards: [],
    symbols: symbols.map((s) => s.id),
    functions: symbols.filter((s) => ["function", "arrow", "method", "route"].includes(s.kind)).map((s) => s.id),
    features: [],
    generated: input.generated,
  };
  return { file, symbols, aliases, topLevelReads: [...topLevelReads].sort() };
}
