// Complete-code guard (user decision, Dec 2026): the workspace must
// never receive partial implementations, stub bodies, or comments
// standing in for code. A source write is refused when the file is
// truncated (unbalanced brackets/braces after stripping strings and
// comments) or when a declared function body is a placeholder (empty,
// `pass`/`...` only, a not-implemented throw, or comment-only).

/** Source-ish text files the guard applies to (binary/base64 and append chunks skip it). */
const CODE_EXT = /\.(?:[cm]?[jt]sx?|css|less|scss|html?|py|go|rs|java|c|cc|cpp|h|hpp|cs|php|rb|swift|kt|scala|sh)$/i;

/** Strip comments and string bodies, keeping template-literal
 *  interpolation (`${…}`) as code so its braces count. The quotes and
 *  comment delimiters stay (as blanks) so offsets roughly hold. Never
 *  throws: an unterminated string just strips to end of input, where
 *  the balance check still catches truncation. */
export function stripCommentsAndStrings(src: string, hashComments = false): string {
  const out: string[] = [];
  const modeStack: Array<"code" | "template"> = [];
  const interpDepths: number[] = [];
  let mode: "code" | "line" | "block" | "dq" | "sq" | "template" = "code";
  let braceDepth = 0;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (mode === "code") {
      if (c === "/" && d === "/") { mode = "line"; out.push("  "); i += 2; continue; }
      if (c === "/" && d === "*") { mode = "block"; out.push("  "); i += 2; continue; }
      if (hashComments && c === "#") { mode = "line"; out.push(" "); i += 1; continue; }
      if (c === '"') { mode = "dq"; out.push('"'); i += 1; continue; }
      if (c === "'") { mode = "sq"; out.push("'"); i += 1; continue; }
      if (c === "`") { modeStack.push("code"); mode = "template"; out.push("`"); i += 1; continue; }
      if (c === "{") { braceDepth++; out.push(c); i += 1; continue; }
      if (c === "}") {
        if (interpDepths.length && braceDepth === interpDepths[interpDepths.length - 1]) {
          interpDepths.pop();
          mode = modeStack.pop() ?? "code";
          out.push("}"); i += 1; continue;
        }
        braceDepth--; out.push(c); i += 1; continue;
      }
      out.push(c); i += 1; continue;
    }
    if (mode === "line") {
      if (c === "\n") { mode = "code"; out.push("\n"); } else out.push(" ");
      i += 1; continue;
    }
    if (mode === "block") {
      if (c === "*" && d === "/") { mode = "code"; out.push("  "); i += 2; continue; }
      out.push(c === "\n" ? "\n" : " "); i += 1; continue;
    }
    if (mode === "template") {
      if (c === "\\") { out.push("  "); i += 2; continue; }
      if (c === "`") { mode = modeStack.pop() ?? "code"; out.push("`"); i += 1; continue; }
      if (c === "$" && d === "{") {
        modeStack.push("template"); mode = "code";
        interpDepths.push(braceDepth);
        out.push("${"); i += 2; continue;
      }
      out.push(c === "\n" ? "\n" : " "); i += 1; continue;
    }
    // dq / sq strings: keep the quotes, blank the body.
    if (c === "\\") { out.push("  "); i += 2; continue; }
    if ((mode === "dq" && c === '"') || (mode === "sq" && c === "'")) {
      mode = "code"; out.push(c); i += 1; continue;
    }
    out.push(c === "\n" ? "\n" : " "); i += 1;
  }
  return out.join("");
}

function firstUnbalanced(stripped: string): string | null {
  const stack: string[] = [];
  const pair: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  for (const ch of stripped) {
    if (ch === "(" || ch === "[" || ch === "{") stack.push(ch);
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (stack.pop() !== pair[ch]) return `unmatched '${ch}'`;
    }
  }
  return stack.length ? `unclosed '${stack[stack.length - 1]}'` : null;
}

interface StubFinding { kind: string; names: string[] }

