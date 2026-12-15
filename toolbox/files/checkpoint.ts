import { operationalNumber } from "../../engine/operational-settings.ts";
import { delBytes, getBytes, putBytes, store, throwIfForeign } from "../store.ts";
import type { Json, ToolSpec } from "../types.ts";
import { contentId, text, truncate, ulid } from "../util.ts";
import { QUOTA_BYTES, allManifests, lineDiff, putFile, readAll, removeFile, workspaceSig } from "./store.ts";
import type { Manifest } from "./store.ts";

interface WorkspaceSnapshot { id: string; label: string; sig: string; at: number; files: number; bytes: number }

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

export async function createSnapshot(s: ReturnType<typeof store>, label: string, now: number, protectedId = ""): Promise<WorkspaceSnapshot> {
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
    const chunks = await putBytes(s, ["checkpoint", id, "data", m.path], bytes, operationalNumber("KONO_CHECKPOINT_RETENTION_MS"));
    await s.put(["checkpoint", id, "files", m.path], { ...m, chunks }, operationalNumber("KONO_CHECKPOINT_RETENTION_MS"));
  }
  if (await workspaceSig(s, await allManifests(s)) !== sig) throw new Error("workspace changed while checkpointing; retry");
  await s.put(["checkpoint", "meta", id], snapshot, operationalNumber("KONO_CHECKPOINT_RETENTION_MS"));
  const existing = (await s.list<WorkspaceSnapshot>(["checkpoint", "meta"], { limit: 100 }))
    .map((x) => x.value).filter((x) => x?.id).sort((a, b) => b.at - a.at);
  const keep = new Set([id, protectedId].filter(Boolean));
  for (const entry of existing) {
    if (keep.has(entry.id)) continue;
    if (keep.size < MAX_SNAPSHOTS) keep.add(entry.id);
    else await deleteSnapshot(s, entry.id);
  }
  return snapshot;
}

export async function restoreSnapshot(s: ReturnType<typeof store>, id: string, expectedSig: string, withoutBackup = false): Promise<Json> {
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
  // Capture the pre-restore state before any destructive operations. This is
  // recoverability, not atomicity: concurrent writers can still race us.
  const backup = withoutBackup ? null : await createSnapshot(s, `Before restoring ${id}`, Date.now(), id);
  const beforeMutation = await allManifests(s);
  const beforeSig = await workspaceSig(s, beforeMutation);
  if (beforeSig !== currentSig || (backup && backup.sig !== currentSig)) {
    throw new Error(`workspace changed while preparing restore; nothing removed. List and confirm again${backup ? `; safety checkpoint ${backup.id}` : ""}`);
  }
  try {
    for (const m of beforeMutation) await removeFile(s, m.path);
    if ((await allManifests(s)).length) throw new Error("workspace changed during restore; refusing to reset quota");
    // A previous interrupted restore can leave quota inconsistent. After all
    // manifests are removed, reset it before writing the verified target.
    await s.put(["fs", "quota"], { bytes: 0, files: 0 });
    for (const file of payload) await putFile(s, file.path, file.bytes, { fileTask: false });
    const restored = await allManifests(s);
    const restoredSig = await workspaceSig(s, restored);
    if (restoredSig !== snapshot.sig) throw new Error("restored workspace signature does not match checkpoint");
    return { id, restored_files: payload.length, bytes: snapshot.bytes, sig: restoredSig, previous_sig: currentSig, safety_checkpoint: backup?.id ?? null };
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 200);
    throw new Error(`Restore may be partial: ${reason}. ${backup ? `Safety checkpoint ${backup.id} contains the pre-restore workspace. Obtain the current fs_list signature and restore that checkpoint; if the partial workspace cannot be backed up, explicitly set without_backup=true.` : "No safety checkpoint was created. Recover using an existing checkpoint."}`);
  }
}

export interface SnapshotFileDiff {
  path: string;
  status: "added" | "removed" | "modified";
  bytes_a?: number;
  bytes_b?: number;
  /** Unified diff for modified text files (same lineDiff fs_patch shows); omitted for binary files and when includeDiffs is false. */
  diff?: string;
}

/** Compare two snapshots by path + SHA: added / removed / modified, with a
 *  unified diff per modified text file. Read-only — nothing is restored.
 *  Binary files report the status without a diff. */
