// Workspace search-and-replace across files (visibility-and-control packet, stretch b).
//
// No silent mass edits, ever:
//   - dry_run previews every match (file, line, column, before/after line)
//     and writes nothing;
//   - applying requires an explicit selection — match_ids, or apply_all:true
//     — plus the workspace signature the preview returned. If the workspace
//     changed since the preview, the apply is refused and nothing changes;
//   - each touched file is re-checked against the SHA the preview recorded
//     before its write lands, so a concurrent edit cannot redirect a
//     replacement into the wrong text;
//   - literal mode (the default) replaces verbatim — `$1` in the
//     replacement stays literal. regex:true enables real regular
//     expressions with $1 capture expansion.
import { store } from "../store.ts";
import type { Json, ToolSpec } from "../types.ts";
import { globToRegex, normalizePath, text, truncate, utf8 } from "../util.ts";
import { allManifests, putFile, readAll, workspaceSig } from "./store.ts";

export const WS_REPLACE_MAX_MATCHES = 200;

export interface WsReplaceMatch {
  id: string;
  path: string;
  line: number;
  col: number;
  match_text: string;
  /** Exact replacement text for this one span (already $1-expanded in regex mode). */
  replacement_text: string;
  line_text: string;
  replacement_line: string;
}

function escapeLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Expand $1..$n, $& and $$ in a regex replacement; literal mode never calls this. */
function expandReplacement(template: string, match: RegExpExecArray): string {
  return template.replace(/\$(\$|&|\d{1,2})/g, (_whole, token: string) => {
    if (token === "$") return "$";
    if (token === "&") return match[0];
    const n = Number(token);
    if (n >= 1 && n < match.length) return match[n] ?? "";
    return "";
  });
}

interface ScanOpts {
  pattern: string;
  replacement: string;
  path: string;
  glob: string;
  regex: boolean;
  caseSensitive: boolean;
}

async function scanMatches(
  s: ReturnType<typeof store>,
  opts: ScanOpts,
): Promise<{ matches: WsReplaceMatch[]; files: Array<{ path: string; sha256: string; matches: number }>; truncated: boolean; scanned: number }> {
  const re = new RegExp(opts.regex ? opts.pattern : escapeLiteral(opts.pattern), opts.caseSensitive ? "g" : "gi");
  const prefix = normalizePath(opts.path);
  const glob = opts.glob.trim() ? globToRegex(opts.glob.trim()) : null;
  const matches: WsReplaceMatch[] = [];
  const fileRows = new Map<string, { path: string; sha256: string; matches: number }>();
  let scanned = 0;
  let truncated = false;
  for (const m of await allManifests(s)) {
    if (prefix && m.path !== prefix && !m.path.startsWith(prefix + "/")) continue;
    if (glob && !glob.test(m.path)) continue;
    if (m.binary || m.bytes > 512 * 1024) continue;
    scanned++;
    const lines = text(await readAll(s, m)).split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const hit of lines[i].matchAll(re)) {
        if (hit[0].length === 0) continue;
        const replacementText = opts.regex ? expandReplacement(opts.replacement, hit) : opts.replacement;
        matches.push({
          id: `match_${matches.length}`,
          path: m.path,
          line: i + 1,
          col: hit.index,
          match_text: hit[0],
          replacement_text: replacementText,
          line_text: truncate(lines[i], 400),
          replacement_line: truncate(lines[i].slice(0, hit.index) + replacementText + lines[i].slice(hit.index + hit[0].length), 400),
        });
        const row = fileRows.get(m.path) ?? { path: m.path, sha256: m.sha, matches: 0 };
        row.matches++;
        fileRows.set(m.path, row);
        if (matches.length >= WS_REPLACE_MAX_MATCHES) { truncated = true; break; }
      }
      if (truncated) break;
    }
    if (truncated) break;
  }
  return { matches, files: [...fileRows.values()], truncated, scanned };
}

