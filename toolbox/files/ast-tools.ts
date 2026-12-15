import type ts from "typescript";
import { loadTs, tsSync } from "../ts-lazy.ts";
import { matches, parse, publicSymbol, readSource } from "./ast-parse.ts";
import { store } from "../store.ts";
import type { Json, ToolSpec } from "../types.ts";
import { normalizePath, text, truncate, utf8 } from "../util.ts";
import {
  allManifests,
  diagnosticFields,
  lineDiff,
  precondition,
  putFile,
  quickCheck,
  readAll,
} from "./store.ts";

const CODE_FILE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;
const MAX_REF_FILES = 2_000;
const MAX_REF_BYTES = 12 * 1024 * 1024;
const MAX_REF_RESULTS = 200;

function classify(id: ts.Identifier): string {
  const p = id.parent;
  if (
    (tsSync().isFunctionDeclaration(p) || tsSync().isClassDeclaration(p) ||
      tsSync().isInterfaceDeclaration(p) || tsSync().isTypeAliasDeclaration(p) ||
      tsSync().isVariableDeclaration(p) || tsSync().isParameter(p) ||
      tsSync().isMethodDeclaration(p)) && p.name === id
  ) return "declaration";
  if (
    (tsSync().isImportSpecifier(p) || tsSync().isImportClause(p) ||
      tsSync().isNamespaceImport(p) || tsSync().isImportEqualsDeclaration(p)) &&
    p.name === id
  ) return "import";
  if (tsSync().isCallExpression(p) && p.expression === id) return "call";
  if (tsSync().isNewExpression(p) && p.expression === id) return "construct";
  if (tsSync().isTypeReferenceNode(p) && p.typeName === id) return "type";
  if (tsSync().isPropertyAccessExpression(p) && p.name === id) return "property";
  if (
    tsSync().isBinaryExpression(p) && p.left === id &&
    p.operatorToken.kind >= tsSync().SyntaxKind.FirstAssignment &&
    p.operatorToken.kind <= tsSync().SyntaxKind.LastAssignment
  ) return "write";
  return "reference";
}
function indentOf(textValue: string, pos: number): string {
  const line = textValue.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
  return /^[ \t]*/.exec(textValue.slice(line, pos))?.[0] ?? "";
}
function indentPayload(raw: string, base: string, eol: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  const margins = lines.filter((l) => l.trim()).map((l) =>
    /^[ \t]*/.exec(l)![0].length
  );
  const margin = margins.length ? Math.min(...margins) : 0;
  return lines.map((line) => line.trim() ? base + line.slice(margin) : "").join(
    eol,
  );
}
function clipUtf8(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  if (encoder.encode(value).length <= maxBytes) {
    return { text: value, truncated: false };
  }
  let result = "", used = 0;
  for (const point of value) {
    const width = encoder.encode(point).length;
    if (used + width + 3 > maxBytes) break;
    result += point;
    used += width;
  }
  return { text: result + "…", truncated: true };
}

