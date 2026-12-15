// Shared task-board lifecycle: every delegated unit of work is created or
// resolved on the durable board, assigned to a named owner, marked active
// before it starts, and settled done/blocked when it ends. Team, workflow,
// and durable-workflow execution all go through here so tracking cannot be
// skipped by choosing a different orchestration tool.

import { store, type Store } from "./store.ts";
import { ulid } from "./util.ts";
import type { ToolCaps } from "./types.ts";

export type TaskStatus = "pending" | "active" | "blocked" | "done" | "cancelled";
export interface TaskHistoryEntry {
  status: TaskStatus;
  assignee?: string;
  at: number;
  note?: string;
}
export interface BoardTask {
  id: string;
  title: string;
  status: TaskStatus;
  priority: number;
  notes: string;
  assignee?: string;
  assigned_at?: number;
  history?: TaskHistoryEntry[];
  depends_on?: string[];
  acceptance?: string[];
  verification?: Array<{ criterion: string; evidence: string }>;
  created: number;
  updated: number;
  due?: number;
}

export const normalizeAssignee = (raw: unknown): string | undefined => {
  const value = String(raw ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
  return value || undefined;
};

export function withTaskTransition(
  task: BoardTask,
  status: TaskStatus,
  at: number,
  assignee?: string,
  note?: string,
): BoardTask {
  const owner = normalizeAssignee(assignee) ?? task.assignee;
  const entry: TaskHistoryEntry = {
    status,
    ...(owner ? { assignee: owner } : {}),
    at,
    ...(note?.trim() ? { note: note.trim().slice(0, 300) } : {}),
  };
  return {
    ...task,
    status,
    ...(owner ? { assignee: owner, assigned_at: owner === task.assignee ? task.assigned_at ?? at : at } : {}),
    history: [...(task.history ?? []), entry].slice(-20),
    updated: at,
  };
}

export async function loadBoardTasks(caps: ToolCaps): Promise<BoardTask[]> {
  return (await store(caps).list<BoardTask>(["task"], { limit: 500 }))
    .map((r) => r.value)
    .filter((t) => t && typeof t.id === "string" && typeof t.title === "string" &&
      (t.status === "pending" || t.status === "active" || t.status === "blocked" || t.status === "done" || t.status === "cancelled"));
}

export function findBoardTask(list: BoardTask[], id: string): BoardTask | undefined {
  // An empty prefix matches every task; it must match none.
  if (!id || !id.trim()) return undefined;
  const exact = list.find((t) => t.id === id);
  if (exact) return exact;
  const matches = list.filter((t) => t.id.startsWith(id));
  if (matches.length > 1) throw new Error(`id prefix "${id}" is ambiguous`);
  return matches[0];
}

/** Create a task, or assign/activate the referenced existing task. */
export async function ensureAssignedTask(
  caps: ToolCaps,
  input: {
    id?: string;
    title: string;
    assignee: string;
    status?: TaskStatus;
    notes?: string;
    depends_on?: string[];
    now?: number;
  },
): Promise<BoardTask> {
  const s = store(caps);
  const now = input.now ?? Date.now();
  const assignee = normalizeAssignee(input.assignee) ?? "lead";
  const status = input.status ?? "active";
  if (input.id) {
    const existing = findBoardTask(await loadBoardTasks(caps), input.id);
    if (!existing) throw new Error(`no task matches "${input.id}"`);
    const next = withTaskTransition(
      {
        ...existing,
        ...(input.depends_on?.length ? { depends_on: [...new Set([...(existing.depends_on ?? []), ...input.depends_on])] } : {}),
        ...(input.notes ? { notes: input.notes.slice(0, 4000) } : {}),
      },
      (existing.status === "done" || existing.status === "cancelled") && status !== existing.status ? existing.status : status,
      now,
      assignee,
      `assigned to ${assignee}`,
    );
    await s.put(["task", next.id], next);
    return next;
  }
  const task = withTaskTransition({
    id: ulid(now).slice(-12).toLowerCase(),
    title: input.title.trim().replace(/\s+/g, " ").slice(0, 400) || "Assigned work",
    status,
    priority: 0,
    notes: (input.notes ?? "").slice(0, 4000),
    ...(input.depends_on?.length ? { depends_on: input.depends_on } : {}),
    created: now,
    updated: now,
  }, status, now, assignee, `assigned to ${assignee}`);
  await s.put(["task", task.id], task);
  return task;
}

export async function markBoardTask(
  caps: ToolCaps,
  id: string,
  status: TaskStatus,
  assignee?: string,
  note?: string,
): Promise<BoardTask | null> {
  const existing = findBoardTask(await loadBoardTasks(caps), id);
  if (!existing) return null;
  const next = withTaskTransition(existing, status, Date.now(), assignee, note);
  await store(caps).put(["task", next.id], next);
  return next;
}

/** Settle from an agent report; dependencies and acceptance evidence can
 *  still block a claimed completion. */
export async function settleBoardTask(
  caps: ToolCaps,
  id: string,
  input: { ok: boolean; assignee: string; checks?: string[]; error?: string; open?: string[] },
): Promise<{ id: string; title: string; status: TaskStatus; assignee?: string } | null> {
  const list = await loadBoardTasks(caps);
  const existing = findBoardTask(list, id);
  if (!existing) return null;
  // A user-cancelled task stays cancelled; a late agent report must not
  // resurrect it to done/blocked.
  if (existing.status === "cancelled") return { id: existing.id, title: existing.title, status: existing.status, ...(existing.assignee ? { assignee: existing.assignee } : {}) };
  const checks = (input.checks ?? []).filter((c) => typeof c === "string" && c.trim());
  const blockers: string[] = [];
  let status: TaskStatus = input.ok ? "done" : "blocked";
  let verification = existing.verification;
  if (status === "done") {
    for (const dep of existing.depends_on ?? []) {
      if (findBoardTask(list, dep)?.status !== "done") blockers.push(`dependency incomplete: ${dep}`);
    }
    const acceptance = existing.acceptance ?? [];
    const mapped = acceptance.map((criterion) => {
      const evidence = checks.find((check) =>
        check.trim().toLowerCase() === criterion.trim().toLowerCase() ||
        check.trim().toLowerCase().startsWith(`${criterion.trim().toLowerCase()}:`)
      );
      if (!evidence) blockers.push(`acceptance evidence missing: ${criterion}`);
      return evidence ? { criterion, evidence: evidence.slice(0, 500) } : null;
    }).filter((v): v is { criterion: string; evidence: string } => Boolean(v));
    if (acceptance.length && !blockers.length) verification = mapped;
    if (blockers.length) status = "blocked";
  }
  const note = blockers.length
    ? `${input.assignee} blocked: ${blockers.join("; ")}`
    : input.ok
    ? `${input.assignee}: ${checks.slice(0, 2).join("; ") || "reported complete"}`
    : `${input.assignee} failed: ${(input.error ?? input.open?.find(Boolean) ?? "no report").slice(0, 300)}`;
  const next = withTaskTransition(
    { ...existing, notes: note.slice(0, 4000), ...(verification ? { verification } : {}) },
    status,
    Date.now(),
    input.assignee,
    note,
  );
  await store(caps).put(["task", next.id], next);
  return { id: next.id, title: next.title, status: next.status, ...(next.assignee ? { assignee: next.assignee } : {}) };
}

/** File-lifecycle tasks: a newly created file gets an "integrate" task,
 *  a changed file gets an "update references" task. One open task per
 *  (kind, path) — repeated edits refresh the existing task's notes with
 *  the latest hash instead of spamming the board; a terminal
 *  (done/cancelled) task is replaced by a fresh one on the next change.
 *  An open integrate task already covers reference updates, so a change
 *  while it is open does not add a second task. Generated/vendored
 *  paths never get tasks. Marker keys make this O(1) per write instead
 *  of scanning the board. */
export type FileTaskKind = "integrate" | "references";
const FILE_TASK_SKIP =
  /(^|\/)(?:node_modules|\.git|CODE_INDEX)\/|\.min\.[^.]+$|(^|\/)(?:deno\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|checkin-manifest\.bin)$/;
export const fileTaskSkipped = (path: string): boolean => FILE_TASK_SKIP.test(path);

const fileTaskText = (kind: FileTaskKind, path: string, sha: string) =>
  kind === "integrate"
    ? {
      title: `Integrate new file ${path}`,
      notes: `New file created: ${path} (sha ${sha.slice(0, 12)}). Wire it into the project: import/reference/link it from its entry point, route, index, or manifest where appropriate — or record why it is intentionally standalone. Check fs_file_refs for broken references naming it, then run the relevant checks/tests.`,
      acceptance: [
        `${path} is referenced from its entry point/index/manifest, or explicitly standalone`,
        `fs_file_refs shows no broken references for ${path}`,
        "relevant checks/tests pass",
      ],
    }
    : {
      title: `Update references for changed file ${path}`,
      notes: `File changed: ${path} (sha ${sha.slice(0, 12)}). Verify every reference to and from it still resolves and matches the new content (imports, HTML src/href, CSS url/@import, markdown links, config paths, docs). Use fs_file_refs on ${path}; fix anything stale, then run the relevant checks/tests.`,
      acceptance: [
        `all references to/from ${path} resolve (fs_file_refs clean)`,
        "referrers updated for any renamed/removed exports or changed behavior",
        "relevant checks/tests pass",
      ],
    };

export async function ensureFileTask(
  s: Store,
  kind: FileTaskKind,
  path: string,
  sha: string,
): Promise<{ id: string; kind: FileTaskKind; title: string; created: boolean } | null> {
  if (!path || fileTaskSkipped(path)) return null;
  const open = async (k: FileTaskKind): Promise<BoardTask | null> => {
    const marker = await s.get<{ id: string }>(["task-file", k, path]);
    if (!marker?.id) return null;
    const task = await s.get<BoardTask>(["task", marker.id]);
    return task && task.status !== "done" && task.status !== "cancelled" ? task : null;
  };
  const existing = await open(kind) ?? (kind === "references" ? await open("integrate") : null);
  const now = Date.now();
  if (existing) {
    const text = fileTaskText(existing.title.startsWith("Integrate") ? "integrate" : "references", path, sha);
    const next = { ...existing, notes: text.notes, updated: now };
    await s.put(["task", next.id], next);
    return { id: next.id, kind: existing.title.startsWith("Integrate") ? "integrate" : kind, title: next.title, created: false };
  }
  const text = fileTaskText(kind, path, sha);
  const task = withTaskTransition({
    id: ulid(now).slice(-12).toLowerCase(),
    title: text.title.slice(0, 400),
    status: "pending",
    priority: 0,
    notes: text.notes,
    acceptance: text.acceptance,
    created: now,
    updated: now,
  }, "pending", now, "builder", kind === "integrate" ? "new file created" : "file changed");
  await s.put(["task", task.id], task);
  await s.put(["task-file", kind, path], { id: task.id });
  return { id: task.id, kind, title: task.title, created: true };
}
