/** Workspace static checks — see toolbox/check/*.ts. */

// Static diagnostics for workspace projects, mirroring what the browser
// preview will do with the same files: Sucrase parses JS/TS/JSX exactly as the
// preview transpiles it, relative imports resolve with the preview's extension
// rules, and importable modules mirror the preview: JS/TS/CJS plus bundler
// asset modules (JSON default+named, CSS side-effect/default, SVG/MD/TXT
// text, binary assets as data URLs). A clean report therefore means the preview will at
// least load; runtime behaviour is covered by the live report (app_debug).

export interface Diagnostic {
  path: string;
  line: number;
  col: number;
  severity: "error" | "warning";
  source: "syntax" | "import" | "export" | "html" | "json" | "css" | "runtime" | "semantic";
  message: string;
}

export const JS_RE = /\.(m?js|jsx|tsx?|mts|cts|cjs)$/i;
export const RUN_RE = /\.(html?|m?js|cjs|jsx|tsx?|mts|cts)$/i;
export const EXTS = [".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".mts", ".json", ".css"];
const INDEX = ["js", "ts", "tsx", "jsx", "mjs", "cjs"];
/** Bundler asset modules the preview serves as JS (ui/workspace-preview.js). */
export const ASSET_RE = /\.(json|css|svg|md|markdown|txt|xml|csv|glsl|frag|vert|geom|comp|tesc|tese|hlsl|hlsli|fx|cg|cginc|wgsl|shader|png|jpe?g|gif|webp|ico|bmp|avif|woff2?|ttf|otf|mp3|wav|ogg|mp4|webm)$/i;
export const NODE_ONLY = new Set(["fs", "path", "os", "child_process", "net", "http", "https", "worker_threads", "cluster", "dgram", "tls", "readline", "zlib", "vm"]);

type Transform = "typescript" | "jsx" | "flow" | "imports" | "react-hot-loader" | "jest";
type Sucrase = { transform: (code: string, opts: { transforms: Transform[]; filePath?: string; production?: boolean }) => { code: string } };
let sucrase: Promise<Sucrase> | null = null;
const loadSucrase = (): Promise<Sucrase> => (sucrase ??= import("sucrase") as Promise<Sucrase>);

const transformsFor = (path: string): Transform[] => {
  const p = path.toLowerCase();
  const t: Transform[] = [];
  if (/\.(tsx?|mts|cts)$/.test(p)) t.push("typescript");
  if (/\.(tsx|jsx)$/.test(p)) t.push("jsx");
  return t;
};

/** Offset → 1-based line/col. */
export function position(text: string, offset: number): { line: number; col: number } {
  let line = 1, last = -1;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) { line++; last = i; }
  return { line, col: offset - last };
}

/** Parse one JS/TS source the way the preview transpiles it. `kind` overrides
 *  the extension (inline HTML scripts). */
export async function syntaxCheck(path: string, code: string, kind?: string, lineOffset = 0): Promise<Diagnostic[]> {
  const { transform } = await loadSucrase();
  try {
    transform(code, { transforms: transformsFor(kind ?? path), filePath: path, production: true });
    return [];
  } catch (e) {
    const err = e as Error & { loc?: { line: number; column: number } };
    const msg = String(err.message ?? err).replace(/^Error transforming [^:]*:\s*/, "").replace(/\s*\(\d+:\d+\)\s*$/, "");
    const line = (err.loc?.line ?? 1) + lineOffset;
    const col = (err.loc?.column ?? 0) + 1;
    return [{ path, line, col, severity: "error", source: "syntax", message: msg }];
  }
}

export function jsonCheck(path: string, text: string): Diagnostic[] {
  if (!text.trim()) return [{ path, line: 1, col: 1, severity: "error", source: "json", message: "empty JSON document" }];
  try { JSON.parse(text); return []; } catch (e) {
    const msg = String((e as Error).message);
    const at = msg.match(/position (\d+)/);
    const lc = msg.match(/line (\d+) column (\d+)/);
    const pos = lc ? { line: Number(lc[1]), col: Number(lc[2]) } : at ? position(text, Number(at[1])) : { line: 1, col: 1 };
    return [{ path, ...pos, severity: "error", source: "json", message: msg.replace(/\s*(in JSON )?at position \d+.*$/, "").replace(/\s*\(line \d+ column \d+\)/, "") }];
  }
}

/** Brace balance outside strings and comments — the CSS error that silently
 *  drops every rule after it. */
