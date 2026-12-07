import { astFileTools } from "./ast-tools.ts";
import { excerpt } from "../check.ts";
import type { Diagnostic } from "../check.ts";
import { applyEdits } from "../edit.ts";
import type { Edit } from "../edit.ts";
import { delBytes, getBytes, putBytes, store } from "../store.ts";
import type { Json, ToolSpec } from "../types.ts";
import { base64ToBytes, bytesToBase64, contentId, globToRegex, normalizePath, ulid, text, truncate, utf8 } from "../util.ts";
import { MAX_FILE, QUOTA_BYTES, allManifests, applyHunks, decode, diagnosticFields, lineDiff, manifest, precondition, putFile, quickCheck, quota, readAll, removeFile, workspaceSig } from "./store.ts";
import type { Manifest } from "./store.ts";

interface WorkspaceSnapshot { id: string; label: string; sig: string; at: number; files: number; bytes: number }
const SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SNAPSHOTS = 5;

async function deleteSnapshot(s: ReturnType<typeof store>, id: string): Promise<void> {
  const rows = await s.list<Manifest>(["checkpoint", id, "files"], { limit: 2000 });
  for (const { key, value } of rows) {
    const path = String(key[0] ?? "");
    if (path && value?.chunks) await delBytes(s, ["checkpoint", id, "data", path], value.chunks);
    if (path) await s.del(["checkpoint", id, "files", path]);
  }
  await s.del(["checkpoint", "meta", id]);
}

async function createSnapshot(s: ReturnType<typeof store>, label: string, now: number): Promise<WorkspaceSnapshot> {
  const all = await allManifests(s);
  const sig = await workspaceSig(s, all);
  const id = ulid(now).toLowerCase();
  const snapshot: WorkspaceSnapshot = {
    id, label: label.trim().slice(0, 120), sig, at: now, files: all.length,
    bytes: all.reduce((sum, m) => sum + m.bytes, 0),
  };
  if (snapshot.bytes > QUOTA_BYTES) throw new Error("workspace exceeds the snapshot size limit");
  for (const m of all) {
    const bytes = await readAll(s, m);
    if (await contentId(bytes) !== m.sha) throw new Error(`workspace changed while checkpointing ${m.path}; retry`);
    const chunks = await putBytes(s, ["checkpoint", id, "data", m.path], bytes, SNAPSHOT_TTL_MS);
    await s.put(["checkpoint", id, "files", m.path], { ...m, chunks }, SNAPSHOT_TTL_MS);
  }
  await s.put(["checkpoint", "meta", id], snapshot, SNAPSHOT_TTL_MS);
  const existing = (await s.list<WorkspaceSnapshot>(["checkpoint", "meta"], { limit: 100 }))
    .map((x) => x.value).filter((x) => x?.id).sort((a, b) => b.at - a.at);
  for (const stale of existing.slice(MAX_SNAPSHOTS)) await deleteSnapshot(s, stale.id);
  return snapshot;
}

