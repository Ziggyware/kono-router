// The edit engine behind fs_patch: literal, verifiable, and explicit about how
// every replacement landed.
//
// Replacement text is inserted verbatim (no `$&`-style patterns). When an
// anchor misses exactly, three recoveries are tried in order and each one is
// reported, never silent: line-ending translation (CRLF files edited with LF
// anchors), whitespace-insensitive matching with the replacement re-indented to
// the file's indentation, and — if both fail — a precise miss report pointing
// at the closest line and the first diverging line, so the next attempt can be
// corrected without re-reading the whole file.

export interface StringEdit { old: string; new: string; replace_all?: boolean }
export interface LineEdit { start_line: number; end_line: number; new: string }
export type Edit = StringEdit | LineEdit;

export interface EditReport {
  edit: number;
  replacements: number;
  /** "exact" | "crlf" | "whitespace" | "fuzzy" | "lines" */
  match: string;
  line: number;
  confidence?: number;
}

const isLineEdit = (e: Edit): e is LineEdit => typeof (e as LineEdit).start_line === "number";

/** Lines in `text` (1-based) at which each offset falls. */
const lineAt = (text: string, offset: number): number => {
  let n = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) n++;
  return n;
};

const occurrences = (hay: string, needle: string): number[] => {
  const out: number[] = [];
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) out.push(i);
  return out;
};

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Regex matching `old` with whitespace made flexible: any whitespace run may
 *  differ, and whitespace may appear or vanish next to punctuation. Between two
 *  word tokens at least one space is still required, so `return x` never
 *  matches `returnx`. */
function looseRegex(old: string): RegExp | null {
  const tokens = old.trim().match(/\w+|\s+|[^\w\s]/g);
  if (!tokens) return null;
  let src = "";
  let prev: string | null = null, gap = false;
  for (const t of tokens) {
    if (/^\s/.test(t)) { gap = true; continue; }
    if (prev !== null) src += /^\w/.test(prev) && /^\w/.test(t) ? (gap ? "\\s+" : "") : "\\s*";
    src += escapeRe(t);
    prev = t; gap = false;
  }
  return new RegExp(src, "g");
}

const indentOf = (line: string): string => line.match(/^[ \t]*/)![0];

/** Re-indent replacement lines from the anchor's indentation scheme to the
 *  file's. Indent widths seen on both sides map directly (anchor line ↔ the
 *  file line it matched); other widths scale by the ratio of the two schemes,
 *  so a 2-space anchor edited into a 4-space file comes out 4-space. */
function reindent(next: string, anchor: string, region: string): string {
  const a = anchor.split("\n").filter((l) => l.trim()), f = region.split("\n").filter((l) => l.trim());
  if (!a.length || a.length !== f.length) return next;
  const map = new Map<number, string>();
  for (let i = 0; i < a.length; i++) if (!map.has(indentOf(a[i]).length)) map.set(indentOf(a[i]).length, indentOf(f[i]));
  const aw = a.map((l) => indentOf(l).length), fw = f.map((l) => indentOf(l).length);
  let scale = 1;
  for (let i = 1; i < a.length; i++) if (aw[i] !== aw[0]) { scale = (fw[i] - fw[0]) / (aw[i] - aw[0]); break; }
  if (!(scale > 0)) scale = 1;
  const unit = f.map(indentOf).find((x) => x)?.[0] ?? " ";
  return next.split("\n").map((l, i) => {
    if (i === 0 || !l.trim()) return l;
    const w = indentOf(l).length;
    const ind = map.get(w) ?? unit.repeat(Math.max(0, Math.round(fw[0] + (w - aw[0]) * scale)));
    return ind + l.trimStart();
  }).join("\n");
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) ?? 0) + 1); }
  return m;
}
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a), B = bigrams(b);
  let both = 0;
  for (const [g, n] of A) both += Math.min(n, B.get(g) ?? 0);
  return (2 * both) / (a.length - 1 + b.length - 1);
}

