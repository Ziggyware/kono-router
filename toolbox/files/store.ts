/** Workspace file store, hunks & diff — see toolbox/files/*.ts. */

import { checkProject, excerpt } from "../check.ts";
import type { Diagnostic } from "../check.ts";
import { fuzzyReplaceBlock, shaMatches } from "../edit.ts";
import { delBytes, getBytes, putBytes } from "../store.ts";
import type { store } from "../store.ts";
import { ensureFileTask, type FileTaskKind } from "../task-board.ts";
import type { Json } from "../types.ts";
import { contentId } from "../util.ts";

export const MAX_FILE = 2 * 1024 * 1024;
export const QUOTA_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 2000;

export interface Manifest {
  path: string;
  bytes: number;
  chunks: number;
  sha: string;
  mtime: number;
  mime: string;
  lines: number;
  binary: boolean;
  /** Chunk generation (content hash). Chunks live under
   *  ["fs","b",path,gen] and are immutable once written, so a reader
   *  holding this manifest always reads one consistent snapshot even
   *  while the file is being rewritten. Absent = legacy layout
   *  (chunks directly under ["fs","b",path]). */
  gen?: string;
  /** Previous generation kept for in-flight readers paging across one
   *  edit; deleted on the next write. "" = legacy layout. */
  prevGen?: string;
  prevChunks?: number;
  prevBytes?: number;
}

const MIME: Record<string, string> = {
  md: "text/markdown", txt: "text/plain", json: "application/json", csv: "text/csv", tsv: "text/tab-separated-values",
  html: "text/html", css: "text/css", js: "text/javascript", ts: "text/typescript", py: "text/x-python",
  sh: "text/x-shellscript", yml: "text/yaml", yaml: "text/yaml", xml: "application/xml", svg: "image/svg+xml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf",
  zip: "application/zip", gz: "application/gzip",
  glsl: "text/x-glsl", frag: "text/x-glsl", vert: "text/x-glsl", geom: "text/x-glsl", comp: "text/x-glsl", wgsl: "text/wgsl", hlsl: "text/x-hlsl", hlsli: "text/x-hlsl", fx: "text/x-hlsl", cg: "text/x-cg", cginc: "text/x-cg",
};

const mimeOf = (path: string): string => MIME[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

/** Code documents never carry smart/angled quotes: “ ” „ ‟ « » become ",
 *  ‘ ’ ‚ ‛ ‹ › become '. Models and paste sources emit them constantly
 *  and they break parsers outside string literals (and silently change
 *  string contents inside them). Prose (.md/.txt) is left alone. */
const CODE_DOC = /\.(?:[cm]?[jt]sx?|mts|cts|html?|xhtml|css|scss|sass|less|json[5c]?|xml|svg|xaml|ya?ml|toml|ini|env|py|rb|php|pl|lua|r|sh|bash|zsh|ps1|bat|cmd|sql|c|h|cpp|cxx|hpp|cs|java|kt|kts|swift|go|rs|scala|groovy|dart|ex|exs|erl|hs|clj|vb|fs|fsx|vue|svelte|astro|graphql|gql|glsl|frag|vert|geom|comp|tesc|tese|hlsl|hlsli|fx|cg|cginc|wgsl|shader|proto|tf|dockerfile|mk|cmake|gradle|properties|conf|cfg)$/i;
const CODE_NAME = /(?:^|\/)(?:Dockerfile|Makefile|CMakeLists\.txt|\.gitignore|\.editorconfig|\.env(?:\..*)?)$/i;
export const isCodeDocument = (path: string): boolean => CODE_DOC.test(path) || CODE_NAME.test(path);
export function normalizeSmartQuotes(text: string): string {
  return text
    .replace(/[“”„‟«»＂]/g, '"')
    .replace(/[‘’‚‛‹›＇′]/g, "'");
}
export function normalizeCodeBytes(path: string, bytes: Uint8Array): Uint8Array {
  if (!isCodeDocument(path) || !bytes.length) return bytes;
  const { text, binary } = decode(bytes);
  if (binary) return bytes;
  const next = normalizeSmartQuotes(text);
  return next === text ? bytes : new TextEncoder().encode(next);
}

export const decode = (bytes: Uint8Array): { text: string; binary: boolean } => {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), binary: false };
  } catch {
    return { text: "", binary: true };
  }
};

/** Live-index hook: putFile/removeFile notify after the write lands.
 *  Registered by toolbox/rag-live.ts (installLiveFileIndexing) so this
 *  module never imports the RAG stack. Fire-and-forget: a hook failure
 *  must never fail a file write. */
export type FileIndexEvent =
  | { type: "put"; namespace: string; path: string; text: string; sha: string; binary: boolean }
  | { type: "delete"; namespace: string; path: string };
