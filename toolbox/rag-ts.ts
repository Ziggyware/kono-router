// Rich TypeScript embedding extraction.
//
// One embedding per top-level symbol is not enough to retrieve types by
// the questions developers actually ask ("what extends X", "which type
// has a `close(): Promise<void>` member", "global augmentation for
// Window"). Every TypeScript item therefore gets SEVERAL embeddings —
// identity/signature, type structure (base types, heritage, parameter /
// return / property types, constraints), members, implementation/doc,
// and in-file relations — and every member (property, method, accessor,
// enum member, call/construct/index signature, namespace member,
// `declare global` member) is an item in its own right with its own
// facets. Each chunk carries its full context — solution + project +
// path + filename + embedded-item descriptor — in both text and meta,
// so a hit never arrives as an orphan. Empty documents (and empty
// facets) are never indexed.

import {
  buildChunkDraft,
  isEmptyDocumentText,
  type RagChunk,
} from "./rag-schema.ts";
import { loadTs, type TS } from "./ts-lazy.ts";

export interface EmbeddingContext {
  solution: string;
  project: string;
  path: string;
  filename: string;
  descriptor: string;
}

/** solution + project + path + filename for a workspace path. Linked
 *  GitHub copies live under github/<owner>-<repo>/… (see
 *  ui/github-linked.js), so that prefix names solution and project. */
export function embeddingContextFor(
  path: string,
  descriptor: string,
): EmbeddingContext {
  const clean = path.replace(/^\.\//, "");
  const filename = clean.split("/").pop() ?? clean;
  const gh = /^github\/([^/]+)\//.exec(clean);
  if (gh) {
    return {
      solution: `github/${gh[1]}`,
      project: gh[1],
      path: clean,
      filename,
      descriptor,
    };
  }
  const project = clean.includes("/") ? clean.split("/")[0] : "(root)";
  return { solution: "workspace", project, path: clean, filename, descriptor };
}

export function contextLine(ctx: EmbeddingContext): string {
  return `${ctx.solution} + ${ctx.project} + ${ctx.path} + ${ctx.filename} + (${ctx.descriptor})`;
}

const TS_EXT = /\.(ts|tsx|mts|cts)$/i;
export const isTypeScriptPath = (path: string): boolean => TS_EXT.test(path);

/** Hard cap so one generated .d.ts cannot flood the collection; items
 *  are emitted in source order, facets per item stay together. */
export const MAX_TS_CHUNKS_PER_FILE = 900;

type Node = import("typescript").Node;
type SourceFile = import("typescript").SourceFile;

interface Item {
  /** Qualified name, e.g. `Foo`, `Foo.bar`, `global.Window.fetch`. */
  name: string;
  kind: string;
  node: Node;
  parent?: string;
  baseTypes: string[];
  typeRefs: string[];
  members: string[];
  exported: boolean;
  global: boolean;
  doc: string;
}

const uniq = (xs: string[]): string[] => [...new Set(xs.filter(Boolean))];
const cap = (s: string, n: number): string =>
  s.length > n ? `${s.slice(0, n)}…` : s;

function docOf(ts: TS, node: Node, sf: SourceFile): string {
  const ranges = ts.getLeadingCommentRanges(sf.text, node.getFullStart()) ?? [];
  const parts: string[] = [];
  for (const r of ranges) {
    const raw = sf.text.slice(r.pos, r.end);
    parts.push(
      raw.replace(/^\/\*\*?/, "").replace(/\*\/$/, "")
        .replace(/^\/\/\s?/gm, "").replace(/^\s*\*\s?/gm, "").trim(),
    );
  }
  return cap(parts.filter(Boolean).join(" "), 600);
}

function typeRefsOf(ts: TS, node: Node | undefined): string[] {
  if (!node) return [];
  const out: string[] = [];
  const visit = (n: Node) => {
    if (ts.isTypeReferenceNode(n)) out.push(n.typeName.getText());
    if (ts.isExpressionWithTypeArguments(n)) out.push(n.expression.getText());
    ts.forEachChild(n, visit);
  };
  visit(node);
  return uniq(out);
}

function heritageOf(ts: TS, node: Node): string[] {
  const clauses = (node as { heritageClauses?: readonly Node[] })
    .heritageClauses ?? [];
  const out: string[] = [];
  for (const clause of clauses as readonly import("typescript").HeritageClause[]) {
    const kw = clause.token === ts.SyntaxKind.ExtendsKeyword
      ? "extends"
      : "implements";
    for (const t of clause.types) out.push(`${kw} ${t.getText()}`);
  }
  return out;
}

function modifiersOf(ts: TS, node: Node): string[] {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : [];
  return mods.map((m) => ts.tokenToString(m.kind) ?? "").filter(Boolean);
}

function signatureOf(ts: TS, node: Node, sf: SourceFile): string {
  const text = node.getText(sf);
  // Declaration head: up to the body brace / first `;`, whitespace-folded.
  const head = text.split(/\{(?![^}]*\})/)[0];
  return cap((head.length > 40 ? head : text).replace(/\s+/g, " ").trim(), 400);
}

