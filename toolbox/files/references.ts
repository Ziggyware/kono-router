/**
 * File-reference awareness: extract references between workspace files
 * (imports, HTML src/href, CSS url/@import, Markdown links, JSON/config
 * path values, Python relative modules, Dockerfile COPY …), resolve them
 * against the workspace, and rewrite them when a file is renamed/moved
 * or when a newly introduced file satisfies a previously broken
 * reference. Pure planning functions + thin store orchestration.
 *
 * Rewrite rules preserve the author's style: root-relative stays
 * root-relative, "./" prefixes stay, extensionless and directory/index
 * forms stay, TypeScript's "./util.js" -> util.ts mapping stays ".js",
 * and ?query/#fragment suffixes ride along.
 */
import { allManifests, putFile, readAll } from "./store.ts";
import type { Manifest } from "./store.ts";
import type { store } from "../store.ts";
import { text } from "../util.ts";

export interface FileRef {
  spec: string;
  start: number;
  end: number;
  kind: string;
}
export interface RefChange { from: string; to: string; kind: string; line: number; reason: string }
export interface RefUpdate { path: string; text: string; changes: RefChange[] }
export interface ResolvedRef extends FileRef {
  from: string;
  target: string | null;
  candidate: string;
  exists: boolean;
}

const EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css", ".html", ".py"];
const INDEX = ["index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs", "index.html", "index.py", "__init__.py"];
const JS_LIKE = /\.(?:[cm]?[jt]sx?|mts|cts|vue|svelte|astro)$/i;
const HTML_LIKE = /\.(?:html?|xhtml|vue|svelte|astro|xml|svg)$/i;
const CSS_LIKE = /\.(?:css|scss|sass|less)$/i;
const MD_LIKE = /\.(?:md|mdx|markdown)$/i;
const JSON_LIKE = /\.(?:json|jsonc|json5)$/i;
const CONF_LIKE = /\.(?:ya?ml|toml|ini|env|properties|conf|cfg)$/i;
/** Generated/vendored files are never rewritten as referrers. */
const SKIP_REFERRER = /(?:^|\/)(?:node_modules|\.git|dist|build)\/|\.min\.(?:js|css)$|(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|deno\.lock)$/i;

const isExternal = (spec: string): boolean =>
  !spec || spec.startsWith("#") || spec.startsWith("//") || /^[a-z][\w+.-]*:/i.test(spec) || spec.includes("${");