export const replaceTools: ToolSpec[] = [
  {
    name: "ws_replace",
    kind: "files",
    aliases: ["workspace_replace", "replace_in_files"],
    timeoutMs: 30_000,
    description: "Search-and-replace across workspace files with a safe preview. dry_run:true lists every match (file, line, column, before/after line) and writes nothing. To apply, pass the preview's expect_sig plus explicit match_ids, or apply_all:true. The apply is refused when the workspace changed since the preview or a file's hash moved. Literal by default; regex:true enables regular expressions with $1 capture expansion.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Literal text by default; a regular expression when regex:true." },
        replacement: { type: "string", description: "Replacement text. Literal mode keeps $1 verbatim; regex mode expands $1..$n, $& and $$." },
        path: { type: "string", default: "", description: "Restrict to this directory prefix (or one exact file)." },
        glob: { type: "string", description: "Restrict by glob, e.g. **/*.ts." },
        regex: { type: "boolean", default: false },
        case_sensitive: { type: "boolean", default: true },
        dry_run: { type: "boolean", default: false, description: "Preview only: list matches with before/after lines, write nothing." },
        match_ids: { type: "array", items: { type: "string" }, description: "Match ids from a dry_run preview to apply. Required unless apply_all:true." },
        apply_all: { type: "boolean", default: false, description: "Apply every match from the current scan. Explicit only — never the default." },
        expect_sig: { type: "string", description: "Workspace signature from the dry_run preview. Apply refuses on mismatch." },
      },
      required: ["pattern", "replacement"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const pattern = String(args.pattern ?? "");
      if (!pattern) throw new Error("pattern is required");
      const replacement = typeof args.replacement === "string" ? args.replacement : "";
      const regex = args.regex === true;
      const caseSensitive = args.case_sensitive !== false;
      const dryRun = args.dry_run === true;
      try {
        new RegExp(regex ? pattern : escapeLiteral(pattern), caseSensitive ? "" : "i");
      } catch (e) {
        throw new Error(`invalid ${regex ? "regex" : "pattern"}: ${e instanceof Error ? e.message : String(e)}`);
      }
      const scanned = await scanMatches(s, {
        pattern,
        replacement,
        path: String(args.path ?? ""),
        glob: typeof args.glob === "string" ? args.glob : "",
        regex,
        caseSensitive,
      });
      const all = await allManifests(s);
      const sig = await workspaceSig(s, all);
      if (dryRun) {
        return {
          dry_run: true,
          pattern,
          replacement,
          regex,
          case_sensitive: caseSensitive,
          total: scanned.matches.length,
          truncated: scanned.truncated,
          scanned: scanned.scanned,
          files: scanned.files,
          matches: scanned.matches,
          expect_sig: sig,
        } as Json;
      }
      // Apply: explicit selection AND a fresh signature, or nothing happens.
      const matchIds = Array.isArray(args.match_ids) ? (args.match_ids as unknown[]).map(String) : [];
      const applyAll = args.apply_all === true;
      if (!applyAll && matchIds.length === 0) {
        throw new Error("refusing to apply: pass explicit match_ids from a dry_run preview, or apply_all:true");
      }
      const expectSig = typeof args.expect_sig === "string" ? args.expect_sig : "";
      if (!expectSig) throw new Error("refusing to apply: expect_sig (from the dry_run preview) is required");
      if (expectSig !== sig) {
        throw new Error(`workspace changed since preview: expected sig ${expectSig}, current ${sig}; re-run the dry_run preview and confirm again`);
      }
      const selected = new Set(matchIds);
      if (!applyAll) {
        const known = new Set(scanned.matches.map((m) => m.id));
        for (const id of selected) {
          if (!known.has(id)) throw new Error(`unknown match id: ${id}; re-run the dry_run preview — nothing applied`);
        }
      }
      const chosen = scanned.matches.filter((m) => applyAll || selected.has(m.id));
      if (chosen.length === 0) return { dry_run: false, applied: 0, files: [] } as Json;
      // Group by file; rebuild each affected line left-to-right from its
      // matches so offsets stay valid. Re-verify each file's hash against
      // the preview before writing.
      const byFile = new Map<string, WsReplaceMatch[]>();
      for (const m of chosen) {
        const arr = byFile.get(m.path) ?? [];
        arr.push(m);
        byFile.set(m.path, arr);
      }
      // Verify every touched file's hash BEFORE the first write: a late
      // mismatch must not leave earlier files already replaced.
      for (const path of byFile.keys()) {
        const current = all.find((m) => m.path === path);
        const previewed = scanned.files.find((f) => f.path === path);
        if (!current || !previewed || current.sha !== previewed.sha256) {
          throw new Error(`workspace changed since preview: ${path} hash moved; nothing applied`);
        }
      }
      const appliedFiles: Array<{ path: string; matches_applied: number; sha256: string }> = [];
      for (const [path, fileMatches] of byFile) {
        const current = all.find((m) => m.path === path)!;
        const lines = text(await readAll(s, current)).split("\n");
        const byLine = new Map<number, WsReplaceMatch[]>();
        for (const m of fileMatches) {
          const arr = byLine.get(m.line) ?? [];
          arr.push(m);
          byLine.set(m.line, arr);
        }
        for (const [lineNo, lineMatches] of byLine) {
          const original = lines[lineNo - 1] ?? "";
          let rebuilt = "";
          let cursor = 0;
          for (const m of [...lineMatches].sort((a, b) => a.col - b.col)) {
            rebuilt += original.slice(cursor, m.col) + m.replacement_text;
            cursor = m.col + m.match_text.length;
          }
          rebuilt += original.slice(cursor);
          lines[lineNo - 1] = rebuilt;
        }
        const { manifest } = await putFile(s, path, utf8(lines.join("\n")));
        appliedFiles.push({ path, matches_applied: fileMatches.length, sha256: manifest.sha });
      }
      return { dry_run: false, applied: chosen.length, truncated: scanned.truncated, files: appliedFiles } as Json;
    },
  },
];