function memberKind(ts: TS, node: Node): string | null {
  if (ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) {
    return "property";
  }
  if (ts.isMethodSignature(node) || ts.isMethodDeclaration(node)) return "method";
  if (ts.isGetAccessorDeclaration(node)) return "getter";
  if (ts.isSetAccessorDeclaration(node)) return "setter";
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isCallSignatureDeclaration(node)) return "call-signature";
  if (ts.isConstructSignatureDeclaration(node)) return "construct-signature";
  if (ts.isIndexSignatureDeclaration(node)) return "index-signature";
  if (ts.isEnumMember(node)) return "enum-member";
  return null;
}

function memberName(ts: TS, node: Node): string {
  const named = node as { name?: Node };
  if (named.name) return named.name.getText().replace(/['"]/g, "");
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isCallSignatureDeclaration(node)) return "(call)";
  if (ts.isConstructSignatureDeclaration(node)) return "(new)";
  if (ts.isIndexSignatureDeclaration(node)) return "(index)";
  return "(member)";
}

/** Collect every embeddable item: top-level declarations, their members
 *  (recursively through namespaces and type literals), enum members,
 *  and `declare global` augmentations. */
export async function extractTypeScriptItems(
  path: string,
  text: string,
): Promise<Item[]> {
  const ts = await loadTs();
  const kind = /\.tsx$/i.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
  const items: Item[] = [];

  const pushMembers = (
    parent: Item,
    members: readonly Node[] | undefined,
  ) => {
    for (const m of members ?? []) {
      const mk = memberKind(ts, m);
      if (!mk) continue;
      const name = memberName(ts, m);
      const typeNode = (m as { type?: Node }).type;
      const item: Item = {
        name: `${parent.name}.${name}`,
        kind: mk,
        node: m,
        parent: parent.name,
        baseTypes: parent.baseTypes,
        typeRefs: uniq([
          ...typeRefsOf(ts, typeNode),
          ...typeRefsOf(ts, (m as { parameters?: readonly Node[] }).parameters?.[0]?.parent),
        ]),
        members: [],
        exported: parent.exported,
        global: parent.global,
        doc: docOf(ts, m, sf),
      };
      // Type-literal / interface members nested inside a property type.
      if (typeNode && ts.isTypeLiteralNode(typeNode)) {
        item.members = typeNode.members.map((x) =>
          `${memberKind(ts, x) ?? "member"} ${memberName(ts, x)}`
        );
        items.push(item);
        pushMembers(item, typeNode.members);
        continue;
      }
      items.push(item);
    }
  };

  const pushDecl = (node: Node, prefix: string, global: boolean) => {
    const mods = modifiersOf(ts, node);
    const exported = mods.includes("export") || global;
    const base = {
      node,
      exported,
      global: global || mods.includes("declare"),
      doc: docOf(ts, node, sf),
      members: [] as string[],
      baseTypes: [] as string[],
      typeRefs: [] as string[],
    };
    const add = (item: Item) => {
      items.push(item);
      return item;
    };

    if (
      ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node) ||
      ts.isEnumDeclaration(node)
    ) {
      const name = prefix + (node.name?.getText() ?? "(anonymous)");
      const item = add({
        ...base,
        name,
        kind: ts.isInterfaceDeclaration(node)
          ? "interface"
          : ts.isClassDeclaration(node)
          ? "class"
          : "enum",
        baseTypes: heritageOf(ts, node),
        typeRefs: uniq([
          ...typeRefsOf(
            ts,
            (node as { typeParameters?: readonly Node[] }).typeParameters?.[0]
              ?.parent,
          ),
          ...(((node as { heritageClauses?: readonly import("typescript").HeritageClause[] })
            .heritageClauses) ?? []).flatMap((c) =>
            c.types.flatMap((t) => typeRefsOf(ts, t))
          ),
        ]),
        members: node.members.map((m) =>
          `${memberKind(ts, m) ?? "member"} ${memberName(ts, m)}`
        ),
      });
      pushMembers(item, node.members);
      return;
    }
    if (ts.isTypeAliasDeclaration(node)) {
      const name = prefix + node.name.getText();
      const rhs = node.type;
      const constituents = ts.isUnionTypeNode(rhs) || ts.isIntersectionTypeNode(rhs)
        ? rhs.types.map((t) => t.getText())
        : [];
      const item = add({
        ...base,
        name,
        kind: ts.isFunctionTypeNode(rhs) ? "type-function" : "type",
        // Base types of an alias: what it is built from.
        baseTypes: constituents.length
          ? constituents.map((c) => `= ${c}`)
          : [`= ${cap(rhs.getText(), 200)}`],
        typeRefs: typeRefsOf(ts, rhs),
        members: ts.isTypeLiteralNode(rhs)
          ? rhs.members.map((m) =>
            `${memberKind(ts, m) ?? "member"} ${memberName(ts, m)}`
          )
          : [],
      });
      if (ts.isTypeLiteralNode(rhs)) pushMembers(item, rhs.members);
      return;
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      add({
        ...base,
        name: prefix + node.name.getText(),
        kind: global || mods.includes("declare") ? "global-function" : "function",
        typeRefs: typeRefsOf(ts, node),
      });
      return;
    }
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const init = decl.initializer;
        const isFn = !!init &&
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
        const item = add({
          ...base,
          name: prefix + decl.name.getText(),
          kind: global || mods.includes("declare")
            ? "global-member"
            : isFn
            ? "function"
            : "variable",
          node: decl,
          baseTypes: decl.type ? [`: ${decl.type.getText()}`] : [],
          typeRefs: uniq([
            ...typeRefsOf(ts, decl.type),
            ...(isFn ? typeRefsOf(ts, init) : []),
          ]),
          members: decl.type && ts.isTypeLiteralNode(decl.type)
            ? decl.type.members.map((m) =>
              `${memberKind(ts, m) ?? "member"} ${memberName(ts, m)}`
            )
            : [],
        });
        if (decl.type && ts.isTypeLiteralNode(decl.type)) {
          pushMembers(item, decl.type.members);
        }
      }
      return;
    }
    if (ts.isModuleDeclaration(node)) {
      const name = node.name.getText().replace(/['"]/g, "");
      const isGlobal = name === "global";
      const body = node.body;
      if (body && ts.isModuleBlock(body)) {
        if (!isGlobal) {
          add({
            ...base,
            name: prefix + name,
            kind: "namespace",
            members: body.statements
              .map((s) =>
                (s as { name?: Node }).name?.getText() ?? ""
              )
              .filter(Boolean),
          });
        }
        for (const stmt of body.statements) {
          pushDecl(stmt, isGlobal ? "global." : `${prefix}${name}.`, isGlobal || global);
        }
      } else if (body) {
        pushDecl(body, `${prefix}${name}.`, global);
      }
    }
  };

  for (const stmt of sf.statements) pushDecl(stmt, "", false);
  return items;
}