const norm = (l: string): string => l.trim().replace(/\s+/g, " ");

/** Why an anchor did not match, phrased so the model can repair it directly. */
export function explainMiss(content: string, old: string): string {
  const lines = content.split("\n");
  const want = old.replace(/\r\n/g, "\n").split("\n");
  const first = want.findIndex((l) => l.trim());
  if (first < 0) return "anchor is only whitespace";
  const head = norm(want[first]);
  // Best run: a file line equal to the anchor's first line, followed as far as it agrees.
  let best = { at: -1, agree: 0 };
  for (let i = 0; i < lines.length; i++) {
    if (norm(lines[i]) !== head) continue;
    let k = 0;
    while (first + k < want.length && i + k < lines.length && norm(lines[i + k]) === norm(want[first + k])) k++;
    if (k > best.agree) best = { at: i, agree: k };
  }
  if (best.at >= 0) {
    const k = first + best.agree;
    if (k >= want.length) return `anchor text exists at line ${best.at + 1} but differs in characters that are not whitespace-only`;
    const fileLine = lines[best.at + best.agree];
    return `anchor's first line matches line ${best.at + 1}, but anchor line ${k + 1} ${JSON.stringify(clip(want[k]))} differs from file line ${best.at + best.agree + 1} ${JSON.stringify(clip(fileLine ?? "<end of file>"))}`;
  }
  let top = { i: -1, s: 0 };
  for (let i = 0; i < lines.length; i++) {
    const s = similarity(norm(lines[i]), head);
    if (s > top.s) top = { i, s };
  }
  if (top.i >= 0 && top.s >= 0.5) return `no line matches the anchor's first line; closest is line ${top.i + 1} (${Math.round(top.s * 100)}% similar): ${JSON.stringify(clip(lines[top.i]))}`;
  return "nothing in the file resembles the anchor; the file may have changed — fs_read it again";
}
const clip = (s: string): string => (s.length > 120 ? s.slice(0, 119) + "…" : s);

interface LineChange { start: number; end: number; lines: string[] }
interface LineAlignment { score: number; map: Array<number | null> }
export interface FuzzyEditResult { text: string; line: number; score: number }

function normalizedLine(line: string): string { return line.trim().replace(/\s+/g, " "); }
function lineScore(a: string, b: string): number {
  const x = normalizedLine(a), y = normalizedLine(b);
  if (x === y) return 1;
  if (!x || !y) return 0;
  return similarity(x, y);
}

