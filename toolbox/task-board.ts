// Shared task-board lifecycle: every delegated unit of work is created or
// resolved on the durable board, assigned to a named owner, marked active
// before it starts, and settled done/blocked when it ends. Team, workflow,
// and durable-workflow execution all go through here so tracking cannot be
// skipped by choosing a different orchestration tool.

import { store, type Store } from "./store.ts";
import { sha256Hex, ulid } from "./util.ts";
import type { ToolCaps } from "./types.ts";
import { evidenceKey, type TaskKind, type TaskTrait } from "./task-features.ts";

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
  /** Granular board: a phase task points at its feature; a feature has kind "feature". */
  parent_id?: string;
  kind?: TaskKind;
  /** Inferred from the work text: raises the bar for completion evidence. */
  traits?: TaskTrait[];
}

export const normalizeAssignee = (raw: unknown): string | undefined => {
  // Leading "@"s are display convention (the UI renders @name); stored
  // assignees are bare names so "@builder" does not render as "@@builder".
  const value = String(raw ?? "").trim().replace(/^@+/, "").trim().replace(/\s+/g, " ").slice(0, 80);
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

/** Duplicate prevention: one OPEN task per normalized title. The same
 *  work gets re-added from many paths — agent `task add` retries, queued
 *  requests, request decomposition, team/workflow tracking, file tasks —
 *  often with different notes/assignees, so identity is the title alone
 *  (case/whitespace/smart-quote/trailing-punctuation folded). Terminal
 *  (done/cancelled) tasks do not block a fresh task for recurring work.
 *  Creation claims the identity atomically via a marker key (CAS update)
 *  so concurrent creators converge on one task instead of racing a
 *  read-then-write; a board scan adopts pre-existing tasks that predate
 *  the marker. A duplicate create merges its metadata into the existing
 *  task and returns it — callers always get a usable id. */
export const taskDedupeKey = (title: string): string =>
  title.normalize("NFKC").toLowerCase()
    .replace(/[“”„]/g, '"').replace(/[‘’‚]/g, "'")
    .replace(/\s+/g, " ").trim()
    .replace(/^please\s+/, "")
    .replace(/[.!;:]+$/, "").trim();

export const isOpenTask = (t: BoardTask): boolean =>
  t.status === "pending" || t.status === "active" || t.status === "blocked";

export function findOpenDuplicate(list: BoardTask[], title: string, excludeId = ""): BoardTask | undefined {
  const key = taskDedupeKey(title);
  if (!key) return undefined;
  return list
    .filter((t) => t.id !== excludeId && isOpenTask(t) && taskDedupeKey(t.title) === key)
    .sort((a, b) => a.created - b.created)[0];
}

const listStoreTasks = async (s: Store): Promise<BoardTask[]> =>
  (await s.list<BoardTask>(["task"], { limit: 500 }))
    .map((r) => r.value)
    .filter((t) => t && typeof t.id === "string" && typeof t.title === "string" &&
      (isOpenTask(t) || t.status === "done" || t.status === "cancelled"));

/** Claim the dedupe identity for `candidateId`; returns the winning id
 *  (candidateId when this caller may create/adopt, otherwise the open
 *  task that already owns the title). `board` is the caller's already
 *  loaded board — passing it avoids a full KV scan per attempt (the
 *  whole-board scan only remains the contention fallback). */
async function claimTaskIdentity(s: Store, title: string, candidateId: string, board?: BoardTask[]): Promise<string> {
  const key = taskDedupeKey(title);
  if (!key) return candidateId; // punctuation-only title: no identity to claim
  const markerKey = ["task-dedupe", await sha256Hex(key)];
  let candidate = candidateId;
  for (let attempt = 0; attempt < 4; attempt++) {
    const marker = await s.get<{ id: string }>(markerKey);
    if (marker?.id && marker.id !== candidate) {
      // Winner may be between claim and put; give it a moment before
      // treating the marker as stale (deleted/terminal task).
      let owner = await s.get<BoardTask>(["task", marker.id]);
      for (let i = 0; !owner && i < 6; i++) {
        await new Promise((r) => setTimeout(r, 15));
        owner = await s.get<BoardTask>(["task", marker.id]);
      }
      if (owner && isOpenTask(owner)) return owner.id;
      // The winner may just be slow between claim and put (KV latency):
      // a fresh scan on this rare contended path adopts anything it put
      // late instead of claiming a second identity and duplicating.
      const late = findOpenDuplicate(await listStoreTasks(s), title);
      if (late) return late.id;
      const claimed = await s.update<{ id: string }>(markerKey, (cur) =>
        !cur || cur.id === marker.id ? { id: candidate } : cur);
      if (claimed.id === candidate) return candidate;
      continue; // someone else replaced the stale marker; re-check them
    }
    if (marker?.id === candidate) return candidate;
    // No marker: adopt a pre-existing open duplicate if one is on the
    // board, else claim for the candidate. The CAS makes concurrent
    // first-creators converge on a single winner.
    const existing = findOpenDuplicate(board ?? await listStoreTasks(s), title);
    if (existing) candidate = existing.id;
    const claimed = await s.update<{ id: string }>(markerKey, (cur) => cur ?? { id: candidate });
    if (claimed.id === candidate) return candidate;
  }
  // Contended beyond retries: fall back to the board scan rather than
  // creating a known duplicate.
  return findOpenDuplicate(await listStoreTasks(s), title)?.id ?? candidate;
}

export interface CreateBoardTaskInput {
  title: string;
  status?: TaskStatus;
  priority?: number;
  notes?: string;
  assignee?: string;
  depends_on?: string[];
  acceptance?: string[];
  verification?: Array<{ criterion: string; evidence: string }>;
  due?: number;
  parent_id?: string;
  kind?: TaskKind;
  traits?: TaskTrait[];
  now?: number;
  /** Apply the requested status to a duplicate (assignment semantics);
   *  otherwise a duplicate only advances pending → active. */
  applyStatusToDuplicate?: boolean;
  historyNote?: string;
}

/** Create a board task unless an open task with the same normalized
 *  title already exists, in which case merge into and return that task
 *  with `duplicate: true` (an explicit done/cancelled create settles
 *  the existing open task instead of adding a second record). */
export async function createBoardTask(
  s: Store,
  input: CreateBoardTaskInput,
  /** The caller's loaded board; lets the identity claim skip its own
   *  full-KV scan. Omit only when no board snapshot is at hand. */
  board?: BoardTask[],
): Promise<{ task: BoardTask; duplicate: boolean }> {
  const now = input.now ?? Date.now();
  const title = input.title.trim().replace(/\s+/g, " ").slice(0, 400) || "Assigned work";
  const status = input.status ?? "pending";
  const assignee = normalizeAssignee(input.assignee);
  const candidate: BoardTask = {
    id: ulid(now).slice(-12).toLowerCase(),
    title,
    status,
    priority: input.priority ?? 0,
    notes: (input.notes ?? "").slice(0, 4000),
    ...(assignee ? { assignee, assigned_at: now } : {}),
    ...(input.depends_on?.length ? { depends_on: [...new Set(input.depends_on)] } : {}),
    ...(input.acceptance?.length ? { acceptance: [...new Set(input.acceptance)].slice(0, 20) } : {}),
    ...(input.verification?.length ? { verification: input.verification } : {}),
    created: now,
    updated: now,
    ...(input.due !== undefined ? { due: input.due } : {}),
    ...(input.parent_id ? { parent_id: input.parent_id } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.traits?.length ? { traits: [...new Set(input.traits)] } : {}),
  };
  const winnerId = await claimTaskIdentity(s, title, candidate.id, board);
  if (winnerId === candidate.id) {
    const tracked = withTaskTransition(candidate, status, now, assignee, input.historyNote ?? (assignee ? `assigned to ${assignee}` : "created"));
    await s.put(["task", tracked.id], tracked);
    return { task: tracked, duplicate: false };
  }
  const existing = await s.get<BoardTask>(["task", winnerId]);
  if (!existing || !isOpenTask(existing)) {
    // Winner vanished/settled between claim and read: create fresh
    // under a new claim rather than resurrecting it.
    return createBoardTask(s, { ...input, now });
  }
  const notes = candidate.notes && !existing.notes.includes(candidate.notes)
    ? (existing.notes ? `${existing.notes}\n\n${candidate.notes}` : candidate.notes).slice(0, 4000)
    : existing.notes;
  const merged: BoardTask = {
    ...existing,
    priority: Math.max(existing.priority ?? 0, candidate.priority),
    notes,
    ...(existing.assignee ? {} : assignee ? { assignee, assigned_at: now } : {}),
    depends_on: [...new Set([...(existing.depends_on ?? []), ...(candidate.depends_on ?? [])])].filter((d) => d !== existing.id),
    acceptance: [...new Set([...(existing.acceptance ?? []), ...(candidate.acceptance ?? [])])].slice(0, 20),
    verification: [...new Map([...(existing.verification ?? []), ...(candidate.verification ?? [])]
      .map((v) => [v.criterion, v])).values()],
    ...(existing.due === undefined && candidate.due !== undefined ? { due: candidate.due } : {}),
    updated: now,
  };
  if (!merged.depends_on?.length) delete merged.depends_on;
  if (!merged.acceptance?.length) delete merged.acceptance;
  if (!merged.verification?.length) delete merged.verification;
  const nextStatus = status === "done" || status === "cancelled" || input.applyStatusToDuplicate
    ? status
    : existing.status === "pending" && status === "active" ? "active" : existing.status;
  const changed = JSON.stringify({ ...merged, updated: existing.updated }) !==
    JSON.stringify(existing) || nextStatus !== existing.status;
  if (!changed) return { task: existing, duplicate: true };
  const tracked = withTaskTransition(merged, nextStatus, now, merged.assignee,
    nextStatus !== existing.status ? `status ${nextStatus}` : "duplicate prevented; merged into existing task");
  await s.put(["task", tracked.id], tracked);
  return { task: tracked, duplicate: true };
}

/** Multi-part tasks: one board task per part. A task whose title/notes
 *  enumerate several parts — bullet/numbered lines, "Part title.: how
 *  it is proven" lines, and/or "acceptance: criterion" lines — is not
 *  one task with a wall of criteria; each part becomes its own task
 *  carrying its own acceptance criterion (paired by order when the
 *  counts match) so parts can be assigned, cancelled, and settled
 *  independently. A plain acceptance array on an otherwise single
 *  task does NOT split: that remains one task gated on all criteria. */
export interface TaskPart {
  title: string;
  notes: string;
  acceptance: string[];
}

const cleanPartText = (raw: string): string =>
  raw.replace(/\s+/g, " ").trim().replace(/[.。]+$/, "").trim();

export function splitTaskParts(input: {
  title: string;
  notes?: string;
  acceptance?: string[];
}): TaskPart[] | null {
  const text = [input.title, input.notes ?? ""].filter(Boolean).join("\n");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const acceptanceLines: string[] = [];
  const parts: Array<{ title: string; detail: string }> = [];
  const context: string[] = [];
  for (const line of lines) {
    const acc = /^acceptance\s*:\s*(.+)$/i.exec(line);
    if (acc) { acceptanceLines.push(cleanPartText(acc[1])); continue; }
    const bullet = /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(line);
    const body = bullet ? bullet[1] : line;
    // "Part title.: evidence" (or "Part title: evidence" inside a
    // bullet): left side is the part, right side how it is proven.
    const pair = /^(.{3,120}?)[.。]?\s*:\s+(.+)$/.exec(body);
    const isPartLine = bullet !== null ||
      (pair !== null && /[.。]\s*:/.test(body) && !/https?:/i.test(body));
    if (isPartLine) {
      parts.push(pair && !/^(?:https?|file)$/i.test(pair[1].trim())
        ? { title: cleanPartText(pair[1]), detail: pair[2].trim() }
        : { title: cleanPartText(body), detail: "" });
    } else {
      context.push(line);
    }
  }
  // Acceptance criteria alone (no enumerated parts) are the parts:
  // each criterion becomes a task titled by that criterion.
  const criteria = acceptanceLines.length ? acceptanceLines : [...(input.acceptance ?? [])];
  if (parts.length < 2) {
    if (acceptanceLines.length < 2) return null;
    for (const criterion of acceptanceLines) parts.push({ title: criterion, detail: "" });
  }
  const seen = new Set<string>();
  const unique = parts.filter((part) => {
    const key = taskDedupeKey(part.title);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (unique.length < 2) return null;
  const capped = unique.slice(0, 20);
  const overflow = unique.slice(20);
  const parent = context.join(" ").replace(/\s+/g, " ").trim().slice(0, 300);
  return capped.map((part, i) => {
    const acceptance: string[] = [];
    if (criteria.length === capped.length || criteria.length === unique.length) {
      if (criteria[i]) acceptance.push(criteria[i]);
    } else if (acceptanceLines.length) {
      // Enumerated criteria with mismatched counts: pair by order,
      // extras land on the last part so none is silently dropped.
      if (criteria[i]) acceptance.push(criteria[i]);
      if (i === capped.length - 1) acceptance.push(...criteria.slice(capped.length));
    } else if (criteria.length) {
      // A separate acceptance array that does not pair 1:1 is a global
      // gate: every part must satisfy it.
      acceptance.push(...criteria);
    }
    const notes = [
      `Part ${i + 1} of ${capped.length}${parent ? ` for: ${parent}` : ""}.`,
      part.detail,
      ...(i === capped.length - 1 && overflow.length
        ? [`Additional parts folded in: ${overflow.map((o) => o.title).join("; ")}`]
        : []),
    ].filter(Boolean).join("\n\n").slice(0, 4000);
    return {
      title: part.title.slice(0, 400),
      notes,
      acceptance: [...new Set(acceptance)].slice(0, 20),
    };
  });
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
        ...(input.depends_on?.length ? { depends_on: [...new Set([...(existing.depends_on ?? []), ...input.depends_on])].filter((d) => d !== existing.id) } : {}),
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
  const { task } = await createBoardTask(s, {
    title: input.title,
    status,
    notes: input.notes,
    assignee,
    depends_on: input.depends_on,
    now,
    applyStatusToDuplicate: true,
    historyNote: `assigned to ${assignee}`,
  });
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
    const missing: string[] = [];
    const mapped = acceptance.map((criterion) => {
      // A check counts when it restates the criterion (any case/spacing/
      // punctuation) and then answers it — "criterion: proof", "criterion
      // — proof", or the criterion verbatim.
      const ck = evidenceKey(criterion);
      const evidence = checks.find((check) => {
        const k = evidenceKey(check);
        return k === ck || (ck.length > 0 && k.startsWith(`${ck} `));
      });
      if (!evidence) missing.push(criterion);
      return evidence ? { criterion, evidence: evidence.slice(0, 500) } : null;
    }).filter((v): v is { criterion: string; evidence: string } => Boolean(v));
    if (missing.length) {
      blockers.push(`acceptance evidence missing: ${missing[0]} — a check must state the criterion and its proof (e.g. "${missing[0]}: <what was observed>")`);
      for (const c of missing.slice(1)) blockers.push(`acceptance evidence missing: ${c}`);
    }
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
  const { task, duplicate } = await createBoardTask(s, {
    title: text.title,
    status: "pending",
    notes: text.notes,
    acceptance: text.acceptance,
    assignee: "builder",
    now,
    historyNote: kind === "integrate" ? "new file created" : "file changed",
  });
  if (duplicate) {
    // An open task with this exact title already exists (agent-created
    // or a concurrent write): adopt it, refresh its notes to the
    // latest hash, and point the file marker at it.
    const next = { ...task, notes: text.notes, updated: now };
    await s.put(["task", next.id], next);
    await s.put(["task-file", kind, path], { id: next.id });
    return { id: next.id, kind, title: next.title, created: false };
  }
  if (kind === "references") {
    // Integrate task created concurrently after our open-check: it
    // already covers reference updates, so drop ours and use it.
    const integrate = await open("integrate");
    if (integrate && integrate.id !== task.id) {
      await s.del(["task", task.id]);
      const itext = fileTaskText("integrate", path, sha);
      const next = { ...integrate, notes: itext.notes, updated: now };
      await s.put(["task", next.id], next);
      return { id: next.id, kind: "integrate", title: next.title, created: false };
    }
  }
  await s.put(["task-file", kind, path], { id: task.id });
  return { id: task.id, kind, title: task.title, created: true };
}
