import { ASSET_RE, EXTS, JS_RE, NODE_ONLY, cssCheck, detectEntry, exportsOf, findFile, htmlRefs, importsOf, isUrl, jsonCheck, nearest, position, resolvePath, stripComments, syntaxCheck, xmlCheck } from "./syntax.ts";
import { SHADER_RE, embeddedShaderChecks, shaderCheck } from "./shader.ts";
import type { Diagnostic, ModuleShape } from "./syntax.ts";

export interface CheckResult {
  entry: string;
  files_checked: number;
  /** Text files no checker covers (e.g. .py/.cs/.vue): named, never silently passed. */
  unchecked: string[];
  diagnostics: Diagnostic[];
  packages: string[];
  /** Present when the semantic pass was requested. */
  semantic?: { ms: number; skipped?: string };
}

/** Check a whole project. `files` maps path → text (binary files map to null). */
const THREE_IMPORT = /\b(?:from|import)\s*\(?\s*["'](?:three|@react-three\/[\w-]+)(?:\/[^"']*)?["']|https?:\/\/[^"'\s]*\/(?:three@|@react-three\/|three\.(?:module|min)\.js|three\/build)[^"'\s]*|["']three["']\s*:\s*["']/;
/** three.js is not used in generated projects: it adds a CDN dependency that fails in the sandbox
 *  (esm.sh 404s) and hides the handedness/depth conventions raw WebGL2 makes explicit. */
export function threeCheck(path: string, content: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  content.split("\n").forEach((text, i) => {
    if (THREE_IMPORT.test(text)) out.push({ path, line: i + 1, col: 1, severity: "warning", source: "import", message: "three.js is not used here: write raw WebGL2 with GLSL ES 3.00 (own mat4 helpers, explicit handedness and depth convention) instead of importing three / @react-three/*" });
  });
  return out.slice(0, 3);
}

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
          if (ASSET_RE.test(target)) {
            // Bundler asset module: default export always; JSON also
            // exports its top-level keys by name.
            if (target.toLowerCase().endsWith(".json") && ref.names?.length) {
              try {
                const data = JSON.parse(files.get(target) ?? "null") as Record<string, unknown> | null;
                const keys = data && typeof data === "object" && !Array.isArray(data) ? Object.keys(data) : [];
                const missing = ref.names.filter((n) => !keys.includes(n));
                if (missing.length) diags.push({ ...loc, severity: "error", source: "export", message: `${target} has no top-level key ${missing.map((n) => `'${n}'`).join(", ")} (keys: ${keys.slice(0, 12).join(", ") || "none"})` });
              } catch { /* jsonCheck reports the parse error on the file itself */ }
            } else if (ref.names?.length) {
              diags.push({ ...loc, severity: "error", source: "export", message: `'${spec}' (${target}) only has a default export in the preview — use a default or side-effect import` });
            }
            continue;
          }
          diags.push({ ...loc, severity: "error", source: "import", message: `'${spec}' is ${target}, which the preview cannot import as a module (JS/TS/CJS, JSON, CSS, SVG/MD/TXT and binary assets are importable)` });
          continue;
        }
        if (ref.names === null && !ref.default) continue;
        const ex = exported(target);
        if (!ex) continue;
        const missing = (ref.names ?? []).filter((n) => !ex.names.has(n));
        const list = [...ex.names].slice(0, 12).join(", ") + (ex.hasDefault ? (ex.names.size ? ", " : "") + "default" : "");
        if (missing.length) diags.push({ ...loc, severity: "error", source: "export", message: `${target} does not export ${missing.map((n) => `'${n}'`).join(", ")}${list ? ` (it exports: ${list})` : " (it has no exports)"}` });
        if (ref.default && !ex.hasDefault) diags.push({ ...loc, severity: "error", source: "export", message: `${target} has no default export${list ? ` (it exports: ${list}) — use import { … }` : ""}` });
      } else if (spec.startsWith("node:") || !isUrl(spec)) {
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
  const unchecked: string[] = [];
  for (const [path, content] of files) {
    if (content === null || (opts.only && !opts.only(path))) continue;
    if (/(^|\/)\.gitkeep$/.test(path)) continue;
    const lower = path.toLowerCase();
    if (JS_RE.test(lower)) {
      checked++;
      diags.push(...await syntaxCheck(path, content));
      diags.push(...embeddedShaderChecks(path, content));
      diags.push(...threeCheck(path, content));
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
      diags.push(...threeCheck(path, content));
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
        if (/x-shader|glsl|hlsl|wgsl/.test(type)) {
          diags.push(...shaderCheck(path, body, start.line - 1, /hlsl/.test(type) ? "hlsl" : /wgsl/.test(type) ? "wgsl" : "glsl", true));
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
    } else if (SHADER_RE.test(lower)) {
      checked++;
      diags.push(...shaderCheck(path, content));
    } else if (/\.(svg|xml)$/.test(lower)) {
      checked++;
      diags.push(...xmlCheck(path, content));
    } else if (/\.(md|markdown)$/.test(lower)) {
      checked++;
      for (const m of content.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const ref = m[1];
        if (!ref || isUrl(ref) || ref.startsWith("#") || ref.startsWith("mailto:")) continue;
        if (!findFile(resolvePath(ref.split("#")[0], path), has)) {
          const p = position(content, m.index!);
          diags.push({ path, ...p, severity: "warning", source: "html", message: `link '${ref}' does not exist in the workspace` });
        }
      }
    } else if (/\.(vue|svelte)$/.test(lower)) {
      // SFCs are not compiled by the preview (use the Vue runtime
      // template / plain JS); still syntax-check the script block
      // and name the file unchecked so nothing silently passes.
      const script = content.match(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/i);
      if (script) {
        checked++;
        const kind = /lang\s*=\s*["']ts["']/.test(script[1]) ? "x.ts" : "x.js";
        const start = position(content, content.indexOf(script[2]));
        diags.push(...await syntaxCheck(path, script[2], kind, start.line - 1));
      }
      unchecked.push(`${path} (SFC template not compiled by preview)`);
    } else if (/\.[a-z0-9]+$/i.test(lower)) {
      unchecked.push(path);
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
  return { entry: detectEntry(paths, opts.entry), files_checked: checked, unchecked, diagnostics: diags, packages: [...packages].sort(), ...(semantic ? { semantic } : {}) };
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