/** Compact LCS diff. For huge anchors, a safe single changed region is enough. */
function lineChanges(before: string[], after: string[]): LineChange[] {
  const n = before.length, m = after.length;
  if (!n && !m) return [];
  if (n * m > 400_000) {
    let start = 0;
    while (start < n && start < m && before[start] === after[start]) start++;
    let tail = 0;
    while (tail < n - start && tail < m - start && before[n - 1 - tail] === after[m - 1 - tail]) tail++;
    return [{ start, end: n - tail, lines: after.slice(start, m - tail) }];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    dp[i][j] = before[i] === after[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const out: LineChange[] = [];
  let i = 0, j = 0, change: LineChange | null = null;
  const close = () => { if (change) { out.push(change); change = null; } };
  while (i < n || j < m) {
    if (i < n && j < m && before[i] === after[j]) { close(); i++; j++; continue; }
    change ??= { start: i, end: i, lines: [] };
    if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) { i++; change.end = i; }
    else if (j < m) change.lines.push(after[j++]);
  }
  close();
  return out;
}

function stringChanges(before: string, after: string): LineChange[] {
  const n = before.length, m = after.length;
  if (before === after) return [];
  if (n * m > 150_000) {
    let start = 0;
    while (start < n && start < m && before[start] === after[start]) start++;
    let tail = 0;
    while (tail < n - start && tail < m - start && before[n - 1 - tail] === after[m - 1 - tail]) tail++;
    return [{ start, end: n - tail, lines: [after.slice(start, m - tail)] }];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    dp[i][j] = before[i] === after[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const out: LineChange[] = [];
  let i = 0, j = 0, change: LineChange | null = null;
  const close = () => { if (change) { out.push(change); change = null; } };
  while (i < n || j < m) {
    if (i < n && j < m && before[i] === after[j]) { close(); i++; j++; continue; }
    change ??= { start: i, end: i, lines: [] };
    if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) { i++; change.end = i; }
    else if (j < m) change.lines.push(after[j++]);
  }
  close();
  return out.map((h) => ({ ...h, lines: [h.lines.join("")] }));
}

/** Merge two independent edits to one line; overlapping edits are refused. */
function mergeChangedLine(base: string, wanted: string, current: string): string | null {
  if (current === base || normalizedLine(current) === normalizedLine(base)) return wanted;
  if (wanted === base) return current;
  if (wanted === current) return wanted;
  const ours = stringChanges(base, wanted), theirs = stringChanges(base, current);
  const same = (a: LineChange, b: LineChange) => a.start === b.start && a.end === b.end && a.lines[0] === b.lines[0];
  for (const a of ours) for (const b of theirs) {
    if (same(a, b)) continue;
    const aInsert = a.start === a.end, bInsert = b.start === b.end;
    const overlap = aInsert && bInsert ? a.start === b.start
      : aInsert ? a.start >= b.start && a.start <= b.end
      : bInsert ? b.start >= a.start && b.start <= a.end
      : a.start < b.end && b.start < a.end;
    if (overlap) return null;
  }
  const all = [...ours, ...theirs.filter((b) => !ours.some((a) => same(a, b)))].sort((a, b) => b.start - a.start || b.end - a.end);
  let merged = base;
  for (const h of all) merged = merged.slice(0, h.start) + h.lines[0] + merged.slice(h.end);
  return merged;
}

/** Align two short line blocks while allowing small edits and inserted lines. */
function alignLines(base: string[], candidate: string[]): LineAlignment | null {
  const n = base.length, m = candidate.length;
  if (!n || !m || n * m > 120_000) return null;
  const gap = 0.86;
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let i = 1; i <= n; i++) dp[i][0] = i * gap;
  for (let j = 1; j <= m; j++) dp[0][j] = j * gap;
  const costs = Array.from({ length: n }, (_, i) => Array.from({ length: m }, (_, j) => 1 - lineScore(base[i], candidate[j])));
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) {
    dp[i][j] = Math.min(dp[i - 1][j] + gap, dp[i][j - 1] + gap, dp[i - 1][j - 1] + costs[i - 1][j - 1]);
  }
  const map: Array<number | null> = Array(n).fill(null);
  let i = n, j = m;
  while (i || j) {
    if (i && j && Math.abs(dp[i][j] - (dp[i - 1][j - 1] + costs[i - 1][j - 1])) < 1e-7) {
      map[i - 1] = j - 1; i--; j--;
    } else if (i && Math.abs(dp[i][j] - (dp[i - 1][j] + gap)) < 1e-7) i--;
    else if (j) j--;
    else break;
  }
  return { score: Math.max(0, 1 - dp[n][m] / Math.max(n, m)), map };
}

/**
 * Reapply an old→new text edit to a file that has drifted slightly. Only a
 * unique, high-confidence block is considered. We diff the requested change
 * first, then merge those changed lines into the current block so unrelated
 * edits (for example an added function parameter) survive. Conflicts and
 * ambiguous matches remain explicit failures.
 */