export async function diffSnapshots(
  s: ReturnType<typeof store>,
  idA: string,
  idB: string,
  includeDiffs = true,
): Promise<{ id_a: string; id_b: string; files: SnapshotFileDiff[] }> {
  const metaA = await s.get<WorkspaceSnapshot>(["checkpoint", "meta", idA]);
  if (!metaA) throw new Error(`checkpoint not found or expired: ${idA}`);
  const metaB = await s.get<WorkspaceSnapshot>(["checkpoint", "meta", idB]);
  if (!metaB) throw new Error(`checkpoint not found or expired: ${idB}`);
  const rowsA = await s.list<Manifest>(["checkpoint", idA, "files"], { limit: 2000 });
  const rowsB = await s.list<Manifest>(["checkpoint", idB, "files"], { limit: 2000 });
  const mapA = new Map<string, Manifest>();
  const mapB = new Map<string, Manifest>();
  for (const r of rowsA) { const p = String(r.key[0] ?? ""); if (p && r.value) mapA.set(p, r.value); }
  for (const r of rowsB) { const p = String(r.key[0] ?? ""); if (p && r.value) mapB.set(p, r.value); }
  const files: SnapshotFileDiff[] = [];
  const paths = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();
  for (const path of paths) {
    const a = mapA.get(path);
    const b = mapB.get(path);
    if (a && !b) { files.push({ path, status: "removed", bytes_a: a.bytes }); continue; }
    if (!a && b) { files.push({ path, status: "added", bytes_b: b.bytes }); continue; }
    if (!a || !b) continue;
    if (a.sha === b.sha) continue;
    const entry: SnapshotFileDiff = { path, status: "modified", bytes_a: a.bytes, bytes_b: b.bytes };
    if (includeDiffs && !a.binary && !b.binary) {
      const before = text(await getBytes(s, ["checkpoint", idA, "data", path], a.chunks));
      const after = text(await getBytes(s, ["checkpoint", idB, "data", path], b.chunks));
      entry.diff = truncate(lineDiff(before.split("\n"), after.split("\n")), 6000);
    }
    files.push(entry);
  }
  return { id_a: idA, id_b: idB, files };
}

export const checkpointTools: ToolSpec[] = [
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
      return { ...snapshot, expires_in_seconds: Math.floor(operationalNumber("KONO_CHECKPOINT_RETENTION_MS") / 1000) };
    },
  },
  {
    name: "ws_checkpoint_list", parallelizable: true,
    kind: "files",
    timeoutMs: 20_000,
    description: "List available workspace checkpoints, including automatic pre-restore safety checkpoints, newest first. Contents are not returned. Checkpoints expire after seven days and retention is limited.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    run: async (_args, ctx) => {
      const rows = await store(ctx.caps).list<WorkspaceSnapshot>(["checkpoint", "meta"], { limit: 100 });
      const checkpoints = rows.map((r) => r.value).filter((v) => v?.id).sort((a, b) => b.at - a.at);
      return { checkpoints, expires_in_seconds: Math.floor(operationalNumber("KONO_CHECKPOINT_RETENTION_MS") / 1000) };
    },
  },
  {
    name: "ws_checkpoint_diff", parallelizable: true,
    kind: "files",
    aliases: ["workspace_checkpoint_diff", "checkpoint_diff"],
    timeoutMs: 30_000,
    description: "Compare two workspace checkpoints (ws_checkpoint ids): files added, removed or modified, with unified diffs for modified text files. Read-only — nothing is restored or changed.",
    parameters: {
      type: "object",
      properties: {
        id_a: { type: "string", description: "Older checkpoint id from ws_checkpoint_list." },
        id_b: { type: "string", description: "Newer checkpoint id from ws_checkpoint_list." },
        include_diffs: { type: "boolean", default: true, description: "Include unified diffs for modified text files; false lists statuses only." },
      },
      required: ["id_a", "id_b"],
      additionalProperties: false,
    },
    run: async (args, ctx) => diffSnapshots(store(ctx.caps), String(args.id_a ?? ""), String(args.id_b ?? ""), args.include_diffs !== false),
  },
  {
    name: "ws_restore",
    kind: "files",
    aliases: ["workspace_restore", "workspace_rollback"],
    timeoutMs: 60_000,
    description: "Restore an earlier ws_checkpoint byte-for-byte. Destructive: requires expect_sig equal to the current fs_list workspace signature, and refuses if the workspace changed. Checkpoint integrity is verified before any files are removed. A pre-restore safety checkpoint is created unless explicitly disabled. This is not atomic; concurrent writers can race restore.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Checkpoint id returned by ws_checkpoint." },
        expect_sig: { type: "string", description: "Current workspace signature from fs_list; restore refuses on mismatch." },
        without_backup: { type: "boolean", description: "Explicitly skip the pre-restore safety checkpoint, only for recovery from a damaged workspace. Current data may be lost." },
      },
      required: ["id", "expect_sig"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = store(ctx.caps);
      const id = String(args.id ?? "");
      // Refusal, not silent-empty: a checkpoint that exists in another
      // namespace is denied with NAMESPACE_DENIED instead of "not found".
      if (!(await s.get(["checkpoint", "meta", id]))) await throwIfForeign(ctx.caps, ["checkpoint", "meta", id]);
      return restoreSnapshot(s, id, String(args.expect_sig ?? ""), args.without_backup === true);
    },
  },
];