export const astFileTools: ToolSpec[] = [
  {
    name: "fs_outline", parallelizable: true,
    kind: "files",
    aliases: ["file_outline", "outline_file", "fs_symbols"],
    timeoutMs: 20_000,
    description:
      "AST outline a workspace .js/.jsx/.ts/.tsx file. Returns functions, methods, classes, interfaces, types and enums with qualified names, signatures, structured params/defaults, docs, modifiers, export status, exact 1-based inclusive lines and UTF-8 half-open byte spans. Bodies are opt-in; use returned symbol ids with fs_read_symbol/fs_patch_symbol.",
    parameters: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string" },
        kinds: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "function",
              "method",
              "constructor",
              "getter",
              "setter",
              "class",
              "interface",
              "type",
              "enum",
            ],
          },
        },
        name_filter: { type: "string", maxLength: 200 },
        exported_only: { type: "boolean", default: false },
        include_body: { type: "boolean", default: false },
        max_body_chars: {
          type: "integer",
          minimum: 100,
          maximum: 1_000,
          default: 1_000,
        },
        offset: { type: "integer", minimum: 0, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 25, default: 20 },
      },
    },
    run: async (args, ctx) => { await loadTs();
      const s = store(ctx.caps), path = normalizePath(String(args.path ?? ""));
      const { manifest: m, content } = await readSource(s, path),
        parsed = await parse(path, content);
      const kinds = Array.isArray(args.kinds)
        ? new Set(args.kinds.map(String))
        : null;
      const filter = String(args.name_filter ?? "").toLowerCase();
      const symbols = parsed.symbols.filter((x) =>
        (!kinds || kinds.has(x.kind)) &&
        (args.exported_only !== true || x.exported) &&
        (!filter || x.name.toLowerCase().includes(filter) ||
          x.signature.toLowerCase().includes(filter))
      );
      const offset = Math.max(0, Math.floor(Number(args.offset ?? 0)));
      const requested = Math.max(
        1,
        Math.min(25, Math.floor(Number(args.limit ?? 20))),
      );
      const includeBody = args.include_body === true;
      const limit = includeBody ? Math.min(4, requested) : requested;
      const maxBody = Math.max(
        100,
        Math.min(1_000, Number(args.max_body_chars ?? 1_000)),
      );
      const page = symbols.slice(offset, offset + limit);
      return {
        path,
        sha256: m.sha,
        bytes: m.bytes,
        lines: m.lines,
        language: path.split(".").at(-1)?.toLowerCase(),
        symbol_count: symbols.length,
        offset,
        limit,
        requested_limit: requested,
        truncated: offset + page.length < symbols.length,
        ...(offset + page.length < symbols.length
          ? { next_offset: offset + page.length }
          : {}),
        diagnostics: parsed.diagnostics.slice(0, 20),
        symbols: page.map((x) =>
          publicSymbol(x, content, includeBody, maxBody)
        ),
      };
    },
  },
  {
    name: "fs_read_symbol", parallelizable: true,
    kind: "files",
    aliases: ["read_symbol", "fs_symbol_read"],
    timeoutMs: 30_000,
    description:
      "Read one exact workspace JS/TS declaration by symbol id or qualified name from fs_outline. Returns source, parameters, spans and current sha256. If a name is ambiguous, returns candidates; use symbol_id to disambiguate.",
    parameters: {
      type: "object",
      required: ["path", "symbol"],
      additionalProperties: false,
      properties: {
        path: { type: "string" },
        symbol: { type: "string", minLength: 1, maxLength: 500 },
        include_body: { type: "boolean", default: true },
      },
    },
    run: async (args, ctx) => { await loadTs();
      const s = store(ctx.caps), path = normalizePath(String(args.path ?? ""));
      const { manifest: m, content } = await readSource(s, path),
        parsed = await parse(path, content);
      const found = matches(parsed.symbols, String(args.symbol ?? ""));
      if (!found.length) {
        throw new Error(
          `symbol not found in ${path}: ${
            String(args.symbol).slice(0, 200)
          }; run fs_outline`,
        );
      }
      if (found.length > 1) {
        return {
          path,
          sha256: m.sha,
          ambiguous: true,
          matches: found.slice(0, 30).map((x) => publicSymbol(x, content)),
        };
      }
      const x = found[0];
      const body = x.body_start !== undefined && x.body_end !== undefined
        ? content.slice(x.body_start, x.body_end)
        : undefined;
      const declaration = clipUtf8(content.slice(x.start, x.end), 12_000);
      const limitedBody = body === undefined
        ? undefined
        : clipUtf8(body, 12_000);
      return {
        path,
        sha256: m.sha,
        ...publicSymbol(x, content),
        declaration: declaration.text,
        declaration_truncated: declaration.truncated,
        ...(args.include_body !== false && limitedBody !== undefined
          ? { body: limitedBody.text, body_truncated: limitedBody.truncated }
          : {}),
        diagnostics: parsed.diagnostics.slice(0, 20),
      };
    },
  },
  {
    name: "fs_find_refs", parallelizable: true,
    kind: "files",
    aliases: ["find_references", "fs_refs"],
    timeoutMs: 30_000,
    description:
      "Find AST identifier matches for a JS/TS name in one file or bounded workspace scan. Returns line/byte position and syntax kind (declaration/call/import/type/write/reference). This is syntactic matching, not type-resolved: shadowed/unrelated identifiers may appear, so inspect results before renaming.",
    parameters: {
      type: "object",
      required: ["name"],
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 200 },
        path: { type: "string" },
        max_files: {
          type: "integer",
          minimum: 1,
          maximum: MAX_REF_FILES,
          default: 200,
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_REF_RESULTS,
          default: 80,
        },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
    },
    run: async (args, ctx) => { await loadTs();
      const s = store(ctx.caps), name = String(args.name ?? "");
      if (!/^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(name)) {
        throw new Error("name must be a JavaScript/TypeScript identifier");
      }
      const exactPath = args.path ? normalizePath(String(args.path)) : "";
      const manifests = exactPath
        ? [(await readSource(s, exactPath)).manifest]
        : await allManifests(s);
      const codeFiles = manifests.filter((m) =>
        !m.binary && CODE_FILE.test(m.path)
      );
      const maxFiles = Math.max(
        1,
        Math.min(MAX_REF_FILES, Number(args.max_files ?? 200)),
      );
      const files = codeFiles.slice(0, maxFiles), matchesOut: Json[] = [];
      const offset = Math.max(0, Math.floor(Number(args.offset ?? 0)));
      const limit = Math.max(
        1,
        Math.min(MAX_REF_RESULTS, Number(args.limit ?? 80)),
      );
      let scanned = 0,
        scannedBytes = 0,
        scanLimited = files.length < codeFiles.length;
      for (const m of files) {
        if (scannedBytes + m.bytes > MAX_REF_BYTES) {
          scanLimited = true;
          break;
        }
        scanned++;
        scannedBytes += m.bytes;
        const src = text(await readAll(s, m)),
          parsed = await parse(m.path, src),
          containerSymbols = parsed.symbols,
          bytes = parsed.bytes;
        const walk = (n: ts.Node) => {
          if (tsSync().isIdentifier(n) && n.text === name) {
            const start = n.getStart(parsed.source),
              end = n.getEnd(),
              pos = parsed.source.getLineAndCharacterOfPosition(start);
            const container = containerSymbols.filter((x) =>
              x.start <= start && x.end >= end
            ).sort((a, b) => a.end - a.start)[0];
            matchesOut.push({
              path: m.path,
              kind: classify(n),
              line: pos.line + 1,
              col: pos.character + 1,
              start_byte: bytes[start],
              end_byte: bytes[end],
              ...(container ? { container: container.name } : {}),
              text: truncate(
                src.slice(
                  Math.max(0, start - 90),
                  Math.min(src.length, end + 130),
                ).replace(/\s+/g, " "),
                220,
              ),
            });
          }
          tsSync().forEachChild(n, walk);
        };
        walk(parsed.source);
      }
      const page = matchesOut.slice(offset, offset + limit);
      return {
        name,
        scope: exactPath || "workspace",
        scanned_files: scanned,
        scanned_bytes: scannedBytes,
        candidate_files: codeFiles.length,
        total_matches: matchesOut.length,
        offset,
        limit,
        scan_limited: scanLimited,
        truncated: offset + page.length < matchesOut.length || scanLimited,
        ...(offset + page.length < matchesOut.length
          ? { next_offset: offset + page.length }
          : {}),
        matches: page,
      };
    },
  },
  {
    name: "fs_patch_symbol",
    kind: "files",
    aliases: ["patch_symbol", "edit_symbol"],
    timeoutMs: 20_000,
    description:
      "Hash-checked AST edit of one workspace JS/TS symbol. replace_body changes only function/method implementation and preserves its signature; replace_declaration replaces the full declaration; insert_before/insert_after add code adjacent to it. Use symbol id and sha256 from fs_outline. dry_run returns a diff; newly introduced syntax errors are refused unless force=true.",
    parameters: {
      type: "object",
      required: ["path", "symbol", "operation", "content", "expect_sha256"],
      additionalProperties: false,
      properties: {
        path: { type: "string" },
        symbol: { type: "string", minLength: 1, maxLength: 500 },
        operation: {
          type: "string",
          enum: [
            "replace_body",
            "replace_declaration",
            "insert_before",
            "insert_after",
          ],
        },
        content: { type: "string", maxLength: 1_500_000 },
        expect_sha256: { type: "string", minLength: 8 },
        dry_run: { type: "boolean", default: false },
        force: { type: "boolean", default: false },
      },
    },
    run: async (args, ctx) => { await loadTs();
      const s = store(ctx.caps), path = normalizePath(String(args.path ?? ""));
      const { manifest: m, content: before } = await readSource(s, path);
      precondition(path, args.expect_sha256, m);
      const parsed = await parse(path, before),
        found = matches(parsed.symbols, String(args.symbol ?? ""));
      if (found.length !== 1) {
        throw new Error(
          found.length
            ? `symbol is ambiguous (${found.length} matches); use symbol id from fs_outline`
            : `symbol not found; run fs_outline`,
        );
      }
      const sym = found[0],
        replacement = String(args.content ?? ""),
        operation = String(args.operation),
        eol = before.includes("\r\n") ? "\r\n" : "\n";
      let start = sym.start, end = sym.end, inserted = replacement;
      if (operation === "replace_body") {
        if (
          sym.body_start === undefined || sym.body_end === undefined ||
          !sym.body_span
        ) throw new Error("selected symbol has no function body to replace");
        start = sym.body_start;
        end = sym.body_end;
        if (sym.body_span.kind === "block") {
          let bodyCode = replacement.trim();
          if (bodyCode.startsWith("{") && bodyCode.endsWith("}")) {
            bodyCode = bodyCode.slice(1, -1);
          }
          const outer = indentOf(before, start - 1);
          const oldBody = before.slice(start, end).split(/\r?\n/).find((line) =>
            line.trim()
          );
          const oldIndent = oldBody ? /^[ \t]*/.exec(oldBody)![0] : "";
          const unit =
            oldIndent.startsWith(outer) && oldIndent.length > outer.length
              ? oldIndent.slice(outer.length)
              : (before.includes("\t") ? "\t" : "  ");
          inserted = bodyCode
            ? `${eol}${
              indentPayload(bodyCode, outer + unit, eol)
            }${eol}${outer}`
            : "";
        }
      } else if (operation === "insert_before") {
        start = before.lastIndexOf("\n", sym.start - 1) + 1;
        end = start;
        inserted =
          indentPayload(replacement, indentOf(before, sym.start), eol) + eol;
      } else if (operation === "insert_after") {
        start = sym.end;
        end = start;
        const following = before.slice(start).startsWith("\r\n") ||
          before.slice(start).startsWith("\n");
        inserted = eol +
          indentPayload(replacement, indentOf(before, sym.start), eol) +
          (following ? "" : eol);
      }
      const after = before.slice(0, start) + inserted + before.slice(end);
      if (after === before) {
        return { path, changed: false, sha256: m.sha, diff: "" };
      }
      const diagnostics = await quickCheck(s, path, after);
      const errors = (diagnostics ?? []).filter((d) =>
        d.severity === "error" && (d.source === "syntax" || d.source === "json")
      );
      if (errors.length && args.force !== true) {
        const prior = (await quickCheck(s, path, before) ?? []).filter((d) =>
          d.severity === "error" &&
          (d.source === "syntax" || d.source === "json")
        );
        const baseline = new Map<string, number>();
        for (const d of prior) {
          const key = `${d.source}:${d.message}`;
          baseline.set(key, (baseline.get(key) ?? 0) + 1);
        }
        const introduced = errors.find((d) => {
          const key = `${d.source}:${d.message}`,
            count = baseline.get(key) ?? 0;
          if (count > 0) {
            baseline.set(key, count - 1);
            return false;
          }
          return true;
        });
        if (introduced) {
          throw new Error(
            `symbol edit would introduce syntax error at ${introduced.line}:${introduced.col}: ${introduced.message}; nothing written`,
          );
        }
      }
      const diff = lineDiff(before.split("\n"), after.split("\n"));
      if (args.dry_run === true) {
        return {
          path,
          changed: true,
          dry_run: true,
          operation,
          symbol_id: sym.id,
          diff: truncate(diff, 8_000),
          ...diagnosticFields(diagnostics, after),
        };
      }
      const { manifest: updated } = await putFile(s, path, utf8(after));
      return {
        path,
        changed: true,
        operation,
        symbol_id: sym.id,
        sha256: updated.sha,
        bytes: updated.bytes,
        lines: updated.lines,
        diff: truncate(diff, 8_000),
        ...diagnosticFields(diagnostics, after),
      };
    },
  },
];