/** Every placeholder name of one kind, de-duplicated, in source order. */
function collectNames(stripped: string, re: RegExp): string[] {
  const names: string[] = [];
  for (const m of stripped.matchAll(re)) {
    const n = m[1];
    if (n && !names.includes(n)) names.push(n);
  }
  return names;
}

/** Placeholder patterns. Structure patterns read the stripped text;
 *  the not-implemented throw is matched on the raw text because its
 *  message lives inside a string the strip blanks. Returns a short
 *  description of the stub (plus every named offender when the pattern
 *  carries one), or null when the code is real code. */
function stubKind(stripped: string, raw: string): StubFinding | null {
  if (/\{\s*\.\.\.\s*\}/.test(stripped)) return { kind: "a body that is only '...'", names: [] };
  if (/\{\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*throw\s+(?:new\s+)?[\w.]*\(\s*["'`][^"'`]*(?:not implemented|unimplemented|todo|placeholder|implement (?:this|me|it))[^"'`]*["'`]\s*\)\s*;?\s*\}/i.test(raw)) {
    return { kind: "a body that only throws not-implemented", names: [] };
  }
  // The same placeholder throw anywhere else in the file is stub code too:
  // a test body or branch that throws TODO/not-implemented stands in for
  // behavior exactly like a stub body does. (Raw text: the message lives in
  // a string the strip blanks.)
  if (/throw\s+(?:new\s+)?[\w.]*\(\s*["'`][^"'`]*(?:not implemented|unimplemented|todo|placeholder|implement (?:this|me|it))[^"'`]*["'`]\s*\)/i.test(raw)) {
    return { kind: "a throw with a placeholder message (not-implemented/TODO)", names: [] };
  }
  // Name every offender, not just the first: a 300-line real file with one
  // comment-only handler must say WHICH handler, so the author fixes that
  // function instead of rewriting (or abandoning) the whole file.
  const fn = collectNames(stripped, /\b(?:async\s+)?function\s+([\w$]+)\s*\([^)]*\)\s*(?::[^{;]+)?\{\s*\}/g);
  if (fn.length) return { kind: "an empty function body", names: fn };
  const arrow = collectNames(stripped, /\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{\s*\}/g);
  if (arrow.length) return { kind: "an empty arrow body", names: arrow };
  const py = collectNames(stripped, /^\s*def\s+([\w$]+)\s*\([^)]*\)\s*(?:->[^:]+)?\s*:\s*(?:\n\s*)?(?:pass|\.\.\.)\s*$/gm);
  if (py.length) return { kind: "a Python body that is only 'pass'/...", names: py };
  return null;
}

/** Refusal message for a truncated or stubbed source write, or null to allow. */
export function sourceCompletenessRefusal(path: string, content: string): string | null {
  if (!CODE_EXT.test(path)) return null;
  const hashComments = /\.(?:py|sh|rb)$/i.test(path);
  const stripped = stripCommentsAndStrings(content, hashComments);
  // Refuse on truncation only when the imbalance survives stripping AND
  // appears in the raw text: a tricky regex or string can confuse the
  // scanner, and raw disagreement (e.g. "}}}" in a string) is content,
  // not structure. Real truncation mismatches both.
  const unbalanced = firstUnbalanced(stripped);
  if (unbalanced && firstUnbalanced(content)) {
    return `the file is incomplete (${unbalanced} at end of scan) — write the COMPLETE file in one write: every function fully implemented and every block closed. Partial implementations and truncated bodies are refused.`;
  }
  const stub = stubKind(stripped, content);
  if (stub) {
    const names = stub.names.length ? ` — ${stub.names.slice(0, 6).join(", ")}${stub.names.length > 6 ? ` (+${stub.names.length - 6} more)` : ""}` : "";
    const fix = stub.names.length ? " Implement the named function(s) or remove them (and their references) — a comment-only or empty body is refused." : "";
    return `the file contains stub code (${stub.kind}${names}) — write the real implementation instead. Empty bodies, pass/... placeholders, not-implemented throws, and comments standing in for code are refused; comments explain code that exists, they never replace it.${fix}`;
  }
  return null;
}