export function fuzzyReplaceBlock(
  content: string,
  old: string,
  next: string,
  options: { expectedLine?: number; threshold?: number } = {},
): FuzzyEditResult | null {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const fileLines = content.replace(/\r\n/g, "\n").split("\n");
  const base = old.replace(/\r\n/g, "\n").split("\n");
  const wanted = next.replace(/\r\n/g, "\n").split("\n");
  if (!base.length || base.length > 180 || base.length * Math.max(1, wanted.length) > 400_000) return null;
  const changes = lineChanges(base, wanted);
  if (!changes.length) return null;
  const drift = Math.min(12, Math.max(2, Math.ceil(base.length * 0.25)));
  const starts = new Map<number, number>();
  const addStart = (start: number, evidence: number) => {
    if (start < 0 || start >= fileLines.length) return;
    const prev = starts.get(start) ?? 0;
    starts.set(start, prev + evidence);
  };
  const byLine = new Map<string, number[]>();
  for (let j = 0; j < fileLines.length; j++) {
    const line = normalizedLine(fileLines[j]);
    if (line.length < 8) continue;
    const bucket = byLine.get(line) ?? [];
    if (bucket.length < 80) bucket.push(j);
    byLine.set(line, bucket);
  }
  // Exact unchanged lines are the safest anchors, even if the changed line is
  // the one that drifted. Keep short braces/blanks out of the index.
  for (let i = 0; i < base.length; i++) {
    const line = normalizedLine(base[i]);
    if (line.length < 8) continue;
    for (const j of byLine.get(line) ?? []) {
      const center = j - i;
      for (let d = -drift; d <= drift; d++) addStart(center + d, 1);
    }
  }
  // A one-line or fully changed anchor may have no exact line. Compare only a
  // few distinctive source lines with no exact occurrence to bound the scan.
  const anchors = base.map((line, i) => ({ i, line: normalizedLine(line) }))
    .filter((x) => x.line.length >= 14 && !byLine.has(x.line))
    .sort((a, b) => b.line.length - a.line.length).slice(0, 6);
  for (const anchor of anchors) {
    for (let j = 0; j < fileLines.length; j++) {
      const candidate = normalizedLine(fileLines[j]);
      if (candidate.length < 8 || candidate.length < anchor.line.length * 0.5 || candidate.length > anchor.line.length * 1.8) continue;
      const score = similarity(anchor.line, candidate);
      if (score < 0.34) continue;
      const center = j - anchor.i;
      for (let d = -drift; d <= drift; d++) addStart(center + d, score);
    }
  }
  if (!starts.size) return null;
  let startList = [...starts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([start]) => start);
  // Bound work on files with repeated lines; coherent anchors rank higher.
  if (startList.length > 256) startList = startList.slice(0, 256);
  const minLength = Math.max(1, base.length - drift), maxLength = Math.min(fileLines.length, base.length + drift);
  const regions: Array<{ start: number; length: number; score: number }> = [];
  for (const start of startList) {
    for (let length = minLength; length <= maxLength; length++) {
      if (start + length > fileLines.length) continue;
      const alignment = alignLines(base, fileLines.slice(start, start + length));
      if (!alignment) continue;
      const candidate = { start, length, score: alignment.score };
      const overlap = regions.findIndex((r) => {
        const shared = Math.max(0, Math.min(r.start + r.length, start + length) - Math.max(r.start, start));
        return shared / Math.max(1, Math.min(r.length, length)) >= 0.55;
      });
      if (overlap < 0) regions.push(candidate);
      else if (candidate.score > regions[overlap].score) regions[overlap] = candidate;
    }
  }
  if (!regions.length) return null;
  regions.sort((a, b) => b.score - a.score);
  let best = regions[0];
  const threshold = options.threshold ?? (base.length === 1 ? (normalizedLine(base[0]).length >= 20 ? 0.72 : 0.9) : 0.78);
  if (best.score < threshold) return null;
  const rival = regions.find((r) => r !== best && best.score - r.score < 0.045);
  if (rival) {
    const expected = options.expectedLine;
    if (expected === undefined) return null;
    const distance = (r: typeof best) => Math.abs(r.start + 1 - expected);
    if (distance(best) === distance(rival)) return null;
    if (distance(rival) < distance(best)) best = rival;
    if (best.score < threshold - 0.04) return null;
  }
  const candidate = fileLines.slice(best.start, best.start + best.length);
  const alignment = alignLines(base, candidate);
  if (!alignment || alignment.score < threshold) return null;
  const operations: Array<{ start: number; end: number; lines: string[] }> = [];
  for (const change of changes) {
    const count = change.end - change.start;
    if (count === 0) {
      const nextAt = change.start < base.length ? alignment.map[change.start] : null;
      const prevAt = change.start > 0 ? alignment.map[change.start - 1] : null;
      const at = nextAt ?? (prevAt === null ? 0 : prevAt + 1);
      operations.push({ start: at, end: at, lines: change.lines });
      continue;
    }
    const indexes = alignment.map.slice(change.start, change.end);
    if (indexes.some((at) => at === null)) return null;
    const mapped = indexes as number[];
    const current = mapped.map((at) => candidate[at]);
    if (count === change.lines.length) {
      for (let k = 0; k < count; k++) {
        const at = mapped[k], baseLine = base[change.start + k], nextLine = change.lines[k];
        const merged = mergeChangedLine(baseLine, nextLine, candidate[at]);
        if (merged === null) return null;
        operations.push({ start: at, end: at + 1, lines: [merged] });
      }
      continue;
    }
    const contiguous = mapped.every((at, k) => k === 0 || at === mapped[k - 1] + 1);
    if (!contiguous || current.some((line, k) => normalizedLine(line) !== normalizedLine(base[change.start + k]))) return null;
    operations.push({ start: mapped[0], end: mapped.at(-1)! + 1, lines: change.lines });
  }
  operations.sort((a, b) => b.start - a.start || b.end - a.end);
  const merged = [...candidate];
  for (const op of operations) merged.splice(op.start, op.end - op.start, ...op.lines);
  const out = [...fileLines];
  out.splice(best.start, best.length, ...merged);
  return { text: out.join(eol), line: best.start + 1, score: best.score };
}

