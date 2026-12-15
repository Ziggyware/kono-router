/** fs_move / fs_delete / fs_file_refs — see toolbox/files/references.ts. */
import { store } from "../store.ts";
import type { ToolSpec } from "../types.ts";
import { normalizePath } from "../util.ts";
import { allManifests, manifest, putFile, readAll, removeFile } from "./store.ts";
import type { Manifest } from "./store.ts";
import { prepareMoveReferences, readWorkspaceTexts, referenceGraph } from "./references.ts";

export const moveTools: ToolSpec[] = [
  {
    name: "fs_move",
    kind: "files",
    aliases: ["fs_rename", "fs_mv", "rename_file", "move_file", "mv", "rename"],
    // Copies bytes chunk by chunk, and a directory move does it per file.
    timeoutMs: 30_000,
    argAliases: { oldpath: "from", old_path: "from", source: "from", src: "from", path: "from", newpath: "to", new_path: "to", destination: "to", dest: "to", target: "to" },
    description:
      "Move or rename a workspace file, or a whole directory (every file under it). Fails if a target exists unless overwrite=true. References are updated everywhere: imports, HTML src/href, CSS url/@import, Markdown links and config paths pointing at moved files are rewritten, and relative references inside moved files are recomputed for their new directory (update_references=false opts out; rewrites reported as references_updated).",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string", description: "Existing file or directory path." },
        to: { type: "string", description: "New path." },
        overwrite: { type: "boolean", default: false },
        update_references: { type: "boolean", default: true, description: "Rewrite file references to/from the moved files." },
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
      // Plan reference rewrites from the pre-move snapshot, apply after.
      const applyRefs = args.update_references === false ? null : await prepareMoveReferences(s, pairs).catch(() => null);
      // Copy everything first, then delete: a failure part-way leaves the sources intact.
      for (const [m, dst] of pairs) await putFile(s, dst, await readAll(s, m), { fileTask: false });
      for (const [m] of pairs) await removeFile(s, m.path);
      let refReport: Record<string, unknown> = {};
      if (applyRefs) {
        try { refReport = { ...(await applyRefs()) }; }
        catch (e) { refReport = { references_error: e instanceof Error ? e.message : String(e) }; }
      }
      return { from, to, moved: pairs.length, files: pairs.slice(0, 50).map(([m, dst]) => ({ from: m.path, to: dst })), ...refReport };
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
  {
    name: "fs_file_refs", parallelizable: true,
    kind: "files",
    aliases: ["file_references", "fs_references", "references"],
    timeoutMs: 20_000,
    description:
      "Show the workspace file-reference graph: imports, HTML src/href, CSS url/@import, Markdown links and config paths, resolved to real files or flagged broken. With path, shows that file's outgoing references and every file that references it; without, summarizes all references and lists the broken ones. Renames (fs_move) and new files (fs_write) keep these references updated automatically.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File to inspect (outgoing + incoming references). Omit for the whole graph summary." },
        broken_only: { type: "boolean", default: false },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const { files, known, skipped } = await readWorkspaceTexts(s);
      if (skipped) return { references: [], broken: [], skipped };
      const graph = referenceGraph(files, known);
      const limit = Math.max(1, Math.min(500, Number(args.limit ?? 100)));
      const row = (r: (typeof graph)[number]) => ({ from: r.from, spec: r.spec, kind: r.kind, target: r.target, candidate: r.candidate, exists: r.exists });
      const broken = graph.filter((r) => !r.exists);
      const path = typeof args.path === "string" && args.path.trim() ? normalizePath(args.path.trim()) : "";
      if (path) {
        const outgoing = graph.filter((r) => r.from === path);
        const incoming = graph.filter((r) => r.target === path);
        return {
          path, exists: known.has(path),
          outgoing: (args.broken_only === true ? outgoing.filter((r) => !r.exists) : outgoing).slice(0, limit).map(row),
          incoming: incoming.slice(0, limit).map(row),
          outgoing_count: outgoing.length, incoming_count: incoming.length,
          broken_count: outgoing.filter((r) => !r.exists).length,
        };
      }
      return {
        files: known.size, references: graph.length, broken_count: broken.length,
        broken: broken.slice(0, limit).map(row),
        ...(args.broken_only === true ? {} : { all: graph.slice(0, limit).map(row) }),
      };
    },
  },
];