async function restoreSnapshot(s: ReturnType<typeof store>, id: string, expectedSig: string): Promise<Json> {
  const snapshot = await s.get<WorkspaceSnapshot>(["checkpoint", "meta", id]);
  if (!snapshot) throw new Error(`checkpoint not found or expired: ${id}`);
  const current = await allManifests(s);
  const currentSig = await workspaceSig(s, current);
  if (!expectedSig || expectedSig !== currentSig) {
    throw new Error(`workspace changed since confirmation: expected sig ${expectedSig || "(missing)"}, current ${currentSig}; list the workspace and confirm again`);
  }
  const rows = await s.list<Manifest>(["checkpoint", id, "files"], { limit: 2000 });
  if (rows.length !== snapshot.files) throw new Error(`checkpoint is incomplete: expected ${snapshot.files} files, found ${rows.length}`);
  const payload: Array<{ path: string; bytes: Uint8Array; expectedSha: string }> = [];
  for (const { key, value } of rows) {
    const path = String(key[0] ?? "");
    if (!path || value.path !== path) throw new Error("checkpoint contains an invalid path");
    const bytes = await getBytes(s, ["checkpoint", id, "data", path], value.chunks);
    if (bytes.length !== value.bytes || await contentId(bytes) !== value.sha) throw new Error(`checkpoint integrity check failed for ${path}`);
    payload.push({ path, bytes, expectedSha: value.sha });
  }
  const reconstructed = payload.map(({ path, bytes, expectedSha }) => ({ path, sha: expectedSha, bytes: bytes.length })) as Manifest[];
  if (await workspaceSig(s, reconstructed) !== snapshot.sig) throw new Error("checkpoint signature mismatch; refusing restore");
  for (const m of current) await removeFile(s, m.path);
  for (const file of payload) await putFile(s, file.path, file.bytes);
  const restored = await allManifests(s);
  const restoredSig = await workspaceSig(s, restored);
  if (restoredSig !== snapshot.sig) throw new Error("restore completed with a signature mismatch; workspace may be partially restored");
  return { id, restored_files: payload.length, bytes: snapshot.bytes, sig: restoredSig, previous_sig: currentSig };
}