/** Extract file references with exact spans (spec text only, no quotes). */
export function extractReferences(path: string, body: string): FileRef[] {
  const out: FileRef[] = [];
  const seen = new Set<string>();
  const add = (spec: string, start: number, kind: string) => {
    if (isExternal(spec)) return;
    const key = `${start}:${start + spec.length}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ spec, start, end: start + spec.length, kind });
  };
  const scan = (re: RegExp, kind: string, group = 2) => {
    for (const m of body.matchAll(re)) {
      const spec = m[group];
      if (!spec) continue;
      // Locate the spec inside the match, after the opening quote/space.
      const at = m[0].lastIndexOf(spec);
      if (at >= 0) add(spec, m.index! + at, kind);
    }
  };

  if (JS_LIKE.test(path) || HTML_LIKE.test(path)) {
    scan(/\b(?:import|export)\b[^'";\n]*?\bfrom\s*(["'])([^"'\n]+)\1/g, "import");
    scan(/\bimport\s*\(\s*(["'`])([^"'`\n]+)\1\s*\)/g, "dynamic-import");
    scan(/\bimport\s+(["'])([^"'\n]+)\1/g, "import");
    scan(/\brequire\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g, "require");
    scan(/\bnew\s+URL\s*\(\s*(["'])([^"'\n]+)\1\s*,\s*import\.meta\.url\s*\)/g, "asset-url");
    scan(/\bnew\s+(?:Worker|SharedWorker)\s*\(\s*(["'])([^"'\n]+)\1/g, "worker");
  }
  if (HTML_LIKE.test(path) || MD_LIKE.test(path)) {
    scan(/\b(?:src|href|poster|action|data-src|background|xlink:href)\s*=\s*(["'])([^"'\n]+)\1/gi, "html-attr");
    for (const m of body.matchAll(/\bsrcset\s*=\s*(["'])([^"']+)\1/gi)) {
      const base = m.index! + m[0].indexOf(m[2]);
      for (const part of m[2].matchAll(/([^\s,]+)(?:\s+[\d.]+[wx])?/g)) {
        if (part[1]) add(part[1], base + part.index!, "srcset");
      }
    }
  }
  if (CSS_LIKE.test(path) || HTML_LIKE.test(path)) {
    scan(/url\(\s*(["'])([^"'\n]+)\1\s*\)/gi, "css-url");
    scan(/url\(\s*([^"'\s)]+)\s*\)/gi, "css-url", 1);
    scan(/@import\s+(["'])([^"'\n]+)\1/gi, "css-import");
  }
  if (MD_LIKE.test(path)) {
    for (const m of body.matchAll(/!?\[[^\]]*\]\(\s*<?([^\s)>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g)) {
      add(m[1], m.index! + m[0].indexOf(m[1]), "markdown-link");
    }
    for (const m of body.matchAll(/^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?/gm)) {
      add(m[1], m.index! + m[0].indexOf(m[1]), "markdown-ref");
    }
  }
  if (JSON_LIKE.test(path)) {
    // Quoted path-like values ("./x.js", "src/y.css", "/img/a.png", "../z").
    scan(/:\s*(["'])((?:\.{1,2}\/|\/)[^"'\n]+)\1/g, "json-path");
    scan(/:\s*(["'])([\w@][\w@./-]*\.[A-Za-z0-9]{1,10})\1/g, "json-path");
    scan(/\[\s*(["'])((?:\.{1,2}\/|\/)[^"'\n]+)\1/g, "json-path");
  }
  if (CONF_LIKE.test(path)) {
    scan(/[:=]\s*(["'])((?:\.{1,2}\/|\/)[^"'\n]+)\1/g, "config-path");
    scan(/[:=]\s*((?:\.{1,2}\/)[\w@./-]+)/g, "config-path", 1);
  }
  if (/\.py$/i.test(path)) {
    scan(/\bopen\s*\(\s*(["'])([^"'\n]+)\1/g, "python-open");
    scan(/\bPath\s*\(\s*(["'])([^"'\n]+)\1/g, "python-path");
    // Relative module imports: from .util import x / from ..pkg.mod import y
    for (const m of body.matchAll(/^[ \t]*from\s+(\.+)([\w.]*)\s+import\b/gm)) {
      const spec = m[1] + m[2];
      add(spec, m.index! + m[0].indexOf(spec), "python-module");
    }
  }
  if (/(?:^|\/)Dockerfile(?:\..*)?$/i.test(path)) {
    for (const m of body.matchAll(/^[ \t]*(?:COPY|ADD)[ \t]+(?:--\S+[ \t]+)*(\S+)[ \t]+\S+/gim)) {
      if (!m[1].startsWith("--")) add(m[1], m.index! + m[0].indexOf(m[1]), "docker-copy");
    }
  }
  if (/(?:^|\/)(?:Makefile|.*\.mk)$/i.test(path)) {
    scan(/^include\s+(\S+)/gm, "make-include", 1);
  }
  return out.sort((a, b) => a.start - b.start);
}

const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const stemOf = (p: string): string => baseOf(p).replace(/\.[^.]+$/, "");
function joinNorm(dir: string, rel: string): string | null {
  const parts = dir ? dir.split("/") : [];
  for (const seg of rel.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}
const decodeSpec = (s: string): string => {
  try { return decodeURIComponent(s); } catch { return s; }
};

interface Resolution {
  target: string | null;
  candidate: string;
  form: "exact" | "extensionless" | "index" | "ts-js" | "package" | "python-module";
  suffix: string;
  rootRelative: boolean;
}

/** Resolve one reference against the known file set (pre-move paths). */
export function resolveReference(fromPath: string, ref: FileRef, known: ReadonlySet<string>): Resolution {
  const raw = ref.spec;
  if (ref.kind === "python-module") {
    const dots = raw.match(/^\.+/)![0].length;
    let dir = dirOf(fromPath);
    for (let i = 1; i < dots; i++) dir = dirOf(dir);
    const mod = raw.slice(dots).replace(/\./g, "/");
    const candidate = joinNorm(dir, mod) ?? mod;
    for (const c of [`${candidate}.py`, `${candidate}/__init__.py`, candidate]) {
      if (known.has(c)) return { target: c, candidate, form: "python-module", suffix: "", rootRelative: false };
    }
    return { target: null, candidate, form: "python-module", suffix: "", rootRelative: false };
  }
  const cut = raw.search(/[?#]/);
  const suffix = cut >= 0 ? raw.slice(cut) : "";
  const spec = decodeSpec(cut >= 0 ? raw.slice(0, cut) : raw);
  const rootRelative = spec.startsWith("/");
  let candidate: string | null;
  if (rootRelative) candidate = joinNorm("", spec.slice(1));
  else if (/^\.{1,2}\//.test(spec)) candidate = joinNorm(dirOf(fromPath), spec);
  else {
    // Bare specifier: HTML/CSS/Markdown/JSON mean "relative to here";
    // JS imports mean a package unless it names a workspace file.
    const rel = joinNorm(dirOf(fromPath), spec);
    const root = joinNorm("", spec);
    const jsBare = ["import", "dynamic-import", "require", "worker", "asset-url"].includes(ref.kind);
    if (rel && known.has(rel)) candidate = rel;
    else if (root && known.has(root)) candidate = root;
    else if (jsBare) return { target: null, candidate: rel ?? spec, form: "package", suffix, rootRelative };
    else candidate = rel;
  }
  if (candidate === null) return { target: null, candidate: spec, form: "exact", suffix, rootRelative };
  const base = candidate.replace(/\/$/, "");
  if (known.has(candidate)) return { target: candidate, candidate, form: "exact", suffix, rootRelative };
  // TypeScript ESM: "./util.js" names util.ts on disk.
  const tsSwap = base.replace(/\.(m|c)?js$/i, (_m, p) => `.${p ?? ""}ts`).replace(/\.jsx$/i, ".tsx");
  if (tsSwap !== base && known.has(tsSwap)) {
    return { target: tsSwap, candidate, form: "ts-js", suffix, rootRelative };
  }
  if (!/\.[A-Za-z0-9]{1,10}$/.test(baseOf(base))) {
    for (const ext of EXTS) {
      if (known.has(base + ext)) return { target: base + ext, candidate, form: "extensionless", suffix, rootRelative };
    }
  }
  for (const idx of INDEX) {
    if (known.has(`${base}/${idx}`)) return { target: `${base}/${idx}`, candidate, form: "index", suffix, rootRelative };
  }
  return { target: null, candidate, form: "exact", suffix, rootRelative };
}

function relativeSpec(fromDir: string, target: string): string {
  const from = fromDir ? fromDir.split("/") : [];
  const to = target.split("/");
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...Array(from.length - i).fill(".."), ...to.slice(i)].join("/");
}

/** Render targetNew as a spec in the same style as the original reference. */
function makeSpec(fileNewPath: string, targetNew: string, ref: FileRef, res: Resolution): string {
  if (res.form === "python-module") {
    const dots = ref.spec.match(/^\.+/)![0];
    const mod = targetNew.replace(/\/__init__\.py$/i, "").replace(/\.py$/i, "");
    const rel = relativeSpec(dirOf(fileNewPath), mod);
    const segs = rel.split("/").filter((s) => s !== "..");
    const ups = rel.split("/").filter((s) => s === "..").length;
    return ".".repeat(ups + 1) + segs.join(".");
  }
  let shown = targetNew;
  if (res.form === "extensionless") shown = shown.replace(/\.[^.]+$/, "");
  else if (res.form === "index") shown = shown.replace(/\/(?:index\.[^.]+|__init__\.py)$/i, "") || ".";
  else if (res.form === "ts-js") shown = shown.replace(/\.(m|c)?ts$/i, (_m, p) => `.${p ?? ""}js`).replace(/\.tsx$/i, ".jsx");
  let spec: string;
  if (res.rootRelative) spec = "/" + shown;
  else {
    spec = relativeSpec(dirOf(fileNewPath), shown);
    // JS module specifiers must stay relative ("./x"), never bare ("x"
    // would resolve as a package); other kinds keep the author's style.
    const jsKind = ["import", "dynamic-import", "require", "worker", "asset-url"].includes(ref.kind);
    if (!spec.startsWith("..") && (ref.spec.startsWith("./") || jsKind)) spec = "./" + spec;
    if (res.form === "index" && ref.spec.endsWith("/") && !spec.endsWith("/")) spec += "/";
  }
  if (ref.spec.includes("%20")) spec = spec.replace(/ /g, "%20");
  return spec + res.suffix;
}

function applyChanges(body: string, edits: Array<{ ref: FileRef; to: string; reason: string }>): { text: string; changes: RefChange[] } {
  let text = body;
  const changes: RefChange[] = [];
  for (const e of [...edits].sort((a, b) => b.ref.start - a.ref.start)) {
    text = text.slice(0, e.ref.start) + e.to + text.slice(e.ref.end);
    changes.push({
      from: e.ref.spec, to: e.to, kind: e.ref.kind, reason: e.reason,
      line: body.slice(0, e.ref.start).split("\n").length,
    });
  }
  return { text, changes: changes.reverse() };
}

export interface WorkspaceText { path: string; text: string }

/**
 * Plan reference rewrites for a rename/move (file or whole directory).
 * Covers references TO moved files from anywhere, and references FROM
 * moved files to unmoved files (relative specs must be recomputed when
 * the referrer changes directory). Broken references whose basename
 * unambiguously matches a moved file are repaired to its new home.
 */
export function planRenameReferences(
  files: WorkspaceText[],
  moves: ReadonlyMap<string, string>,
  knownPaths: ReadonlySet<string>,
): RefUpdate[] {
  const updates: RefUpdate[] = [];
  for (const file of files) {
    if (SKIP_REFERRER.test(file.path)) continue;
    const fileNew = moves.get(file.path) ?? file.path;
    const edits: Array<{ ref: FileRef; to: string; reason: string }> = [];
    for (const ref of extractReferences(file.path, file.text)) {
      const res = resolveReference(file.path, ref, knownPaths);
      let targetOld = res.target;
      let reason = "renamed";
      if (!targetOld && res.form !== "package") {
        const matches = [...moves.keys()].filter((old) =>
          baseOf(old) === baseOf(res.candidate) ||
          (!/\.[^.]+$/.test(baseOf(res.candidate)) && stemOf(old) === stemOf(res.candidate) && EXTS.some((e) => old.endsWith(e)))
        );
        if (matches.length === 1) { targetOld = matches[0]; reason = "broken-reference"; }
      }
      if (!targetOld) continue;
      const targetNew = moves.get(targetOld) ?? targetOld;
      if (targetNew === targetOld && dirOf(fileNew) === dirOf(file.path) && reason === "renamed") continue;
      const to = makeSpec(fileNew, targetNew, ref, res);
      if (to !== ref.spec) edits.push({ ref, to, reason: targetNew !== targetOld ? reason : "referrer-moved" });
    }
    if (edits.length) updates.push({ path: fileNew, ...applyChanges(file.text, edits) });
  }
  return updates;
}

/**
 * Plan repairs when a new file is introduced: previously broken
 * references that unambiguously name it (same basename, or same stem
 * for extensionless code imports) are repointed at its real location.
 * Ambiguous matches (another file already shares the basename) are
 * reported, never guessed.
 */
export function planNewFileReferences(
  files: WorkspaceText[],
  newPath: string,
  knownPaths: ReadonlySet<string>,
): { updates: RefUpdate[]; ambiguous: Array<{ path: string; spec: string }> } {
  const updates: RefUpdate[] = [];
  const ambiguous: Array<{ path: string; spec: string }> = [];
  const sameBase = [...knownPaths].filter((p) => p !== newPath && baseOf(p) === baseOf(newPath));
  for (const file of files) {
    if (file.path === newPath || SKIP_REFERRER.test(file.path)) continue;
    const edits: Array<{ ref: FileRef; to: string; reason: string }> = [];
    for (const ref of extractReferences(file.path, file.text)) {
      const res = resolveReference(file.path, ref, knownPaths);
      if (res.target || res.form === "package" || res.form === "python-module") continue;
      const candBase = baseOf(res.candidate);
      const exact = candBase === baseOf(newPath);
      const stem = !/\.[^.]+$/.test(candBase) && stemOf(res.candidate) === stemOf(newPath) &&
        EXTS.some((e) => newPath.endsWith(e));
      if (!exact && !stem) continue;
      if (sameBase.length) { ambiguous.push({ path: file.path, spec: ref.spec }); continue; }
      const form = stem && !exact ? "extensionless" as const : res.form;
      const to = makeSpec(file.path, newPath, ref, { ...res, form });
      if (to !== ref.spec) edits.push({ ref, to, reason: "new-file" });
    }
    if (edits.length) updates.push({ path: file.path, ...applyChanges(file.text, edits) });
  }
  return { updates, ambiguous };
}

/** The full reference graph: every reference, resolved or broken. */
export function referenceGraph(files: WorkspaceText[], knownPaths: ReadonlySet<string>): ResolvedRef[] {
  const out: ResolvedRef[] = [];
  for (const file of files) {
    if (SKIP_REFERRER.test(file.path)) continue;
    for (const ref of extractReferences(file.path, file.text)) {
      const res = resolveReference(file.path, ref, knownPaths);
      if (res.form === "package") continue;
      out.push({ ...ref, from: file.path, target: res.target, candidate: res.candidate, exists: res.target !== null });
    }
  }
  return out;
}

// ---- store orchestration -------------------------------------------------

const MAX_REFERRER_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_SCAN_FILES = 400;

export async function readWorkspaceTexts(
  s: ReturnType<typeof store>,
  manifests?: Manifest[],
): Promise<{ files: WorkspaceText[]; known: Set<string>; skipped: string | null }> {
  const all = manifests ?? await allManifests(s);
  const known = new Set(all.map((m) => m.path));
  const textManifests = all.filter((m) => !m.binary && m.bytes <= MAX_REFERRER_BYTES && !SKIP_REFERRER.test(m.path));
  const total = textManifests.reduce((a, m) => a + m.bytes, 0);
  if (textManifests.length > MAX_SCAN_FILES || total > MAX_SCAN_BYTES) {
    return { files: [], known, skipped: `reference scan skipped (${textManifests.length} text files, ${total} bytes)` };
  }
  const files: WorkspaceText[] = [];
  for (let i = 0; i < textManifests.length; i += 16) {
    const batch = textManifests.slice(i, i + 16);
    const bodies = await Promise.all(batch.map(async (m) => text(await readAll(s, m))));
    batch.forEach((m, j) => files.push({ path: m.path, text: bodies[j] }));
  }
  return { files, known, skipped: null };
}

export interface ReferenceReport {
  references_updated: Array<{ path: string; changes: RefChange[] }>;
  reference_count: number;
  references_skipped?: string;
  references_ambiguous?: Array<{ path: string; spec: string }>;
  references_error?: string;
}

async function applyUpdates(s: ReturnType<typeof store>, updates: RefUpdate[]): Promise<ReferenceReport> {
  const done: ReferenceReport["references_updated"] = [];
  let count = 0;
  for (const u of updates) {
    await putFile(s, u.path, new TextEncoder().encode(u.text));
    done.push({ path: u.path, changes: u.changes });
    count += u.changes.length;
  }
  return { references_updated: done, reference_count: count };
}

/** Snapshot + plan before the move; call the returned fn after it lands. */
export async function prepareMoveReferences(
  s: ReturnType<typeof store>,
  pairs: Array<[Manifest, string]>,
): Promise<() => Promise<ReferenceReport>> {
  const { files, known, skipped } = await readWorkspaceTexts(s);
  if (skipped) return async () => ({ references_updated: [], reference_count: 0, references_skipped: skipped });
  const moves = new Map(pairs.map(([m, dst]) => [m.path, dst]));
  const updates = planRenameReferences(files, moves, known);
  return () => applyUpdates(s, updates);
}

/** After a file is created, repair broken references that name it. */
export async function repairReferencesForNewFile(
  s: ReturnType<typeof store>,
  newPath: string,
): Promise<ReferenceReport> {
  const { files, known, skipped } = await readWorkspaceTexts(s);
  if (skipped) return { references_updated: [], reference_count: 0, references_skipped: skipped };
  const { updates, ambiguous } = planNewFileReferences(files, newPath, known);
  const report = await applyUpdates(s, updates);
  if (ambiguous.length) report.references_ambiguous = ambiguous.slice(0, 20);
  return report;
}