export function cssCheck(path: string, text: string, lineOffset = 0): Diagnostic[] {
  const stack: number[] = [];
  const out: Diagnostic[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); if (end < 0) { const p = position(text, i); out.push({ path, line: p.line + lineOffset, col: p.col, severity: "error", source: "css", message: "unterminated comment" }); break; } i = end + 1; continue; }
    if (ch === '"' || ch === "'") { let j = i + 1; while (j < text.length && text[j] !== ch && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1; i = j; continue; }
    if (ch === "{") stack.push(i);
    else if (ch === "}") {
      if (!stack.length) { const p = position(text, i); out.push({ path, line: p.line + lineOffset, col: p.col, severity: "error", source: "css", message: "unexpected } (no open block)" }); }
      else stack.pop();
    }
  }
  for (const at of stack.slice(0, 3)) { const p = position(text, at); out.push({ path, line: p.line + lineOffset, col: p.col, severity: "error", source: "css", message: "block opened here is never closed" }); }
  return out;
}

/** Blank out comments (keeping offsets and newlines) so regex scans of imports
 *  and exports never see commented-out code. */
export function stripComments(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const c = code[i], n = code[i + 1];
    if (c === "/" && n === "/") { while (i < code.length && code[i] !== "\n") { out += " "; i++; } continue; }
    if (c === "/" && n === "*") { const end = code.indexOf("*/", i + 2); const stop = end < 0 ? code.length : end + 2; for (; i < stop; i++) out += code[i] === "\n" ? "\n" : " "; continue; }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== c && !(c !== "`" && code[j] === "\n")) j += code[j] === "\\" ? 2 : 1;
      out += code.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += c; i++;
  }
  return out;
}

export interface ModuleShape { names: Set<string>; hasDefault: boolean; stars: string[]; opaque: boolean }

/** Exported names of a module, by declaration form. `opaque` means the export
 *  set cannot be known statically (CommonJS, destructured exports). */