/** In-file relations for one item: identifiers it references and where
 *  its own name is used elsewhere in the file. */
function relationsOf(
  ts: TS,
  sf: SourceFile,
  item: Item,
): { references: string[]; usedAtLines: number[] } {
  const refs = new Set<string>();
  const visit = (n: Node) => {
    if (ts.isIdentifier(n)) refs.add(n.text);
    ts.forEachChild(n, visit);
  };
  visit(item.node);
  refs.delete(item.name.split(".").pop() ?? "");
  const short = item.name.split(".").pop() ?? item.name;
  const usedAtLines: number[] = [];
  const start = item.node.getStart(sf);
  const end = item.node.getEnd();
  const scan = (n: Node) => {
    if (
      ts.isIdentifier(n) && n.text === short &&
      (n.getStart(sf) < start || n.getStart(sf) >= end)
    ) {
      usedAtLines.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
    }
    ts.forEachChild(n, scan);
  };
  scan(sf);
  return {
    references: [...refs].slice(0, 40),
    usedAtLines: uniq(usedAtLines.map(String)).map(Number).slice(0, 20),
  };
}

export interface TypeScriptChunkOptions {
  namespace: string;
  ownerHash?: string;
  fileSha?: string;
  at?: number;
}

/** Several embeddings per TypeScript item, each with full context.
 *  Returns [] for empty documents — they are never indexed. */
