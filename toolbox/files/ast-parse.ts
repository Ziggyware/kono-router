import type ts from "typescript";
import { loadTs, tsSync } from "../ts-lazy.ts";
import { store } from "../store.ts";
import type { Json } from "../types.ts";
import { text } from "../util.ts";
import { manifest, readAll } from "./store.ts";
import type { Manifest } from "./store.ts";

const CODE_FILE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;

type ParamInfo = {
  name: string;
  optional: boolean;
  rest: boolean;
  type?: string;
  default?: string;
};
export type SymbolInfo = {
  id: string;
  name: string;
  local_name: string;
  kind: string;
  exported: boolean;
  modifiers: string[];
  signature: string;
  parameters: ParamInfo[];
  return_type?: string;
  doc?: string;
  start_line: number;
  end_line: number;
  start_byte: number;
  end_byte: number;
  body_span?: {
    start_byte: number;
    end_byte: number;
    kind: "block" | "expression";
  };
  /** UTF-16 edit offsets are internal and never sent to the model. */
  start: number;
  end: number;
  body_start?: number;
  body_end?: number;
  depth: number;
};
export type Parsed = {
  source: ts.SourceFile;
  symbols: SymbolInfo[];
  bytes: Uint32Array;
  diagnostics: Json[];
};
type Candidate = {
  kind: string;
  name: string;
  callable?: ts.FunctionLikeDeclaration;
};

