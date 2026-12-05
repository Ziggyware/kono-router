import { EXTS, JS_RE, NODE_ONLY, cssCheck, detectEntry, exportsOf, findFile, htmlRefs, importsOf, isUrl, jsonCheck, nearest, position, resolvePath, stripComments, syntaxCheck } from "./syntax.ts";
import type { Diagnostic, ModuleShape } from "./syntax.ts";

export interface CheckResult {
  entry: string;
  files_checked: number;
  diagnostics: Diagnostic[];
  packages: string[];
  /** Present when the semantic pass was requested. */
  semantic?: { ms: number; skipped?: string };
}

/** Check a whole project. `files` maps path → text (binary files map to null). */
export async function checkProject(files: Map<string, string | null>, opts: { entry?: string; only?: (p: string) => boolean; semantic?: boolean } = {}): Promise<CheckResult> {
  const has = (p: string) => files.has(p);
  const paths = [...files.keys()];
  const diags: Diagnostic[] = [];
  const packages = new Set<string>();
  const shapes = new Map<string, ModuleShape>();
  const shape = (p: string): ModuleShape => {
    let s = shapes.get(p);
    if (!s) { s = exportsOf(files.get(p) ?? ""); shapes.set(p, s); }
    return s;
  };
  // Names reachable through `export *`, depth-limited; null when unknowable.
  const exported = (p: string, seen = new Set<string>()): { names: Set<string>; hasDefault: boolean } | null => {
    if (seen.has(p)) return { names: new Set(), hasDefault: false };
    seen.add(p);
    if (files.get(p) == null) return null; // not loaded (or binary): unknowable here
    const s = shape(p);
    if (s.opaque) return null;
    const names = new Set(s.names);
    for (const star of s.stars) {
      const hit = findFile(resolvePath(star, p), has);
      if (!hit || !JS_RE.test(hit)) return null;
      const sub = exported(hit, seen);
      if (!sub) return null;
      for (const n of sub.names) names.add(n);
    }
    return { names, hasDefault: s.hasDefault };
  };

  const checkImports = (path: string, code: string, base: number, lineOffset: number) => {
    for (const ref of importsOf(code)) {
      const at = position(code, ref.offset);
      const loc = { path, line: at.line + lineOffset, col: at.col + (at.line === 1 ? base : 0) };
      const spec = ref.spec;
      if (/^\.{0,2}\//.test(spec)) {
        const target = findFile(resolvePath(spec, path), has);
        if (!target) {
          const want = resolvePath(spec, path) ?? spec;
          const alt = nearest(want, paths.filter((p) => JS_RE.test(p)));
          diags.push({ ...loc, severity: "error", source: "import", message: `cannot resolve '${spec}' (looked for ${want}${/\.\w+$/.test(want) ? "" : ", with " + EXTS.join(" ") + " and /index.*"})${alt ? `; did you mean '${alt}'?` : ""}` });
          continue;
        }
        if (!JS_RE.test(target)) {
          diags.push({ ...loc, severity: "error", source: "import", message: `'${spec}' is ${target}, which is not a JS/TS module: the preview only imports modules — link stylesheets from HTML and fetch() data files` });
          continue;
        }
        if (ref.names === null && !ref.default) continue;
        const ex = exported(target);
        if (!ex) continue;
        const missing = (ref.names ?? []).filter((n) => !ex.names.has(n));
        const list = [...ex.names].slice(0, 12).join(", ") + (ex.hasDefault ? (ex.names.size ? ", " : "") + "default" : "");
        if (missing.length) diags.push({ ...loc, severity: "error", source: "export", message: `${target} does not export ${missing.map((n) => `'${n}'`).join(", ")}${list ? ` (it exports: ${list})` : " (it has no exports)"}` });
        if (ref.default && !ex.hasDefault) diags.push({ ...loc, severity: "error", source: "export", message: `${target} has no default export${list ? ` (it exports: ${list}) — use import { … }` : ""}` });
      } else if (!isUrl(spec)) {
        const bare = spec.replace(/^node:/, "");
        if (spec.startsWith("node:") || NODE_ONLY.has(bare.split("/")[0])) {
          diags.push({ ...loc, severity: "error", source: "import", message: `'${spec}' is a Node built-in; it does not exist in the browser preview` });
          continue;
        }
        packages.add(spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);
      }
    }
  };

  let checked = 0;
  for (const [path, content] of files) {
    if (content === null || (opts.only && !opts.only(path))) continue;
    if (/(^|\/)\.gitkeep$/.test(path)) continue;
    const lower = path.toLowerCase();
    if (JS_RE.test(lower)) {
      checked++;
      diags.push(...await syntaxCheck(path, content));
      checkImports(path, content, 0, 0);
    } else if (lower.endsWith(".json")) {
      checked++;
      diags.push(...jsonCheck(path, content));
    } else if (lower.endsWith(".css")) {
      checked++;
      diags.push(...cssCheck(path, content));
      for (const m of stripComments(content).matchAll(/@import\s+(?:url\()?\s*["']?([^"')\s;]+)|url\(\s*["']?([^"')]+?)["']?\s*\)/gi)) {
        const ref = m[1] ?? m[2];
        if (!ref || isUrl(ref) || ref.startsWith("#")) continue;
        if (!findFile(resolvePath(ref, path), has)) { const p = position(content, m.index!); diags.push({ path, ...p, severity: "warning", source: "css", message: `'${ref}' does not exist in the workspace` }); }
      }
    } else if (/\.html?$/.test(lower)) {
      checked++;
      for (const r of htmlRefs(content)) {
        const v = r.value.trim();
        if (!v || isUrl(v) || v.startsWith("#") || /^(mailto|tel|javascript|data|blob):/i.test(v) || /\{\{|\$\{/.test(v)) continue;
        if ((r.tag === "a" || r.tag === "iframe") && !/\.html?$/i.test(v.split(/[?#]/)[0])) continue;
        if (findFile(resolvePath(v, path), has)) continue;
        const p = position(content, r.offset);
        const sev = r.tag === "script" || r.tag === "img" || (r.tag === "link" && /stylesheet/i.test(r.attrs)) ? "error" : "warning";
        const alt = nearest(resolvePath(v, path) ?? v, paths);
        diags.push({ path, ...p, severity: sev, source: "html", message: `<${r.tag} ${r.attr}="${v}"> points at a file that does not exist${alt ? `; did you mean '${alt}'?` : ""}` });
      }
      for (const s of content.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        const attrs = s[1];
        if (/\bsrc\s*=/.test(attrs)) continue;
        const type = (attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1] ?? "").toLowerCase();
        const bodyAt = s.index! + s[0].indexOf(">") + 1;
        const start = position(content, bodyAt);
        const body = s[2];
        if (type === "importmap" || type === "application/json" || type.endsWith("+json")) {
          for (const d of jsonCheck(path, body)) diags.push({ ...d, line: d.line + start.line - 1 });
          continue;
        }
        const kind = /tsx/.test(type) ? "x.tsx" : /typescript/.test(type) ? "x.ts" : /jsx|babel/.test(type) ? "x.jsx" : !type || /module|javascript|ecmascript/.test(type) ? "x.js" : null;
        if (!kind || !body.trim()) continue;
        diags.push(...await syntaxCheck(path, body, kind, start.line - 1));
        if (type === "module") checkImports(path, body, 0, start.line - 1);
      }
      for (const s of content.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
        const start = position(content, s.index! + s[0].indexOf(">") + 1);
        diags.push(...cssCheck(path, s[1], start.line - 1));
      }
    }
  }
  let semantic: CheckResult["semantic"];
  if (opts.semantic) {
    // Files that do not parse are reported above; the type checker would only echo them.
    const broken = new Set(diags.filter((d) => d.source === "syntax").map((d) => d.path));
    const { semanticCheck } = await import("../semantic.ts");
    const r = await semanticCheck(files, { skip: broken });
    semantic = { ms: r.ms, ...(r.skipped ? { skipped: r.skipped } : {}) };
    diags.push(...r.diagnostics.filter((d) => !opts.only || opts.only(d.path)));
  }
  diags.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) || a.path.localeCompare(b.path) || a.line - b.line);
  return { entry: detectEntry(paths, opts.entry), files_checked: checked, diagnostics: diags, packages: [...packages].sort(), ...(semantic ? { semantic } : {}) };
}

/** Lines around `line`, numbered, for error reports. */
export function excerpt(text: string, line: number, radius = 2): string {
  const lines = text.split("\n");
  const from = Math.max(1, line - radius), to = Math.min(lines.length, line + radius);
  const w = String(to).length;
  const out: string[] = [];
  for (let n = from; n <= to; n++) out.push(`${n === line ? ">" : " "}${String(n).padStart(w)}| ${lines[n - 1].length > 200 ? lines[n - 1].slice(0, 199) + "…" : lines[n - 1]}`);
  return out.join("\n");
}
