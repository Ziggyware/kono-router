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

/** Placeholder patterns. Structure patterns read the stripped text;
 *  the not-implemented throw is matched on the raw text because its
 *  message lives inside a string the strip blanks. Returns a short
 *  description of the stub, or null when the code is real code. */
function stubKind(stripped: string, raw: string): string | null {
  if (/\{\s*\.\.\.\s*\}/.test(stripped)) return "a body that is only '...'";
  if (/\{\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*throw\s+(?:new\s+)?[\w.]*\(\s*["'`][^"'`]*(?:not implemented|unimplemented|todo|placeholder|implement (?:this|me|it))[^"'`]*["'`]\s*\)\s*;?\s*\}/i.test(raw)) {
    return "a body that only throws not-implemented";
  }
  // The same placeholder throw anywhere else in the file is stub code too:
  // a test body or branch that throws TODO/not-implemented stands in for
  // behavior exactly like a stub body does. (Raw text: the message lives in
  // a string the strip blanks.)
  if (/throw\s+(?:new\s+)?[\w.]*\(\s*["'`][^"'`]*(?:not implemented|unimplemented|todo|placeholder|implement (?:this|me|it))[^"'`]*["'`]\s*\)/i.test(raw)) {
    return "a throw with a placeholder message (not-implemented/TODO)";
  }
  if (/\b(?:async\s+)?function\s+[\w$]+\s*\([^)]*\)\s*(?::[^{;]+)?\{\s*\}/.test(stripped)) return "an empty function body";
  if (/\b(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{\s*\}/.test(stripped)) return "an empty arrow body";
  if (/^\s*def\s+[\w$]+\s*\([^)]*\)\s*(?:->[^:]+)?\s*:\s*(?:\n\s*)?(?:pass|\.\.\.)\s*$/m.test(stripped)) return "a Python body that is only 'pass'/...";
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
    return `the file contains stub code (${stub}) — write the real implementation instead. Empty bodies, pass/... placeholders, not-implemented throws, and comments standing in for code are refused; comments explain code that exists, they never replace it.`;
  }
  return null;
}