export async function buildTypeScriptChunks(
  path: string,
  text: string,
  opts: TypeScriptChunkOptions,
): Promise<RagChunk[]> {
  if (isEmptyDocumentText(text)) return [];
  const ts = await loadTs();
  const sfKind = /\.tsx$/i.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, sfKind);
  const items = await extractTypeScriptItems(path, text);
  const chunks: RagChunk[] = [];

  for (const item of items) {
    if (chunks.length >= MAX_TS_CHUNKS_PER_FILE) break;
    const startLine =
      sf.getLineAndCharacterOfPosition(item.node.getStart(sf)).line + 1;
    const endLine =
      sf.getLineAndCharacterOfPosition(item.node.getEnd()).line + 1;
    const signature = signatureOf(ts, item.node, sf);
    const body = cap(item.node.getText(sf).trim(), 1800);
    const rel = relationsOf(ts, sf, item);
    const descriptorBase =
      `${item.kind} ${item.name}${item.baseTypes.length ? ` ${item.baseTypes.join(" ")}` : ""}` +
      `${item.global ? " (global)" : ""}${item.exported ? " (exported)" : ""}`;

    const facets: Array<{ facet: string; lines: string[] }> = [
      {
        facet: "identity",
        lines: [
          `${item.kind} ${item.name} — ${path}:${startLine}-${endLine}`,
          signature,
          ...(item.doc ? [item.doc] : []),
          ...(item.parent ? [`parent: ${item.parent}`] : []),
        ],
      },
      {
        facet: "types",
        lines: [
          `type structure of ${item.kind} ${item.name}`,
          ...(item.baseTypes.length
            ? [`base types: ${item.baseTypes.join(", ")}`]
            : []),
          ...(item.typeRefs.length
            ? [`type references: ${item.typeRefs.join(", ")}`]
            : []),
          signature,
        ],
      },
      ...(item.members.length
        ? [{
          facet: "members",
          lines: [
            `members of ${item.kind} ${item.name}: ${item.members.join("; ")}`,
            ...(item.baseTypes.length
              ? [`inherited from base types: ${item.baseTypes.join(", ")}`]
              : []),
          ],
        }]
        : []),
      {
        facet: "implementation",
        lines: [
          `${item.kind} ${item.name} implementation`,
          ...(item.doc ? [item.doc] : []),
          body,
        ],
      },
      {
        facet: "relations",
        lines: [
          `relations of ${item.kind} ${item.name}`,
          ...(item.parent ? [`member of ${item.parent}`] : []),
          ...(item.baseTypes.length
            ? [`derived from ${item.baseTypes.join(", ")}`]
            : []),
          ...(rel.references.length
            ? [`references: ${rel.references.join(", ")}`]
            : []),
          ...(rel.usedAtLines.length
            ? [`used in ${path} at lines ${rel.usedAtLines.join(", ")}`]
            : [`not referenced elsewhere in ${path}`]),
          item.exported ? "exported from module" : "module-private",
        ],
      },
    ];

    for (const [fi, f] of facets.entries()) {
      if (chunks.length >= MAX_TS_CHUNKS_PER_FILE) break;
      const descriptor = `${descriptorBase} · ${f.facet}`;
      const ctx = embeddingContextFor(path, descriptor);
      const chunkText = [contextLine(ctx), ...f.lines].join("\n").trim();
      // Never index an empty facet (context line alone is not content).
      if (isEmptyDocumentText(f.lines.join(" "))) continue;
      chunks.push(await buildChunkDraft({
        kind: "code",
        namespace: opts.namespace,
        ownerHash: opts.ownerHash,
        text: chunkText,
        doc: path,
        source: `code:${path}#${item.name}:${f.facet}`,
        ord: startLine * 10 + fi,
        links: {
          filePath: path,
          symbol: item.name,
          lineStart: startLine,
          lineEnd: endLine,
        },
        meta: {
          signature,
          symbolKind: item.kind,
          descriptor,
          context: { ...ctx },
          facet: f.facet,
          ...(item.parent ? { parent: item.parent } : {}),
          baseTypes: item.baseTypes,
          typeRefs: item.typeRefs,
          members: item.members,
          exported: item.exported,
          global: item.global,
          ...(opts.fileSha ? { fileSha: opts.fileSha } : {}),
        },
        at: opts.at,
      }));
    }
  }
  return chunks;
}