let fileIndexHook: ((ev: FileIndexEvent) => void) | null = null;
export function setFileIndexHook(
  hook: ((ev: FileIndexEvent) => void) | null,
): void {
  fileIndexHook = hook;
}
type FileIndexEventInput =
  | { type: "put"; path: string; text: string; sha: string; binary: boolean }
  | { type: "delete"; path: string };
function notifyFileIndex(
  s: ReturnType<typeof store>,
  ev: FileIndexEventInput,
): void {
  if (!fileIndexHook) return;
  try {
    fileIndexHook({ ...ev, namespace: s.namespace ?? "shared" } as FileIndexEvent);
  } catch { /* indexing never blocks writes */ }
}

export async function manifest(s: ReturnType<typeof store>, path: string): Promise<Manifest | null> {
  return await s.get<Manifest>(["fs", "m", path]);
}

export const fileBase = (m: Manifest): string[] =>
  m.gen ? ["fs", "b", m.path, m.gen] : ["fs", "b", m.path];
const genBase = (path: string, gen: string): string[] =>
  gen ? ["fs", "b", path, gen] : ["fs", "b", path];

export async function readAll(s: ReturnType<typeof store>, m: Manifest): Promise<Uint8Array> {
  return await getBytes(s, fileBase(m), m.chunks);
}

export async function quota(s: ReturnType<typeof store>): Promise<{ bytes: number; files: number }> {
  return (await s.get<{ bytes: number; files: number }>(["fs", "quota"])) ?? { bytes: 0, files: 0 };
}

async function adjustQuota(s: ReturnType<typeof store>, dBytes: number, dFiles: number): Promise<void> {
  const q = await quota(s);
  await s.put(["fs", "quota"], { bytes: Math.max(0, q.bytes + dBytes), files: Math.max(0, q.files + dFiles) });
}

export interface FileTaskRef { id: string; kind: FileTaskKind; title: string; created: boolean }
export async function putFile(
  s: ReturnType<typeof store>,
  path: string,
  bytes: Uint8Array,
  opts?: { fileTask?: boolean },
): Promise<{ manifest: Manifest; created: boolean; previous?: Manifest; task?: FileTaskRef }> {
  // Single write choke point (fs_write/fs_patch/replace/ast/checkpoint/
  // editor save/github pull all land here): code documents are stored
  // with straight quotes only.
  bytes = normalizeCodeBytes(path, bytes);
  if (bytes.length === 0) bytes = new Uint8Array();
  const previous = await manifest(s, path);
  const before = await quota(s);
  if (!previous && before.files >= MAX_FILES) throw new Error(`workspace file limit reached (${MAX_FILES}); delete something first`);
  const projected = before.bytes - (previous?.bytes ?? 0) + bytes.length;
  if (projected > QUOTA_BYTES) throw new Error(`workspace quota exceeded (${QUOTA_BYTES} bytes)`);
  // Write the new generation's chunks first, flip the manifest last:
  // readers never see torn content ("file changed during read" came
  // from deleting/overwriting chunks in place under a live manifest).
  const sha = await contentId(bytes);
  const chunks = await putBytes(s, genBase(path, sha), bytes);
  const decoded = decode(bytes);
  const entry: Manifest = {
    path,
    bytes: bytes.length,
    chunks,
    sha,
    gen: sha,
    ...(previous && (previous.gen ?? "") !== sha
      ? { prevGen: previous.gen ?? "", prevChunks: previous.chunks, prevBytes: previous.bytes }
      : previous?.prevGen !== undefined
      ? { prevGen: previous.prevGen, prevChunks: previous.prevChunks, prevBytes: previous.prevBytes }
      : {}),
    mtime: Date.now(),
    mime: mimeOf(path),
    lines: decoded.binary ? 0 : decoded.text.split("\n").length,
    binary: decoded.binary,
  };
  await s.put(["fs", "m", path], entry);
  // Retire the generation before the previous one (kept above for
  // readers paging across this edit); never the live/previous gen.
  if (
    previous?.prevGen !== undefined && previous.prevChunks &&
    previous.prevGen !== sha && previous.prevGen !== entry.prevGen
  ) await delBytes(s, genBase(path, previous.prevGen), previous.prevChunks);
  await adjustQuota(s, bytes.length - (previous?.bytes ?? 0), previous ? 0 : 1);
  if (previous?.sha !== sha) {
    notifyFileIndex(s, {
      type: "put",
      path,
      text: decoded.binary ? "" : decoded.text,
      sha,
      binary: decoded.binary,
    });
  }
  // New file → integrate task; changed file → update-references task
  // (deduped per path on the board). Bulk restores/moves opt out via
  // opts.fileTask=false — they are not new content. A task failure
  // must never fail the write that already landed.
  let task: FileTaskRef | undefined;
  if (opts?.fileTask !== false && bytes.length && (!previous || previous.sha !== sha)) {
    try {
      task = await ensureFileTask(s, previous ? "references" : "integrate", path, sha) ?? undefined;
    } catch { /* board unavailable: write still stands */ }
  }
  return { manifest: entry, created: !previous, previous: previous ?? undefined, ...(task ? { task } : {}) };
}