export const fileTools: ToolSpec[] = [
  {
    name: "fs_read",
    kind: "files",
    aliases: ["read_file", "cat", "open_file", "file_read"],
    description:
      "Read a file from the durable workspace. Supports line ranges (offset/limit) for large files and reports size, line count and content hash so later patches can be verified. Binary files come back as base64.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path, e.g. notes/todo.md." },
        offset: { type: "integer", minimum: 1, default: 1, description: "First line to return (1-based)." },
        limit: { type: "integer", minimum: 1, maximum: 5000, default: 2000, description: "Maximum lines to return." },
        encoding: { type: "string", enum: ["auto", "utf8", "base64"], default: "auto" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const path = normalizePath(String(args.path ?? ""));
      const m = await manifest(s, path);
      if (!m) throw new Error(`no such file: ${path}`);
      const bytes = await readAll(s, m);
      const decoded = decode(bytes);
      const encoding = String(args.encoding ?? "auto");
      if (encoding === "base64" || (encoding === "auto" && decoded.binary)) {
        return { path, bytes: m.bytes, mime: m.mime, binary: true, sha256: m.sha, encoding: "base64", content: bytesToBase64(bytes).slice(0, 400_000) };
      }
      const lines = decoded.text.split("\n");
      const offset = Math.max(1, Number(args.offset ?? 1));
      const limit = Math.max(1, Math.min(5000, Number(args.limit ?? 2000)));
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      return {
        path,
        mime: m.mime,
        bytes: m.bytes,
        lines: lines.length,
        start_line: offset,
        end_line: Math.min(lines.length, offset + slice.length - 1),
        sha256: m.sha,
        mtime: new Date(m.mtime).toISOString(),
        truncated: offset - 1 + slice.length < lines.length,
        content: slice.join("\n"),
      };
    },
  },
  {
    name: "fs_write",
    kind: "files",
    aliases: ["write_file", "save_file", "create_file", "append_file"],
    description:
      "Create, overwrite or append a file in the durable workspace. Parent directories are implicit. Returns byte count, line count and SHA-256 — keep the hash if you intend to patch the file later.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string", description: "File content (or base64 when encoding=base64)." },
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
      const incoming = String(args.encoding ?? "utf8") === "base64" ? base64ToBytes(String(args.content ?? "")) : utf8(String(args.content ?? ""));
      const existing = await manifest(s, path);
      precondition(path, args.expect_sha256, existing);
      const prior = existing ? await readAll(s, existing) : new Uint8Array();
      const merged = String(args.mode ?? "write") === "append"
        ? (() => { const out = new Uint8Array(prior.length + incoming.length); out.set(prior); out.set(incoming, prior.length); return out; })()
        : incoming;
      if (merged.length > MAX_FILE) throw new Error(`file exceeds ${MAX_FILE} bytes`);
      const { manifest: entry, created } = await putFile(s, path, merged);
      const body = entry.binary ? null : text(merged);
      return {
        path, created, bytes: entry.bytes, lines: entry.lines, sha256: entry.sha,
        mime: entry.mime, total_workspace_bytes: (await quota(s)).bytes,
        ...(body === null ? {} : diagnosticFields(await quickCheck(s, path, body), body)),
      };
    },
  },
  {
    name: "fs_list",
    kind: "files",
    aliases: ["list_files", "ls", "dir", "glob"],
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
    name: "fs_grep",
    kind: "files",
    aliases: ["grep", "search_files", "search_code", "rg"],
    description:
      "Regex search across workspace files. Returns file, line number and matching text, with optional context lines. Use it to locate code before patching instead of reading whole files.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "JavaScript regular expression." },
        path: { type: "string", default: "", description: "Restrict to this directory prefix." },
        glob: { type: "string", description: "Restrict by glob, e.g. **/*.ts." },
        flags: { type: "string", default: "i", description: "Regex flags (i, m, s)." },
        context: { type: "integer", minimum: 0, maximum: 3, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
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
      for (const m of await allManifests(s)) {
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
    name: "fs_patch",
    kind: "files",
    aliases: ["patch", "edit_file", "apply_patch", "str_replace", "modify_file"],
    description:
      "Update one existing workspace file using either `edits` or `patch`. `edits` must be an array of JSON objects, never plain-language strings: use `{old,new}` for small text replacements or `{start_line,end_line,new}` with expect_sha256 for line ranges. Exact and whitespace-only matches are preferred; a unique high-confidence near-match may be merged while preserving unrelated changes. Ambiguous or conflicting anchors are refused. For multi-line changes, put a unified diff string with @@ hunks in `patch`, not in `edits`; hunk line numbers are hints and unique content is searched across the file. If an anchor is missing, re-read the current path and rebuild the edit from exact current text; do not retry the same stale anchor. Pass a fresh expect_sha256 from fs_read to refuse a stale write. Atomic: nothing is written unless every edit/hunk applies, and a new syntax error is refused unless force=true. Returns an applied summary, resulting diff, new sha256, and syntax diagnostics.",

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
      const { manifest: entry } = await putFile(s, path, utf8(after));
      return { path, changed: true, bytes: entry.bytes, lines: entry.lines, sha256: entry.sha, applied, diff: truncate(diff, 6000), ...diagnosticFields(diags, after) };
    },
  },
  {
    name: "fs_move",
    kind: "files",
    aliases: ["fs_rename", "fs_mv", "rename_file", "move_file", "mv", "rename"],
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
  {
    name: "ws_checkpoint",
    kind: "files",
    aliases: ["workspace_checkpoint", "workspace_snapshot"],
    timeoutMs: 30_000,
    description: "Create a tenant-private, seven-day checkpoint of every workspace file. Keeps the five newest checkpoints; returns an id and workspace signature. Use before risky multi-file work.",
    parameters: {
      type: "object",
      properties: { label: { type: "string", maxLength: 120 } },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const snapshot = await createSnapshot(store(ctx.caps), String(args.label ?? ""), ctx.now);
      return { ...snapshot, expires_in_seconds: Math.floor(SNAPSHOT_TTL_MS / 1000) };
    },
  },
  {
    name: "ws_restore",
    kind: "files",
    aliases: ["workspace_restore", "workspace_rollback"],
    timeoutMs: 60_000,
    description: "Restore an earlier ws_checkpoint byte-for-byte. Destructive: requires expect_sig equal to the current fs_list workspace signature, and refuses if the workspace changed. Checkpoint integrity is verified before any files are removed.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Checkpoint id returned by ws_checkpoint." },
        expect_sig: { type: "string", description: "Current workspace signature from fs_list; restore refuses on mismatch." },
      },
      required: ["id", "expect_sig"],
      additionalProperties: false,
    },
    run: async (args, ctx) => restoreSnapshot(store(ctx.caps), String(args.id ?? ""), String(args.expect_sig ?? "")),
  },
  ...astFileTools,
];
