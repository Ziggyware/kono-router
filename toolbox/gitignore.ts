// .gitignore matching, properly: comments, negation, directory-only
// patterns, anchored (leading or embedded slash) vs basename patterns,
// *, ?, **, and nested .gitignore files scoped to their directory.
// Last matching rule wins; deeper .gitignore files are consulted after
// shallower ones. Used by search and indexing so ignored files are
// neither searched nor embedded.

export interface GitignoreRule {
  base: string; // directory the .gitignore lives in ("" = root)
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  pattern: string;
  regex: RegExp;
}

function globToRegex(pattern: string, anchored: boolean): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        // ** crosses directories; **/ also matches zero directories.
        if (pattern[i + 2] === "/") { out += "(?:.*/)?"; i += 2; }
        else { out += ".*"; i += 1; }
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "[") {
      let j = i + 1;
      if (pattern[j] === "!") j++;
      if (pattern[j] === "]") j++;
      while (j < pattern.length && pattern[j] !== "]") j++;
      if (j >= pattern.length) out += "\\[";
      else {
        let cls = pattern.slice(i + 1, j);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        out += "[" + cls.replace(/\\/g, "\\\\") + "]";
        i = j;
      }
    } else if ("\\^$.|+(){}".includes(c)) out += "\\" + c;
    else out += c;
  }
  return new RegExp(anchored ? "^" + out + "$" : "(^|/)" + out + "$");
}

export function parseGitignore(text: string, base = ""): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (let line of String(text).split(/\r?\n/)) {
    if (!line.startsWith("\\#") && !line.startsWith("\\!")) {
      if (line.startsWith("#")) continue;
    } else line = line.slice(1);
    line = line.replace(/(?<!\\)\s+$/, "");
    if (!line.trim()) continue;
    let negated = false;
    if (line.startsWith("!")) { negated = true; line = line.slice(1); }
    let dirOnly = false;
    if (line.endsWith("/")) { dirOnly = true; line = line.slice(0, -1); }
    if (!line) continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (!line) continue;
    rules.push({ base, negated, dirOnly, anchored, pattern: line, regex: globToRegex(line, anchored) });
  }
  return rules;
}

/** Is `path` ignored by these rules? A file under an ignored
 *  directory is ignored unless a negation re-includes it. */
export function isGitignored(path: string, rules: GitignoreRule[], isDir = false): boolean {
  const clean = path.replace(/^\.\//, "").replace(/\/$/, "");
  let ignored = false;
  // Check the path and each parent directory; a rule matching a
  // parent dir ignores everything under it.
  const parts = clean.split("/");
  for (const rule of rules) {
    let rel = clean;
    if (rule.base) {
      if (clean !== rule.base && !clean.startsWith(rule.base + "/")) continue;
      rel = clean.slice(rule.base.length + 1);
      if (!rel) continue;
    }
    const relParts = rel.split("/");
    let matched = false;
    for (let n = 1; n <= relParts.length; n++) {
      const candidate = relParts.slice(0, n).join("/");
      const candidateIsDir = n < relParts.length || isDir;
      if (rule.dirOnly && !candidateIsDir) continue;
      if (rule.regex.test(candidate)) { matched = true; break; }
    }
    void parts;
    if (matched) ignored = !rule.negated;
  }
  return ignored;
}

/** Rules from every .gitignore among `files` (path -> text), shallow
 *  first so deeper files win. */
export function gitignoreRulesFrom(files: Iterable<{ path: string; text: string }>): GitignoreRule[] {
  const ignores = [...files]
    .filter((f) => f.path === ".gitignore" || f.path.endsWith("/.gitignore"))
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  return ignores.flatMap((f) =>
    parseGitignore(f.text, f.path === ".gitignore" ? "" : f.path.slice(0, -"/.gitignore".length)));
}

/** Load rules from every .gitignore in a manifest list. */
export async function loadGitignoreRules<M extends { path: string; binary?: boolean }>(
  manifests: M[],
  read: (m: M) => Promise<Uint8Array>,
): Promise<GitignoreRule[]> {
  const files: { path: string; text: string }[] = [];
  for (const m of manifests) {
    if (m.binary) continue;
    if (m.path !== ".gitignore" && !m.path.endsWith("/.gitignore")) continue;
    try { files.push({ path: m.path, text: new TextDecoder().decode(await read(m)) }); } catch { /* unreadable ignore file: no rules from it */ }
  }
  return gitignoreRulesFrom(files);
}