export function exportsOf(code: string): ModuleShape {
  const src = stripComments(code);
  const names = new Set<string>();
  let hasDefault = false, opaque = false;
  const stars: string[] = [];
  for (const m of src.matchAll(/\bexport\s+(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/\bexport\s+(?:declare\s+)?(?:abstract\s+)?class\s+([\w$]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/\bexport\s+(?:declare\s+)?(?:const|let|var|enum|const\s+enum)\s+([\w$]+|[{[])/g)) {
    if (m[1] === "{" || m[1] === "[") opaque = true; else names.add(m[1]);
  }
  // Further declarators: export const a = 1, b = 2 — only at the top level of the statement.
  for (const m of src.matchAll(/\bexport\s+(?:const|let|var)\s+[^;\n]*?,\s*([\w$]+)\s*=/g)) names.add(m[1]);
  for (const m of src.matchAll(/\bexport\s+(?:declare\s+)?(?:type|interface|namespace|module)\s+([\w$]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/\bexport\s+default\b/g)) { hasDefault = true; void m; }
  for (const m of src.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const p = part.trim().replace(/^type\s+/, "");
      if (!p) continue;
      const as = p.split(/\s+as\s+/);
      const name = (as[1] ?? as[0]).trim().replace(/^["']|["']$/g, "");
      if (name === "default") hasDefault = true; else names.add(name);
    }
  }
  for (const m of src.matchAll(/\bexport\s*\*\s*as\s+([\w$]+)\s*from/g)) names.add(m[1]);
  for (const m of src.matchAll(/\bexport\s*\*\s*from\s*(["'])([^"'\n]+)\1/g)) stars.push(m[2]);
  if (/\bmodule\.exports\b|\bexports\.[\w$]+\s*=/.test(src)) opaque = true;
  return { names, hasDefault, stars, opaque };
}

export interface ImportRef {
  spec: string;
  offset: number;
  /** null: side-effect or dynamic import. */
  names: string[] | null;
  default: boolean;
  namespace: boolean;
  reexport: boolean;
}

export function importsOf(code: string): ImportRef[] {
  const src = stripComments(code);
  const out: ImportRef[] = [];
  const seen = new Set<number>();
  const clause = (body: string): Pick<ImportRef, "names" | "default" | "namespace"> => {
    const names: string[] = [];
    let def = false, ns = false;
    const braces = body.match(/\{([^}]*)\}/);
    if (braces) for (const part of braces[1].split(",")) {
      const p = part.trim();
      if (!p || /^type\s/.test(p)) continue;
      const name = p.split(/\s+as\s+/)[0].trim().replace(/^["']|["']$/g, "");
      if (name === "default") def = true; else names.push(name);
    }
    const rest = body.replace(/\{[^}]*\}/, "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const r of rest) { if (/^\*\s*as\s+/.test(r)) ns = true; else if (/^[\w$]+$/.test(r)) def = true; }
    return { names, default: def, namespace: ns };
  };
  for (const m of src.matchAll(/\bimport\s+(type\s+)?([\w$*{}\s,]+?)\s*from\s*(["'])([^"'\n]+)\3/g)) {
    const off = m.index! + m[0].lastIndexOf(m[3] + m[4]);
    seen.add(off);
    if (m[1]) continue; // `import type` is erased
    out.push({ spec: m[4], offset: off, ...clause(m[2]), reexport: false });
  }
  for (const m of src.matchAll(/\bexport\s+(type\s+)?(\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(["'])([^"'\n]+)\3/g)) {
    const off = m.index! + m[0].lastIndexOf(m[3] + m[4]);
    seen.add(off);
    if (m[1]) continue;
    const star = m[2].startsWith("*");
    out.push({ spec: m[4], offset: off, ...(star ? { names: null, default: false, namespace: true } : clause(m[2])), reexport: true });
  }
  for (const m of src.matchAll(/\bimport\s*(?:\(\s*)?(["'])([^"'\n]+)\1/g)) {
    const off = m.index! + m[0].lastIndexOf(m[1] + m[2]);
    if (seen.has(off)) continue;
    out.push({ spec: m[2], offset: off, names: null, default: false, namespace: false, reexport: false });
  }
  return out.sort((a, b) => a.offset - b.offset);
}

export const isUrl = (s: string) => /^[a-z][\w+.-]*:|^\/\//i.test(s);

/** Resolve a relative/absolute spec against `from`, as the preview does. */
export function resolvePath(spec: string, from: string): string | null {
  if (!spec || isUrl(spec) || spec.startsWith("#")) return null;
  try { return decodeURIComponent(new URL(spec.split(/[?#]/)[0], "https://ws.local/" + from.slice(0, from.lastIndexOf("/") + 1)).pathname.slice(1)); } catch { return null; }
}
export function findFile(p: string | null, has: (p: string) => boolean): string | null {
  if (p == null) return null;
  const base = p.replace(/\/$/, "");
  for (const c of [p, ...EXTS.map((x) => base + x), ...INDEX.map((x) => `${base}/index.${x}`)]) if (c && has(c)) return c;
  return null;
}

/** Entry point, chosen exactly as the preview chooses it. */
export function detectEntry(paths: string[], preferred?: string): string {
  const run = paths.filter((p) => RUN_RE.test(p));
  if (preferred && run.includes(preferred)) return preferred;
  const by = (re: RegExp) => run.filter((p) => re.test(p)).sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length)[0];
  return by(/(^|\/)index\.html?$/i) ?? by(/\.html?$/i) ?? by(/(^|\/)(main|index|app|vue-main)\.(m?js|jsx|tsx?)$/i) ?? "";
}

export function nearest(path: string, pool: string[]): string | null {
  const base = path.split("/").pop()!.replace(/\.\w+$/, "").toLowerCase();
  let best: string | null = null, score = 0;
  for (const p of pool) {
    const b = p.split("/").pop()!.replace(/\.\w+$/, "").toLowerCase();
    const s = b === base ? 1 : b.includes(base) || base.includes(b) ? 0.6 : 0;
    if (s > score || (s === score && s > 0 && best && p.length < best.length)) { best = p; score = s; }
  }
  return score > 0 ? best : null;
}

interface HtmlRef { attr: string; value: string; offset: number; tag: string; attrs: string }
export function htmlRefs(html: string): HtmlRef[] {
  const out: HtmlRef[] = [];
  const noComments = html.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "));
  for (const t of noComments.matchAll(/<(script|link|img|source|video|audio|track|embed|iframe|a)\b([^>]*)>/gi)) {
    for (const a of t[2].matchAll(/\b(src|href|poster)\s*=\s*(["'])([^"']*)\2/gi)) {
      out.push({ attrs: t[2], tag: t[1].toLowerCase(), attr: a[1].toLowerCase(), value: a[3], offset: t.index! + 1 + t[1].length + a.index! });
    }
  }
  return out;
}

/** Basic XML/SVG well-formedness: tag balance with positions. */
export function xmlCheck(path: string, text: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  const stack: { tag: string; line: number; col: number }[] = [];
  const re = /<!--([\s\S]*?)-->|<\?[^>]*\?>|<![^>]*>|<\/(\w[\w:.-]*)\s*>|<(\w[\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  for (const m of text.matchAll(re)) {
    const at = position(text, m.index!);
    if (m[2]) { // closing
      const open = stack.pop();
      if (!open) out.push({ path, ...at, severity: "error", source: "html", message: `closing </${m[2]}> with no open tag` });
      else if (open.tag !== m[2]) out.push({ path, ...at, severity: "error", source: "html", message: `closing </${m[2]}> does not match <${open.tag}> opened at ${open.line}:${open.col}` });
    } else if (m[3] && !m[5]) {
      stack.push({ tag: m[3], ...at });
    }
  }
  for (const open of stack.slice(0, 3))
    out.push({ path, line: open.line, col: open.col, severity: "error", source: "html", message: `<${open.tag}> is never closed` });
  return out;
}
