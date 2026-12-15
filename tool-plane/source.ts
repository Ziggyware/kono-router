// Built-in tool source lookup for the admin Tools view.
//
// Tool definitions are object literals spread across toolbox/ and
// engine/mesh/. The deployed image contains those sources, so the
// exact definition can be shown instead of Function#toString output
// (which loses closures, types, comments and schema context).
// Extraction is lexical: comments, strings, templates and regex
// literals are masked at the same offsets, then the object literal
// enclosing `name: "<tool>"` is brace-matched in the masked text and
// sliced from the original. No TypeScript compiler is loaded for this
// admin-only view (it costs tens of MB resident on the free host).

export interface ToolSourceSnippet {
  source: string;
  startLine: number;
  endLine: number;
}

export interface BuiltinToolSource extends ToolSourceSnippet {
  path: string;
}

const SOURCE_ROOTS = ["toolbox/", "engine/mesh/"] as const;
const REPO_ROOT = new URL("../", import.meta.url);

let scanPromise: Promise<Map<string, BuiltinToolSource>> | null = null;

/** Mask comments/strings/templates/regexes, preserving length/newlines. */
export function maskCode(source: string): string {
  const out = source.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to && i < out.length; i++) {
      if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
    }
  };
  let prevSignificant = "";
  let prevWord = "";
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    const next = source[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2);
      const stop = end < 0 ? source.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === "\\") { j += 2; continue; }
        if (source[j] === ch) { j++; break; }
        if (ch !== "`" && source[j] === "\n") break;
        j++;
      }
      blank(i, j);
      prevSignificant = ch;
      prevWord = "";
      i = j;
      continue;
    }
    if (ch === "/" && canStartRegex(prevSignificant, prevWord)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < source.length && source[j] !== "\n") {
        const c = source[j];
        if (c === "\\") { j += 2; continue; }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) { closed = true; j++; break; }
        j++;
      }
      if (closed) {
        while (j < source.length && /[a-z]/i.test(source[j])) j++;
        blank(i, j);
        prevSignificant = "/";
        prevWord = "";
        i = j;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[A-Za-z0-9_$]/.test(source[j])) j++;
      prevWord = source.slice(i, j);
      prevSignificant = source[j - 1];
      i = j;
      continue;
    }
    if (!/\s/.test(ch)) {
      prevSignificant = ch;
      if (!/[0-9]/.test(ch)) prevWord = "";
    }
    i++;
  }
  return out.join("");
}

function canStartRegex(prev: string, prevWord: string): boolean {
  if (!prev) return true;
  if (["return", "typeof", "case", "delete", "void", "in", "of", "instanceof", "yield", "await"].includes(prevWord)) {
    return true;
  }
  return "=(:,[!&|?{};+-*%<>^~".includes(prev);
}

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

/** Extract the definition object for one tool from one source file. */
export function extractToolObject(source: string, name: string): ToolSourceSnippet | null {
  const masked = maskCode(source);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\bname\\s*:\\s*(["'])${escaped}\\1`, "g");
  let best: (ToolSourceSnippet & { score: number }) | null = null;
  for (const match of source.matchAll(pattern)) {
    const at = match.index;
    // The property name itself must be real code, not comment/string text.
    if (!masked.startsWith("name", at)) continue;
    let depth = 0;
    let start = -1;
    for (let i = at - 1; i >= 0; i--) {
      const c = masked[i];
      if (c === "}") depth++;
      else if (c === "{") {
        if (depth === 0) { start = i; break; }
        depth--;
      }
    }
    if (start < 0) continue;
    depth = 0;
    let end = -1;
    for (let i = start; i < masked.length; i++) {
      const c = masked[i];
      if (c === "{") depth++;
      else if (c === "}" && --depth === 0) { end = i + 1; break; }
    }
    if (end < 0) continue;
    const snippet = source.slice(start, end);
    const maskedSnippet = masked.slice(start, end);
    // A definition has a runner and a model-facing description/schema.
    // This rejects incidental `{ name: "x" }` data objects.
    let score = 0;
    if (/\brun\s*(?::|\()/.test(maskedSnippet)) score += 4;
    if (/\bdescription\s*:/.test(maskedSnippet)) score += 2;
    if (/\bparameters\s*:/.test(maskedSnippet)) score += 2;
    if (/\bkind\s*:/.test(maskedSnippet)) score += 1;
    if (score < 6) continue;
    const candidate = {
      source: snippet,
      startLine: lineAt(source, start),
      endLine: lineAt(source, Math.max(start, end - 1)),
      score,
    };
    if (!best || candidate.score > best.score ||
      (candidate.score === best.score && candidate.source.length < best.source.length)) {
      best = candidate;
    }
  }
  return best ? { source: best.source, startLine: best.startLine, endLine: best.endLine } : null;
}

async function collectSourceFiles(root: string, out: string[]): Promise<void> {
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(new URL(root, REPO_ROOT))) entries.push(entry);
  } catch {
    return; // Source tree absent (bundled deployment): caller falls back.
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const path = root + entry.name;
    if (entry.isDirectory) await collectSourceFiles(path + "/", out);
    else if (entry.isFile && entry.name.endsWith(".ts")) out.push(path);
  }
}

async function scanBuiltinSources(): Promise<Map<string, BuiltinToolSource>> {
  const files: string[] = [];
  for (const root of SOURCE_ROOTS) await collectSourceFiles(root, files);
  const found = new Map<string, BuiltinToolSource>();
  // Read in bounded batches; the whole tree is ~1.4 MB.
  for (let i = 0; i < files.length; i += 16) {
    const batch = files.slice(i, i + 16);
    const texts = await Promise.all(batch.map(async (path) => {
      try {
        return await Deno.readTextFile(new URL(path, REPO_ROOT));
      } catch {
        return "";
      }
    }));
    batch.forEach((path, j) => {
      const text = texts[j];
      if (!text) return;
      for (const match of text.matchAll(/\bname\s*:\s*(["'])([a-z0-9_]{1,64})\1/g)) {
        const name = match[2];
        if (found.has(name)) continue;
        const snippet = extractToolObject(text, name);
        if (snippet) found.set(name, { path, ...snippet });
      }
    });
  }
  return found;
}

/** Exact built-in definition source, or null when unavailable. Cached:
 *  deployed sources are immutable for the life of the process. */
export async function builtinToolSource(name: string): Promise<BuiltinToolSource | null> {
  scanPromise ??= scanBuiltinSources().catch(() => new Map());
  const all = await scanPromise;
  return all.get(name) ?? null;
}