export async function removeFile(s: ReturnType<typeof store>, path: string): Promise<boolean> {
  const m = await manifest(s, path);
  if (!m) return false;
  if (m.chunks) await delBytes(s, fileBase(m), m.chunks);
  if (m.prevGen !== undefined && m.prevChunks && m.prevGen !== (m.gen ?? "")) {
    await delBytes(s, genBase(path, m.prevGen), m.prevChunks);
  }
  await s.del(["fs", "m", path]);
  await adjustQuota(s, -m.bytes, -1);
  notifyFileIndex(s, { type: "delete", path });
  return true;
}

export async function allManifests(s: ReturnType<typeof store>): Promise<Manifest[]> {
  const rows = await s.list<Manifest>(["fs", "m"], { limit: MAX_FILES });
  return rows.map((r) => r.value).filter((m) => m && typeof m.path === "string").sort((a, b) => a.path.localeCompare(b.path));
}

/** One hash for the whole workspace: changes whenever any file is added,
 *  removed or edited. Runtime reports carry the sig they were built from, so a
 *  report can be recognised as current or stale. */
export async function workspaceSig(s: ReturnType<typeof store>, all?: Manifest[]): Promise<string> {
  const rows = all ?? await allManifests(s);
  return await contentId(rows.map((m) => `${m.path}:${m.sha}`).join("\n"));
}

const CHECKABLE = /\.(m?js|jsx|tsx?|mts|cjs|json|css|html?)$/i;

/** A cold checker can pay for an npm transpiler import; that advisory work must
 *  never consume the caller's write deadline, so it is bounded on its own. */
const QUICK_CHECK_BUDGET_MS = 5_000;

/** Diagnostics for one file just written: syntax, JSON, CSS, and references to
 *  workspace files that do not exist. Cross-file export checks need every
 *  file's content and are left to ws_check. */
export async function quickCheck(s: ReturnType<typeof store>, path: string, content: string, budgetMs = QUICK_CHECK_BUDGET_MS): Promise<Diagnostic[] | null> {
  if (!CHECKABLE.test(path)) return null;
  const budget = Number.isFinite(budgetMs) && budgetMs > 0 ? Math.min(budgetMs, QUICK_CHECK_BUDGET_MS) : QUICK_CHECK_BUDGET_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = (async (): Promise<Diagnostic[] | null> => {
    const files = new Map<string, string | null>((await allManifests(s)).map((m) => [m.path, null]));
    files.set(path, content);
    return (await checkProject(files, { only: (p) => p === path })).diagnostics;
  })();
  try {
    return await Promise.race([
      work,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), budget); }),
    ]);
  } catch {
    return null; // the checker is advisory; a failure to load it never blocks a write
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // The racer that won must not surface an unhandled rejection later.
    work.catch(() => {});
  }
}

export function diagnosticFields(diags: Diagnostic[] | null, content: string): Json {
  if (diags === null) return {};
  if (!diags.length) return { check: "ok" };
  return {
    check: diags.some((d) => d.severity === "error") ? "errors" : "warnings",
    diagnostics: diags.slice(0, 12).map((d) => ({ line: d.line, col: d.col, severity: d.severity, message: d.message, excerpt: excerpt(content, d.line, 1) })),
  };
}

export function precondition(path: string, expected: unknown, existing: Manifest | null): void {
  if (expected === undefined || expected === null || expected === "") return;
  const e = String(expected);
  if (e === "new") {
    if (existing) throw new Error(`${path} already exists (sha256 ${existing.sha}); read it and patch it, or drop expect_sha256 to overwrite`);
    return;
  }
  if (!existing) throw new Error(`no such file: ${path} (expect_sha256 was given, so it was expected to exist)`);
  if (!shaMatches(e, existing.sha)) {
    throw new Error(`${path} changed since you read it: expected sha256 ${e}, current ${existing.sha} (${existing.lines} lines, modified ${new Date(existing.mtime).toISOString()}). fs_read it again and redo the edit against the current text`);
  }
}

/** Apply a unified diff. Hunk positions are hints, not absolute offsets: exact
 *  content is searched across the file first, then a unique near-match is
 *  merged without discarding unrelated lines that changed since the diff. */