/** Apply edits to `content`. Throws with an actionable message; returns the new
 *  text and how each edit landed. String edits apply in order to the evolving
 *  text; line edits all refer to the original numbering. */
export function applyEdits(content: string, edits: Edit[]): { text: string; reports: EditReport[] } {
  if (!edits.length) throw new Error("no edits");
  const lineEdits = edits.filter(isLineEdit);
  if (lineEdits.length && lineEdits.length !== edits.length) throw new Error("do not mix line-range edits with old/new edits in one call");
  if (lineEdits.length) return applyLineEdits(content, lineEdits);

  let text = content;
  const reports: EditReport[] = [];
  const crlf = text.includes("\r\n");
  for (const [i, e] of (edits as StringEdit[]).entries()) {
    let old = String(e.old ?? ""), next = String(e.new ?? "");
    if (!old) throw new Error(`edit ${i}: old is empty (to insert, anchor on a neighbouring line and repeat it in new)`);
    let match = "exact";
    let hits = occurrences(text, old);
    if (!hits.length && crlf && !old.includes("\r") && old.includes("\n")) {
      const o = old.replace(/\n/g, "\r\n");
      const h = occurrences(text, o);
      if (h.length) { old = o; next = next.replace(/\r?\n/g, "\r\n"); hits = h; match = "crlf"; }
    }
    if (hits.length) {
      if (hits.length > 1 && e.replace_all !== true) {
        throw new Error(`edit ${i}: anchor matches ${hits.length} places (lines ${hits.slice(0, 8).map((h) => lineAt(text, h)).join(", ")}); include more surrounding lines or set replace_all`);
      }
      const at = e.replace_all === true ? hits : [hits[0]];
      let out = "", from = 0;
      for (const h of at) { out += text.slice(from, h) + next; from = h + old.length; }
      reports.push({ edit: i, replacements: at.length, match, line: lineAt(text, at[0]) });
      text = out + text.slice(from);
      continue;
    }
    // Whitespace-insensitive: unique match required unless replace_all.
    const re = looseRegex(old);
    const found = re ? [...text.matchAll(re)] : [];
    if (found.length === 1 || (found.length > 1 && e.replace_all === true)) {
      const lead = old.match(/^\s*/)![0], tail = old.match(/\s*$/)![0];
      // The anchor as it sits on its lines (first line's indentation included).
      const anchor = lead.slice(lead.lastIndexOf("\n") + 1) + old.trim();
      let out = "", from = 0;
      for (const m of found) {
        const start = m.index!;
        const lineStart = text.lastIndexOf("\n", start - 1) + 1;
        const region = text.slice(lineStart, start + m[0].length).replace(/\r/g, "");
        // The match excludes the anchor's outer whitespace, so the replacement drops it too.
        let repl = next.startsWith(lead) ? next.slice(lead.length) : next.replace(/^[ \t]*/, "");
        if (tail && repl.endsWith(tail)) repl = repl.slice(0, -tail.length);
        repl = reindent(repl.replace(/\r\n/g, "\n"), anchor, /^[ \t]*$/.test(text.slice(lineStart, start)) ? region : indentOf(region) + region.slice(start - lineStart));
        if (crlf) repl = repl.replace(/\n/g, "\r\n");
        out += text.slice(from, start) + repl;
        from = start + m[0].length;
      }
      reports.push({ edit: i, replacements: found.length, match: "whitespace", line: lineAt(text, found[0].index!) });
      text = out + text.slice(from);
      continue;
    }
    if (found.length > 1) {
      throw new Error(`edit ${i}: anchor not found exactly; ignoring whitespace it matches ${found.length} places (lines ${found.slice(0, 8).map((m) => lineAt(text, m.index!)).join(", ")}) — include more context`);
    }
    const fuzzy = fuzzyReplaceBlock(text, old, next);
    if (fuzzy) {
      text = fuzzy.text;
      reports.push({ edit: i, replacements: 1, match: "fuzzy", line: fuzzy.line, confidence: Number(fuzzy.score.toFixed(3)) });
      continue;
    }
    throw new Error(`edit ${i}: anchor not found — ${explainMiss(text, old)}`);
  }
  return { text, reports };
}