function byteTable(s: string): Uint32Array {
  const out = new Uint32Array(s.length + 1);
  let b = 0;
  for (let i = 0; i < s.length; i++) {
    out[i] = b;
    const c = s.charCodeAt(i);
    if (c < 0x80) b++;
    else if (c < 0x800) b += 2;
    else if (
      c >= 0xd800 && c <= 0xdbff && i + 1 < s.length &&
      s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff
    ) {
      out[++i] = b + 2;
      b += 4;
    } else b += 3;
  }
  out[s.length] = b;
  return out;
}
function scriptKind(path: string): ts.ScriptKind {
  const p = path.toLowerCase();
  return p.endsWith(".tsx")
    ? tsSync().ScriptKind.TSX
    : p.endsWith(".jsx")
    ? tsSync().ScriptKind.JSX
    : /\.(?:ts|mts|cts)$/.test(p)
    ? tsSync().ScriptKind.TS
    : tsSync().ScriptKind.JS;
}
function mods(node: ts.Node): string[] {
  return tsSync().canHaveModifiers(node)
    ? (tsSync().getModifiers(node) ?? []).map((m) => tsSync().tokenToString(m.kind) ?? "")
      .filter(Boolean)
    : [];
}
function isExported(node: ts.Node): boolean {
  if (mods(node).some((m) => m === "export" || m === "default")) return true;
  if (
    tsSync().isVariableDeclaration(node) &&
    tsSync().isVariableStatement(node.parent.parent) &&
    mods(node.parent.parent).includes("export")
  ) return true;
  for (let p = node.parent; p && !tsSync().isSourceFile(p); p = p.parent) {
    if (tsSync().isClassDeclaration(p) || tsSync().isClassExpression(p)) {
      return mods(p).some((m) => m === "export" || m === "default");
    }
    if (tsSync().isFunctionLike(p) || tsSync().isBlock(p) || tsSync().isModuleBlock(p)) {
      return false;
    }
  }
  return false;
}
function candidate(n: ts.Node): Candidate | null {
  if (tsSync().isFunctionDeclaration(n) && n.name) {
    return { kind: "function", name: n.name.text, callable: n };
  }
  if (tsSync().isClassDeclaration(n) && n.name) {
    return { kind: "class", name: n.name.text };
  }
  if (tsSync().isInterfaceDeclaration(n)) {
    return { kind: "interface", name: n.name.text };
  }
  if (tsSync().isTypeAliasDeclaration(n)) return { kind: "type", name: n.name.text };
  if (tsSync().isEnumDeclaration(n)) return { kind: "enum", name: n.name.text };
  if (tsSync().isMethodDeclaration(n) && n.name) {
    return { kind: "method", name: n.name.getText(), callable: n };
  }
  if (tsSync().isConstructorDeclaration(n)) {
    return { kind: "constructor", name: "constructor", callable: n };
  }
  if (tsSync().isGetAccessorDeclaration(n) || tsSync().isSetAccessorDeclaration(n)) {
    return {
      kind: tsSync().isGetAccessorDeclaration(n) ? "getter" : "setter",
      name: n.name.getText(),
      callable: n,
    };
  }
  if (
    tsSync().isVariableDeclaration(n) && n.initializer &&
    (tsSync().isArrowFunction(n.initializer) ||
      tsSync().isFunctionExpression(n.initializer))
  ) {
    return {
      kind: "function",
      name: n.name.getText(),
      callable: n.initializer,
    };
  }
  if (
    tsSync().isPropertyDeclaration(n) && n.initializer &&
    (tsSync().isArrowFunction(n.initializer) ||
      tsSync().isFunctionExpression(n.initializer))
  ) return { kind: "method", name: n.name.getText(), callable: n.initializer };
  if (
    tsSync().isPropertyAssignment(n) &&
    (tsSync().isArrowFunction(n.initializer) ||
      tsSync().isFunctionExpression(n.initializer))
  ) {
    return {
      kind: "function",
      name: n.name.getText(),
      callable: n.initializer,
    };
  }
  return null;
}
function docBefore(sourceText: string, node: ts.Node): string | undefined {
  const target = tsSync().isVariableDeclaration(node) ? node.parent.parent : node;
  const raw = [
    ...sourceText.slice(target.getFullStart(), target.getStart()).matchAll(
      /\/\*\*([\s\S]*?)\*\//g,
    ),
  ].at(-1)?.[1];
  const d = raw?.split("\n").map((l) => l.replace(/^\s*\*?\s?/, "").trim())
    .filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 150);
  return d || undefined;
}
export async function parse(path: string, sourceText: string): Promise<Parsed> {
  await loadTs();
  const source = tsSync().createSourceFile(
    path,
    sourceText,
    tsSync().ScriptTarget.Latest,
    true,
    scriptKind(path),
  );
  const bytes = byteTable(sourceText);
  const symbols: SymbolInfo[] = [];
  const diagnostics =
    (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] })
      .parseDiagnostics.map((d) => {
        const p = source.getLineAndCharacterOfPosition(d.start ?? 0);
        return {
          line: p.line + 1,
          col: p.character + 1,
          message: tsSync().flattenDiagnosticMessageText(d.messageText, " ").slice(
            0,
            300,
          ),
        } as Json;
      });
  const visit = (n: ts.Node, scope: string, depth: number) => {
    const c = candidate(n);
    let nextScope = scope, nextDepth = depth;
    if (c) {
      const start = n.getStart(source), end = n.getEnd();
      const body = c.callable?.body;
      const bodyStart = body?.getStart(source), bodyEnd = body?.getEnd();
      const local = c.name.replace(/^['"]|['"]$/g, "");
      const name = scope ? `${scope}.${local}` : local;
      const params = c.callable?.parameters.map((p): ParamInfo => ({
        name: p.name.getText(source),
        optional: Boolean(p.questionToken || p.initializer),
        rest: Boolean(p.dotDotDotToken),
        ...(p.type ? { type: p.type.getText(source).slice(0, 180) } : {}),
        ...(p.initializer
          ? { default: p.initializer.getText(source).slice(0, 180) }
          : {}),
      })) ?? [];
      const sigEnd = bodyStart ?? end;
      const startLC = source.getLineAndCharacterOfPosition(start);
      const endLC = source.getLineAndCharacterOfPosition(
        Math.max(start, end - 1),
      );
      const bodyOpen = body && tsSync().isBlock(body);
      const contentStart = bodyStart === undefined
        ? undefined
        : bodyOpen
        ? bodyStart + 1
        : bodyStart;
      const contentEnd = bodyEnd === undefined
        ? undefined
        : bodyOpen
        ? bodyEnd - 1
        : bodyEnd;
      symbols.push({
        id: `${name}@${bytes[start]}`,
        name,
        local_name: local,
        kind: c.kind,
        exported: isExported(n),
        modifiers: tsSync().isVariableDeclaration(n)
          ? mods(n.parent.parent)
          : mods(n),
        signature: sourceText.slice(start, sigEnd).trim().replace(/[;\s]+$/, "")
          .slice(0, 250),
        parameters: params,
        ...(c.callable?.type
          ? { return_type: c.callable.type.getText(source).slice(0, 180) }
          : {}),
        ...(docBefore(sourceText, n) ? { doc: docBefore(sourceText, n) } : {}),
        start_line: startLC.line + 1,
        end_line: endLC.line + 1,
        start_byte: bytes[start],
        end_byte: bytes[end],
        start,
        end,
        depth,
        ...(contentStart !== undefined && contentEnd !== undefined
          ? {
            body_start: contentStart,
            body_end: contentEnd,
            body_span: {
              start_byte: bytes[contentStart],
              end_byte: bytes[contentEnd],
              kind: bodyOpen ? "block" : "expression",
            },
          }
          : {}),
      });
      if (
        ["function", "class", "method", "constructor", "getter", "setter"]
          .includes(c.kind)
      ) {
        nextScope = scope ? `${scope}.${local}` : local;
        nextDepth = depth + 1;
      }
    } else if (
      tsSync().isVariableDeclaration(n) && n.initializer &&
      tsSync().isObjectLiteralExpression(n.initializer)
    ) {
      nextScope = scope
        ? `${scope}.${n.name.getText(source)}`
        : n.name.getText(source);
      nextDepth = depth + 1;
    }
    tsSync().forEachChild(n, (child) => visit(child, nextScope, nextDepth));
  };
  visit(source, "", 0);
  symbols.sort((a, b) => a.start - b.start || a.end - b.end);
  return { source, symbols, bytes, diagnostics };
}
export function publicSymbol(
  s: SymbolInfo,
  sourceText: string,
  body = false,
  maxChars = 0,
): Json {
  const {
    start: _start,
    end: _end,
    body_start,
    body_end,
    depth: _depth,
    ...out
  } = s;
  const result: Json = { ...out };
  if (body && body_start !== undefined && body_end !== undefined) {
    const raw = sourceText.slice(body_start, body_end);
    result.body = raw.slice(0, maxChars);
    result.body_truncated = raw.length > maxChars;
  }
  return result;
}
export function matches(symbols: SymbolInfo[], selector: string): SymbolInfo[] {
  return symbols.filter((s) =>
    s.id === selector || s.name === selector || s.local_name === selector
  );
}
export async function readSource(
  s: ReturnType<typeof store>,
  path: string,
): Promise<{ manifest: Manifest; content: string }> {
  const m = await manifest(s, path);
  if (!m) throw new Error(`no such file: ${path}`);
  if (m.binary) throw new Error("AST file tools cannot inspect binary files");
  if (!CODE_FILE.test(path)) {
    throw new Error(
      "AST file tools support .js, .jsx, .ts, .tsx, .mjs, .cjs, .mts, and .cts files",
    );
  }
  return { manifest: m, content: text(await readAll(s, m)) };
}