export function applyHunks(lines: string[], patch: string, fuzzy: number): { lines: string[]; hunks: number; failed: string[]; matches: Array<{ old_line: number; line: number; match: string; confidence?: number }> } {
  interface Hunk { oldStart: number; lines: Array<{ t: " " | "+" | "-"; text: string }> }
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  for (const raw of patch.replace(/\r\n/g, "\n").split("\n")) {
    const head = raw.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+\d+(?:,\d+)?\s+@@/);
    if (head) {
      if (current) hunks.push(current);
      current = { oldStart: Number(head[1]), lines: [] };
      continue;
    }
    if (!current) continue;
    if (raw === "") continue; // artifact of the trailing newline, not context
    if (raw.startsWith("\\")) continue;
    if (raw.startsWith("+")) current.lines.push({ t: "+", text: raw.slice(1) });
    else if (raw.startsWith("-")) current.lines.push({ t: "-", text: raw.slice(1) });
    else current.lines.push({ t: " ", text: raw.slice(1) });
  }
  if (current) hunks.push(current);
  if (hunks.length === 0) throw new Error("no @@ hunks found in patch — a unified diff needs hunk headers like `@@ -12,5 +12,7 @@` with ` ` context, `-` removed and `+` added lines. To replace a whole file use fs_write; for exact snippet replacement use fs_patch with edits such as [{\"old\":\"a\",\"new\":\"b\"}]; to insert at a line use start_line/end_line in edits.");

  const failed: string[] = [];
  const matches: Array<{ old_line: number; line: number; match: string; confidence?: number }> = [];
  let applied = 0;
  for (const hunk of [...hunks].sort((a, b) => b.oldStart - a.oldStart)) {
    const oldBlock = hunk.lines.filter((l) => l.t !== "+").map((l) => l.text);
    const newBlock = hunk.lines.filter((l) => l.t !== "-").map((l) => l.text);
    const expected = oldBlock.length === 0 ? Math.min(lines.length, hunk.oldStart) : Math.max(0, hunk.oldStart - 1);
    let at = -1;
    let match = oldBlock.length === 0 ? "position" : "exact";
    if (oldBlock.length === 0) at = expected;
    else {
      const candidates: Array<{ at: number; match: string }> = [];
      for (let i = 0; i + oldBlock.length <= lines.length; i++) {
        const slice = lines.slice(i, i + oldBlock.length);
        if (slice.every((line, j) => line === oldBlock[j])) candidates.push({ at: i, match: "exact" });
        else if (fuzzy > 0 && slice.every((line, j) => line.trimEnd() === oldBlock[j].trimEnd())) candidates.push({ at: i, match: "whitespace" });
      }
      if (candidates.length === 1) { at = candidates[0].at; match = candidates[0].match; }
      else if (candidates.length > 1) {
        const sorted = candidates.sort((a, b) => Math.abs(a.at - expected) - Math.abs(b.at - expected));
        if (Math.abs(sorted[0].at - expected) !== Math.abs(sorted[1].at - expected)) { at = sorted[0].at; match = sorted[0].match; }
      }
      if (at < 0) {
        const repaired = fuzzyReplaceBlock(lines.join("\n"), oldBlock.join("\n"), newBlock.join("\n"), {
          expectedLine: hunk.oldStart,
          threshold: Math.max(0.72, 1 - Math.min(0.28, Math.max(0, Number(fuzzy) || 0))),
        });
        if (repaired) {
          lines.splice(0, lines.length, ...repaired.text.split("\n"));
          matches.push({ old_line: hunk.oldStart, line: repaired.line, match: "fuzzy", confidence: Number(repaired.score.toFixed(3)) });
          applied++;
          continue;
        }
      }
    }
    if (at < 0) {
      failed.push(`@@ -${hunk.oldStart} could not be anchored uniquely; refresh the file and retry`);
      continue;
    }
    lines.splice(at, oldBlock.length, ...newBlock);
    matches.push({ old_line: hunk.oldStart, line: at + 1, match });
    applied++;
  }
  if (failed.length) throw new Error(`patch failed: ${failed.join("; ")}`);
  return { lines, hunks: applied, failed, matches };
}

export function lineDiff(before: string[], after: string[]): string {
  const n = before.length, m = after.length;
  if (n * m > 4_000_000) return "(diff too large)";
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = before[i] === after[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) { out.push(` ${before[i]}`); i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) { out.push(`-${before[i++]}`); }
    else out.push(`+${after[j++]}`);
  }
  while (i < n) out.push(`-${before[i++]}`);
  while (j < m) out.push(`+${after[j++]}`);
  return out.slice(0, 400).join("\n");
}
