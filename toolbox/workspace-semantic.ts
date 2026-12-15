// Semantic symbol navigation over the caller's saved, tenant-scoped workspace.
import type ts from "typescript";
import { loadTs } from "./ts-lazy.ts";
import { store } from "./store.ts";
import { allManifests, readAll, workspaceSig } from "./files/store.ts";
import { contentId, normalizePath } from "./util.ts";
import type { ToolSpec } from "./types.ts";

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
export const semanticTools: ToolSpec[] = [{
  name: "fs_semantic", parallelizable: true, kind: "files", timeoutMs: 60000,
  description: "Resolve the JS/TS symbol at a 1-based line and column in the saved tenant workspace using TypeScript. Returns type, definitions, and binding-aware references with a workspace signature. Bounded to 120 source files and 2 MB; no external dependencies, runtime values, unsaved buffers, or edits. Results may be incomplete for unresolved modules and dynamic usage.",
  parameters: { type: "object", required: ["path", "line", "column"], additionalProperties: false, properties: {
    path: { type: "string", minLength: 1, maxLength: 500 }, line: { type: "integer", minimum: 1 }, column: { type: "integer", minimum: 1 },
  } },
  run: async (args, ctx) => {
    const ts = await loadTs();
    const path = normalizePath(String(args.path));
    if (!CODE.test(path)) throw new Error("semantic analysis supports JS/TS files only");
    const s = store(ctx.caps), manifests = await allManifests(s), sig = await workspaceSig(s, manifests);
    const sources = manifests.filter((m) => CODE.test(m.path) && !m.binary);
    if (sources.length > 120 || sources.reduce((n, m) => n + m.bytes, 0) > 2_000_000) throw new Error("semantic analysis requires at most 120 JS/TS files and 2 MB");
    const files = new Map<string, string>();
    for (const m of sources) {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      const bytes = await readAll(s, m);
      if (bytes.length !== m.bytes || await contentId(bytes) !== m.sha) throw new Error("workspace changed during semantic snapshot; retry");
      try { files.set('/' + m.path, new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw new Error(`invalid UTF-8 source: ${m.path}`); }
    }
    if (sig !== await workspaceSig(s)) throw new Error("workspace changed during semantic snapshot; retry");
    const key = '/' + path, source = files.get(key);
    if (source === undefined) throw new Error("source file not found or binary");
    const syntax = ts.createSourceFile(key, source, ts.ScriptTarget.Latest, true);
    const line = Number(args.line), col = Number(args.column), lines = syntax.getLineStarts();
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(col) || line < 1 || line > lines.length || col < 1) throw new Error("line or column outside file");
    const start = lines[line - 1], end = line < lines.length ? lines[line] : source.length;
    const position = start + col - 1;
    if (position >= end || position >= source.length || source[position] === '\n' || source[position] === '\r') throw new Error("line or column outside file");
    const options: ts.CompilerOptions = { allowJs: true, checkJs: true, noLib: true, noEmit: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve };
    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...files.keys()], getScriptVersion: () => '1',
      getScriptSnapshot: (name) => { const v = files.get(name); return v === undefined ? undefined : ts.ScriptSnapshot.fromString(v); },
      getCurrentDirectory: () => '/', getCompilationSettings: () => options, getDefaultLibFileName: () => '/lib.d.ts',
      fileExists: (name) => files.has(name), readFile: (name) => files.get(name), readDirectory: () => [], directoryExists: () => true, getDirectories: () => [],
    };
    const service = ts.createLanguageService(host);
    try {
      const parsed = new Map<string, ts.SourceFile>();
      const location = (filename: string, span: ts.TextSpan) => {
        const text = files.get(filename); if (text === undefined) return null;
        let sf = parsed.get(filename);
        if (!sf) { sf = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest); parsed.set(filename, sf); }
        const at = sf.getLineAndCharacterOfPosition(span.start);
        return { path: filename.slice(1), line: at.line + 1, column: at.character + 1, length: span.length };
      };
      const info = service.getQuickInfoAtPosition(key, position);
      const definitions = (service.getDefinitionAtPosition(key, position) ?? []).map((d) => location(d.fileName, d.textSpan)).filter(Boolean);
      const allRefs = service.getReferencesAtPosition(key, position) ?? [];
      const refs = allRefs.slice(0, 200).map((r) => ({ ...location(r.fileName, r.textSpan), write: r.isWriteAccess })).filter((r) => r.path);
      if (sig !== await workspaceSig(s)) throw new Error("workspace changed during semantic analysis; retry");
      return { path, line, column: col, workspace_sig: sig, files_indexed: sources.length, type: info ? ts.displayPartsToString(info.displayParts).slice(0, 1000) : null, definitions, references: refs, references_truncated: allRefs.length > 200, limitation: "Saved JS/TS sources only; no external packages, standard libraries, unsaved buffers or runtime execution. Unresolved imports and dynamic references may be missed." };
    } finally { service.dispose(); }
  },
}];