function applyLineEdits(content: string, edits: LineEdit[]): { text: string; reports: EditReport[] } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const sorted = edits.map((e, i) => ({ ...e, i })).sort((a, b) => b.start_line - a.start_line);
  for (const e of sorted) {
    if (!Number.isInteger(e.start_line) || !Number.isInteger(e.end_line)) throw new Error(`edit ${e.i}: start_line and end_line must be integers`);
    if (e.start_line < 1 || e.start_line > lines.length + 1) throw new Error(`edit ${e.i}: start_line ${e.start_line} is outside 1..${lines.length + 1}`);
    if (e.end_line < e.start_line - 1 || e.end_line > lines.length) throw new Error(`edit ${e.i}: end_line ${e.end_line} is outside ${e.start_line - 1}..${lines.length} (end_line = start_line - 1 inserts before start_line)`);
  }
  for (let k = 1; k < sorted.length; k++) {
    if (sorted[k].end_line >= sorted[k - 1].start_line) throw new Error(`edits ${sorted[k].i} and ${sorted[k - 1].i} overlap`);
  }
  const reports: EditReport[] = [];
  for (const e of sorted) {
    const repl = String(e.new ?? "");
    lines.splice(e.start_line - 1, e.end_line - e.start_line + 1, ...(repl === "" ? [] : repl.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")));
    reports.push({ edit: e.i, replacements: 1, match: "lines", line: e.start_line });
  }
  return { text: lines.join(eol), reports: reports.sort((a, b) => a.edit - b.edit) };
}

/** A content hash given back by the model, compared leniently: hashes get
 *  truncated in transcripts, so any prefix of 8+ characters identifies it. */
export function shaMatches(expected: string, actual: string): boolean {
  const e = expected.trim();
  return e.length >= 8 && actual.startsWith(e);
}
