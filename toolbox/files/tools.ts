import { checkpointTools } from "./checkpoint.ts";
import { replaceTools } from "./replace.ts";
import { astFileTools } from "./ast-tools.ts";
import { fsReadTool } from "./read.ts";
import { excerpt } from "../check.ts";
import type { Diagnostic } from "../check.ts";
import { applyEdits } from "../edit.ts";
import type { Edit } from "../edit.ts";
import { store } from "../store.ts";
import { isGitignored, loadGitignoreRules } from "../gitignore.ts";
import type { Json, ToolSpec } from "../types.ts";
import { base64ToBytes, contentId, globToRegex, normalizePath, text, truncate, utf8 } from "../util.ts";
import { MAX_FILE, QUOTA_BYTES, allManifests, applyHunks, diagnosticFields, lineDiff, manifest, normalizeCodeBytes, precondition, putFile, quickCheck, quota, readAll, removeFile, workspaceSig } from "./store.ts";
import { isTestPath, testBeforeSourceRefusal } from "./order.ts";
import type { Manifest } from "./store.ts";

export const fileTools: ToolSpec[] = [
  fsReadTool,
  {
    name: "fs_write",
    kind: "files",
    aliases: ["write_file", "save_file", "create_file", "append_file"],
    // Chunked KV storage plus the post-write check make this a multi-round-trip
    // operation; the generic 4s default aborted real writes.
    timeoutMs: 30_000,
    description:
      "Create or replace a workspace file. Create source files before tests: creating a test file in a workspace with no source yet is refused; mode=append appends bytes. Smart/angled quotes in code documents are normalized to straight quotes on write. Parent directories are implicit. Use expect_sha256=\"new\" to create only, or a hash from fs_read to refuse stale writes. dry_run previews without writing; syntax_safe optionally refuses syntax errors. Unchanged bytes are a no-op. Returns bytes, lines, SHA-256 and diagnostics. Prefer fs_patch for existing-file edits. After writing app files, verify the rendered output via app_debug (visual.verdict ok — not completely black or white, no on-load CSP/security exceptions) before claiming the write succeeded or failed.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string", description: "File content (or base64 when encoding=base64)." },
        dry_run: { type: "boolean", default: false, description: "Preview byte count, hash, diff and syntax diagnostics without changing files, timestamps or quota." },
        syntax_safe: { type: "boolean", default: false, description: "Refuse a text write with syntax errors. Opt-in for compatibility; dry_run always previews diagnostics." },
        mode: { type: "string", enum: ["write", "append"], default: "write" },
        encoding: { type: "string", enum: ["utf8", "base64"], default: "utf8" },
        expect_sha256: { type: "string", description: "Write only if the file still has this hash (from fs_read/fs_write); \"new\" means it must not exist yet." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const path = normalizePath(String(args.path ?? ""));
      if (!path) throw new Error("path is required");
      if (typeof args.content !== "string") throw new Error("content is required and must be a string; resend the full file body");
      const incoming = String(args.encoding ?? "utf8") === "base64" ? base64ToBytes(String(args.content ?? "")) : utf8(String(args.content ?? ""));
      const existing = await manifest(s, path);
      precondition(path, args.expect_sha256, existing);
      // Source-before-tests: creating a test file in a workspace with
      // no source yet is refused; write the source first.
      if (!existing && args.dry_run !== true && isTestPath(path)) {
        const refusal = testBeforeSourceRefusal(path, (await allManifests(s)).map((m) => m.path));
        if (refusal) throw new Error(refusal);
      }
      const appending = String(args.mode ?? "write") === "append";
      const previewing = args.dry_run === true;
      // The previous bytes are only needed to append or to show a preview diff.
      // A plain overwrite must not pay for a full chunked re-read of the old
      // file: that read alone can outlast the write's deadline on large files.
      const prior = existing && (appending || previewing) ? await readAll(s, existing) : new Uint8Array();
      const merged = normalizeCodeBytes(path, appending
        ? (() => { const out = new Uint8Array(prior.length + incoming.length); out.set(prior); out.set(incoming, prior.length); return out; })()
        : incoming);
      if (merged.length > MAX_FILE) throw new Error(`file exceeds ${MAX_FILE} bytes`);
      const decoded = new TextDecoder().decode(merged);
      const diags = await quickCheck(s, path, decoded);
      if (args.syntax_safe === true && args.dry_run !== true && (diags ?? []).some((d) => d.severity === "error" && ["syntax", "json", "css"].includes(d.source))) throw new Error("write would introduce syntax errors; nothing written. Use dry_run to inspect diagnostics.");
      const sha256 = await contentId(merged);
      const changed = !existing || existing.sha !== sha256;
      // The line diff is O(lines²) and is only ever shown by a dry run; a real
      // write reports the hash and diagnostics instead.
      const preview = { path, changed, created: !existing, bytes: merged.length, sha256, previous_sha256: existing?.sha ?? null,
        diff: previewing ? truncate(lineDiff(text(prior).split("\n"), decoded.split("\n")), 6000) : "",
        ...diagnosticFields(diags, decoded) };
      if (args.dry_run === true) return { ...preview, dry_run: true };
      if (!changed) return { ...preview, lines: existing!.lines, mime: existing!.mime, total_workspace_bytes: (await quota(s)).bytes };
      ctx.signal.throwIfAborted();
      precondition(path, args.expect_sha256, await manifest(s, path));
      let written;
      try { written = await putFile(s, path, merged); }
      catch (e) {
        if (ctx.signal.aborted) throw e;
        written = await putFile(s, path, merged); // one retry: transient KV/edge failures must not lose a whole app write
      }
      const { manifest: entry, created } = written;
      const body = entry.binary ? null : text(merged);
      return {
        path, created, changed: true, previous_sha256: existing?.sha ?? null, bytes: entry.bytes, lines: entry.lines, sha256: entry.sha,
        mime: entry.mime, total_workspace_bytes: (await quota(s)).bytes,
        ...(body === null ? {} : diagnosticFields(diags, body)),
      };
    },
  },
  {
    name: "fs_list", parallelizable: true,
    kind: "files",
    aliases: ["list_files", "ls", "dir", "glob"],
    // Listing reads every manifest (and hashes them) over chunked KV storage.
    timeoutMs: 20_000,
    description:
      "List workspace files under a directory, optionally filtered by a glob (`*.md`, `src/**/*.ts`). Returns paths, sizes and timestamps, the directories implied by those files, and `sig`, a hash of the whole workspace's state.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", default: "", description: "Directory prefix; empty means the whole workspace." },
        glob: { type: "string", description: "Glob matched against the full path, e.g. **/*.md." },
        limit: { type: "integer", minimum: 1, maximum: 1000, default: 200 },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const prefix = normalizePath(String(args.path ?? ""));
      const glob = typeof args.glob === "string" && args.glob.trim() ? globToRegex(args.glob.trim()) : null;
      const limit = Math.max(1, Math.min(1000, Number(args.limit ?? 200)));
      const all = await allManifests(s);
      const sig = await workspaceSig(s, all);
      const rows = all
        .filter((m) => (!prefix || m.path === prefix || m.path.startsWith(prefix + "/")) && (!glob || glob.test(m.path)))
        .slice(0, limit)
        .map((m) => ({ path: m.path, bytes: m.bytes, lines: m.lines, mime: m.mime, mtime: new Date(m.mtime).toISOString() }));
      const dirs = [...new Set(rows.map((r) => r.path.split("/").slice(0, -1).join("/")).filter(Boolean))].sort();
      return { prefix: prefix || "/", count: rows.length, total_files: all.length, quota_bytes: QUOTA_BYTES, sig, dirs, files: rows };
    },
  },
  {
    name: "fs_grep", parallelizable: true,
    kind: "files",
    aliases: ["grep", "search_files", "search_code", "rg"],
    // Scans file bodies from KV, one file after another.
    timeoutMs: 30_000,
    description:
      "Regex search across workspace files, respecting .gitignore (respect_gitignore=false to include ignored files). Returns file, line number and matching text, with optional context lines. Use it to locate code before patching instead of reading whole files.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "JavaScript regular expression." },
        path: { type: "string", default: "", description: "Restrict to this directory prefix." },
        glob: { type: "string", description: "Restrict by glob, e.g. **/*.ts." },
        flags: { type: "string", default: "i", description: "Regex flags (i, m, s)." },
        context: { type: "integer", minimum: 0, maximum: 3, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        respect_gitignore: { type: "boolean", default: true },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const pattern = String(args.pattern ?? "");
      if (!pattern) throw new Error("pattern is required");
      const flags = String(args.flags ?? "i").replace(/[^ims]/g, "");
      const re = new RegExp(pattern, flags);
      const prefix = normalizePath(String(args.path ?? ""));
      const glob = typeof args.glob === "string" && args.glob.trim() ? globToRegex(args.glob.trim()) : null;
      const context = Math.max(0, Math.min(3, Number(args.context ?? 0)));
      const limit = Math.max(1, Math.min(200, Number(args.limit ?? 50)));
      const matches: Json[] = [];
      let scanned = 0;
      const manifests = await allManifests(s);
      const ignoreRules = args.respect_gitignore === false ? [] : await loadGitignoreRules(manifests, (m) => readAll(s, m));
      for (const m of manifests) {
        if (ignoreRules.length && isGitignored(m.path, ignoreRules)) continue;
        if (prefix && m.path !== prefix && !m.path.startsWith(prefix + "/")) continue;
        if (glob && !glob.test(m.path)) continue;
        if (m.binary || m.bytes > 512 * 1024) continue;
        scanned++;
        const bytes = await readAll(s, m);
        const lines = text(bytes).split("\n");
        for (let i = 0; i < lines.length; i++) {
          re.lastIndex = 0;
          if (!re.test(lines[i])) continue;
          matches.push({
            path: m.path,
            line: i + 1,
            text: truncate(lines[i], 400),
            ...(context > 0
              ? { before: lines.slice(Math.max(0, i - context), i).map((l) => truncate(l, 200)), after: lines.slice(i + 1, i + 1 + context).map((l) => truncate(l, 200)) }
              : {}),
          });
          if (matches.length >= limit) return { pattern, scanned, count: matches.length, truncated: true, matches };
        }
      }
      return { pattern, scanned, count: matches.length, truncated: false, matches };
    },
  },
  {
    name: "search_contents", parallelizable: true,
    kind: "files",
    aliases: ["search_content", "find_in_files", "search_all"],
    timeoutMs: 30_000,
    description:
      "Search file names AND file contents at a level: scope=project (path prefix), solution (every project in the workspace), chat (GitHub repos linked to this chat, under github/), or all (every level). Literal query by default; regex=true for a regular expression. Respects .gitignore unless respect_gitignore=false. Returns name matches and content matches with path, line and text.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to find in file names and contents." },
        scope: { type: "string", enum: ["project", "solution", "chat", "all"], default: "all" },
        path: { type: "string", default: "", description: "Project directory prefix when scope=project (e.g. github/acme-widgets)." },
        regex: { type: "boolean", default: false },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        respect_gitignore: { type: "boolean", default: true },
      },
      required: ["query"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const query = String(args.query ?? "");
      if (!query) throw new Error("query is required");
      const scope = ["project", "solution", "chat", "all"].includes(String(args.scope)) ? String(args.scope) : "all";
      const prefix = scope === "project" ? normalizePath(String(args.path ?? ""))
        : scope === "chat" ? "github" : "";
      const esc = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(args.regex === true ? query : esc, "i");
      const limit = Math.max(1, Math.min(200, Number(args.limit ?? 50)));
      const nameMatches: Json[] = [], contentMatches: Json[] = [];
      let scanned = 0, ignoredSkipped = 0;
      const manifests = await allManifests(s);
      const ignoreRules = args.respect_gitignore === false ? [] : await loadGitignoreRules(manifests, (m) => readAll(s, m));
      for (const m of manifests) {
        if (prefix && m.path !== prefix && !m.path.startsWith(prefix + "/")) continue;
        if (ignoreRules.length && isGitignored(m.path, ignoreRules)) { ignoredSkipped++; continue; }
        if (re.test(m.path) && nameMatches.length < limit) nameMatches.push({ path: m.path });
        if (m.binary || m.bytes > 512 * 1024 || contentMatches.length >= limit) continue;
        scanned++;
        const lines = text(await readAll(s, m)).split("\n");
        for (let i = 0; i < lines.length && contentMatches.length < limit; i++) {
          if (re.test(lines[i])) contentMatches.push({ path: m.path, line: i + 1, text: truncate(lines[i].trim(), 300) });
        }
      }
      return { query, scope, prefix: prefix || "/", scanned, gitignored_skipped: ignoredSkipped, name_matches: nameMatches, content_matches: contentMatches, truncated: contentMatches.length >= limit };
    },
  },
  {
    name: "fs_patch",
    kind: "files",
    aliases: ["fs_update", "update_file", "patch", "edit_file", "apply_patch", "str_replace", "modify_file"],
    // Same chunked read + rewrite + post-write check as fs_write.
    timeoutMs: 30_000,
    description:
      "Update one existing text file. Choose exactly one format: edits:[{old,new}] for literal replacements, edits:[{start_line,end_line,new}] for 1-based inclusive line edits, or patch for a unified diff with @@ hunks. Read first and pass expect_sha256; line edits require it. All edits must apply; missing, ambiguous or conflicting anchors write nothing. dry_run previews the diff. Newly introduced syntax errors are refused unless force=true. Returns applied edits, diff, diagnostics and the new hash. fs_update is an alias, not another tool.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        edits: {
          type: "array",
          description: "Array of edit objects only: either {old,new} replacements or {start_line,end_line,new} line ranges (1-based, inclusive; end_line = start_line - 1 inserts before start_line). Do not put prose or raw diff lines in edits; unified diff text belongs in patch.",
          items: {
            type: "object",
            description: "One edit object, e.g. {\"old\":\"exact current text\",\"new\":\"replacement\"}; never a prose instruction.",
            properties: {
              old: { type: "string", description: "Text from the expected version to replace; include enough surrounding code to identify one unique anchor." },
              new: { type: "string" },
              replace_all: { type: "boolean", default: false },
              start_line: { type: "integer", minimum: 1 },
              end_line: { type: "integer", minimum: 0 },
            },
            required: ["new"],
          },
        },
        patch: { type: "string", description: "Optional alternative to edits: a unified diff for this single file, including @@ hunks (standard ---/+++ headers are ignored). Choose this for a clear multi-line patch." },
        expect_sha256: { type: "string", description: "Apply only if the file still has this hash (from fs_read or the last write)." },
        fuzzy: { type: "number", minimum: 0, maximum: 1, default: 0.2, description: "Unified-diff anchor tolerance; higher values allow more text drift, with a safety cap. Exact unique content can re-anchor anywhere in the file." },
        force: { type: "boolean", default: false, description: "Write even if the edit introduces a syntax error." },
        dry_run: { type: "boolean", default: false },
      },
      required: ["path"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const path = normalizePath(String(args.path ?? ""));
      const m = await manifest(s, path);
      if (!m) throw new Error(`no such file: ${path}`);
      if (m.binary) throw new Error("refusing to patch a binary file");
      precondition(path, args.expect_sha256, m);
      const before = text(await readAll(s, m));
      let after = before;
      const applied: Json[] = [];

      if (Array.isArray(args.edits) && args.edits.length > 0 && typeof args.patch === "string" && args.patch.trim()) throw new Error("choose edits or patch, not both");
      if (Array.isArray(args.edits) && args.edits.length > 0) {
        const edits = (args.edits as Json[]).map((raw, i): Edit => {
          if (raw.start_line !== undefined || raw.end_line !== undefined) {
            if (!args.expect_sha256) throw new Error(`edit ${i}: line-range edits need expect_sha256 (from fs_read) so stale line numbers cannot land in the wrong place`);
            return { start_line: Number(raw.start_line), end_line: Number(raw.end_line ?? raw.start_line), new: String(raw.new ?? "") };
          }
          return { old: String(raw.old ?? ""), new: String(raw.new ?? ""), replace_all: raw.replace_all === true };
        });
        const result = applyEdits(before, edits);
        after = result.text;
        for (const r of result.reports) applied.push({ ...r });
      } else if (typeof args.patch === "string" && args.patch.trim()) {
        const result = applyHunks(before.split("\n"), args.patch, Number(args.fuzzy ?? 0.2));
        after = result.lines.join("\n");
        applied.push({ hunks: result.hunks, match: "diff", hunk_matches: result.matches });
      } else {
        throw new Error("provide `edits` or `patch`");
      }

      if (after === before) return { path, changed: false, sha256: m.sha, message: "edits produced no change (new text equals old)", diff: "" };
      const diff = lineDiff(before.split("\n"), after.split("\n"));
      const diags = await quickCheck(s, path, after);
      const syntax = (d: Diagnostic[] | null) => (d ?? []).filter((x) => x.severity === "error" && (x.source === "syntax" || x.source === "json" || x.source === "css"));
      const broke = syntax(diags);
      if (broke.length && args.force !== true) {
        const was = syntax(await quickCheck(s, path, before));
        if (!was.length) {
          const d = broke[0];
          throw new Error(`edit would break ${path}: ${d.message} at line ${d.line}:${d.col} — nothing written.\n${excerpt(after, d.line, 2)}\nFix the edit (or pass force=true to write it anyway).`);
        }
      }
      if (args.dry_run === true) return { path, changed: true, dry_run: true, applied, diff: truncate(diff, 6000), ...diagnosticFields(diags, after) };
      ctx.signal.throwIfAborted();
      precondition(path, args.expect_sha256, await manifest(s, path));
      const { manifest: entry } = await putFile(s, path, utf8(after));
      return { path, changed: true, bytes: entry.bytes, lines: entry.lines, sha256: entry.sha, applied, diff: truncate(diff, 6000), ...diagnosticFields(diags, after) };
    },
  },
  {
    name: "fs_move",
    kind: "files",
    aliases: ["fs_rename", "fs_mv", "rename_file", "move_file", "mv", "rename"],
    // Copies bytes chunk by chunk, and a directory move does it per file.
    timeoutMs: 30_000,
    argAliases: { oldpath: "from", old_path: "from", source: "from", src: "from", path: "from", newpath: "to", new_path: "to", destination: "to", dest: "to", target: "to" },
    description:
      "Move or rename a workspace file, or a whole directory (every file under it). Fails if a target exists unless overwrite=true. Content, binary or text, moves byte-for-byte.",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string", description: "Existing file or directory path." },
        to: { type: "string", description: "New path." },
        overwrite: { type: "boolean", default: false },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const from = normalizePath(String(args.from ?? ""));
      const to = normalizePath(String(args.to ?? ""));
      if (!from || !to) throw new Error("from and to are required");
      if (from === to) return { from, to, moved: 0 };
      const exact = await manifest(s, from);
      const pairs: Array<[Manifest, string]> = exact
        ? [[exact, to]]
        : (await allManifests(s)).filter((m) => m.path.startsWith(from + "/")).map((m) => [m, to + m.path.slice(from.length)]);
      if (pairs.length === 0) throw new Error(`no such file or directory: ${from}`);
      if (to.startsWith(from + "/")) throw new Error("cannot move a directory into itself");
      if (args.overwrite !== true) {
        for (const [, dst] of pairs) if (await manifest(s, dst)) throw new Error(`${dst} exists; pass overwrite=true`);
      }
      // Copy everything first, then delete: a failure part-way leaves the sources intact.
      for (const [m, dst] of pairs) await putFile(s, dst, await readAll(s, m));
      for (const [m] of pairs) await removeFile(s, m.path);
      return { from, to, moved: pairs.length, files: pairs.slice(0, 50).map(([m, dst]) => ({ from: m.path, to: dst })) };
    },
  },
  {
    name: "fs_delete",
    kind: "files",
    aliases: ["delete_file", "rm", "remove_file", "unlink"],
    // Recursive deletes remove every chunk of every file.
    timeoutMs: 30_000,
    description:
      "Delete a workspace file, or a whole directory with recursive=true. Returns how many files were removed and the reclaimed bytes.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        recursive: { type: "boolean", default: false },
      },
      required: ["path"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const path = normalizePath(String(args.path ?? ""));
      if (!path) throw new Error("refusing to delete the workspace root");
      const exact = await manifest(s, path);
      if (exact) {
        const bytes = exact.bytes;
        await removeFile(s, path);
        return { path, deleted: 1, bytes: bytes };
      }
      const children = (await allManifests(s)).filter((m) => m.path.startsWith(path + "/"));
      if (children.length === 0) throw new Error(`no such file or directory: ${path}`);
      if (args.recursive !== true) throw new Error(`${path} is a directory with ${children.length} files; pass recursive=true`);
      let bytes = 0;
      for (const m of children) { bytes += m.bytes; await removeFile(s, m.path); }
      return { path, deleted: children.length, bytes };
    },
  },
  ...checkpointTools,
  ...replaceTools,
  ...astFileTools,
];
