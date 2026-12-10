/** Match literal anchors across line-ending representations only. No whitespace,
 * source tokens, or trailing newlines are dropped; ambiguity is always refused. */
export function replaceLineEndingAnchor(text: string, old: string, next: string, replaceAll: boolean): {text:string;replacements:number;start:number} | null {
  if (!/[\r\n]/.test(old)) return null;
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = old.split(/\r\n|\r|\n/).map(escape).join("(?:\\r\\n|\\r|\\n)");
  const matches = [...text.matchAll(new RegExp(pattern, "g"))];
  if (!matches.length) return null;
  if (matches.length > 1 && !replaceAll) throw new Error(`anchor matches ${matches.length} places ignoring line endings; include more surrounding lines or set replace_all`);
  let out = "", from = 0;
  for (const m of replaceAll ? matches : [matches[0]]) {
    const eol = m[0].match(/\r\n|\r|\n/)?.[0] ?? "\n";
    out += text.slice(from, m.index!) + next.replace(/\r\n|\r|\n/g, eol);
    from = m.index! + m[0].length;
  }
  return {text:out + text.slice(from),replacements:replaceAll ? matches.length : 1,start:matches[0].index!};
}
