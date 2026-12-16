// A durable task board. Agents that plan without externalising the plan drift;
// this gives them one call to write the plan down, one to advance it, and one to
// read it back after a context reset. Statuses are a small state machine, not
// free text, so "what is next?" has a deterministic answer.

import { store } from "./store.ts";
import { truncate, ulid } from "./util.ts";
import type { Json, ToolSpec } from "./types.ts";
import { createBoardTask, findOpenDuplicate, normalizeAssignee, splitTaskParts, taskDedupeKey, withTaskTransition, type BoardTask } from "./task-board.ts";

type Status = "pending" | "active" | "blocked" | "done" | "cancelled";
const ORDER: Record<Status, number> = {
  active: 0,
  pending: 1,
  blocked: 2,
  done: 3,
  cancelled: 4,
};

type Task = BoardTask;

const tasks = (ctx: Parameters<ToolSpec["run"]>[1]) => store(ctx.caps);

export const taskTools: ToolSpec[] = [
  {
    name: "task",
    kind: "task",
    // KV-backed board: list/cancel under lock contention routinely
    // exceeds the 4s registry default and timed out mid-cancel.
    timeoutMs: 120_000,
    aliases: ["todo", "plan", "task_board", "checklist"],
    description:
      "A durable task board for multi-step work. add creates a task — a multi-part task (enumerated part lines and/or acceptance: lines in title/notes) is split into one task per part, each with its own acceptance criterion, returned as parts[]; if an open task with the same title already exists it merges into and returns that task with duplicate:true instead of creating a second one, assign names its owner and activates it, update moves it between pending/active/blocked/done/cancelled or edits it, cancel marks a task cancelled by the user (terminal; do not work on it), list returns the board with the next action first, clear removes finished tasks. Use it to externalise a plan before a long tool-using run and to report progress precisely.",
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["add", "assign", "update", "cancel", "list", "clear"],
          default: "list",
        },
        id: { type: "string", description: "Task id (or a unique prefix)." },
        title: { type: "string" },
        assignee: { type: "string", description: "Named owner responsible for this task (lead, builder, tester, reviewer, or a person/agent name)." },
        status: {
          type: "string",
          enum: ["pending", "active", "blocked", "done", "cancelled"],
        },
        priority: {
          type: "integer",
          minimum: 0,
          maximum: 3,
          description: "0 = normal, 1 = high, 2 = urgent, 3 = critical.",
        },
        notes: { type: "string" },
        depends_on: {
          type: "array",
          maxItems: 50,
          items: { type: "string", minLength: 1, maxLength: 20 },
          description:
            "Task ids that must be done before this task is actionable.",
        },
        acceptance: {
          type: "array",
          maxItems: 20,
          items: { type: "string", minLength: 1, maxLength: 240 },
          description:
            "Explicit completion criteria. If set, status=done requires evidence for every criterion.",
        },
        verification: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              criterion: { type: "string", minLength: 1, maxLength: 240 },
              evidence: { type: "string", minLength: 1, maxLength: 500 },
            },
            required: ["criterion", "evidence"],
            additionalProperties: false,
          },
          description:
            "Evidence for each acceptance criterion (for example, a passing test name or artifact path); this is recorded agent/user-supplied evidence, not independently executed by the board.",
        },
        due: { type: "string", description: "ISO-8601 due date." },
        split_parts: { type: "boolean", default: true, description: "Split a multi-part add (enumerated parts/acceptance lines) into one task per part. Set false only for a genuinely single task whose notes merely list detail." },
        include_done: { type: "boolean", default: false },
        timeout_ms: { type: "integer", minimum: 1000, maximum: 900000, default: 120000, description: "Execution deadline for this call (default 120000)." },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Max tasks returned by list (default 100); truncated flag names any cut." },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = tasks(ctx);
      const op = String(args.op ?? "list");
      if (!["add", "assign", "update", "cancel", "list", "clear"].includes(op)) throw new Error(`unknown task op "${op}"`);
      const parseStatus = (raw: unknown): Status => {
        if (raw === "pending" || raw === "active" || raw === "blocked" || raw === "done" || raw === "cancelled") return raw;
        throw new Error(`status must be pending|active|blocked|done|cancelled, got ${JSON.stringify(raw)}`);
      };
      const parsePriority = (raw: unknown): number => {
        const n = Number(raw);
        if (!Number.isFinite(n)) throw new Error("priority must be a number 0-3");
        return Math.max(0, Math.min(3, Math.trunc(n)));
      };
      const load = async (): Promise<Task[]> =>
        (await s.list<Task>(["task"], { limit: 500 }))
          .map((r) => r.value)
          .filter((t) => t && typeof t.title === "string" && t.status in ORDER)
          .sort((a, b) =>
            ORDER[a.status] - ORDER[b.status] || b.priority - a.priority ||
            a.created - b.created
          );

      const find = (list: Task[], id: string): Task | undefined => {
        if (!id.trim()) return undefined;
        const exact = list.find((t) => t.id === id);
        if (exact) return exact;
        const matches = list.filter((t) => t.id.startsWith(id));
        if (matches.length === 1) return matches[0];
        if (matches.length > 1) {
          throw new Error(`id prefix "${id}" is ambiguous`);
        }
        return undefined;
      };

      const canonicalDeps = (
        raw: unknown,
        list: Task[],
        self = "",
      ): string[] => {
        if (raw === undefined) return [];
        if (!Array.isArray(raw) || raw.length > 50) {
          throw new Error("depends_on must be an array of at most 50 task ids");
        }
        const ids = raw.map((value) => {
          const ref = String(value ?? "").trim();
          if (!ref) throw new Error("depends_on entries must be non-empty task ids");
          const match = find(list, ref);
          if (!match) {
            throw new Error(`dependency does not match a task: ${ref}`);
          }
          if (match.id === self) {
            throw new Error("a task cannot depend on itself");
          }
          return match.id;
        });
        if (new Set(ids).size !== ids.length) {
          throw new Error("depends_on contains duplicate task ids");
        }
        return ids;
      };
      const normalizeAcceptance = (raw: unknown): string[] => {
        if (!Array.isArray(raw) || raw.length > 20) {
          throw new Error("acceptance must be an array of at most 20 criteria");
        }
        const values = raw.map((x) => String(x ?? "").trim().slice(0, 240));
        if (values.some((x) => !x) || new Set(values).size !== values.length) {
          throw new Error("acceptance criteria must be non-empty and unique");
        }
        return values;
      };
      const normalizeVerification = (
        raw: unknown,
      ): Array<{ criterion: string; evidence: string }> => {
        if (!Array.isArray(raw) || raw.length > 20) {
          throw new Error(
            "verification must be an array of at most 20 evidence records",
          );
        }
        const values = raw.map((x) => ({
          criterion: String(x?.criterion ?? "").trim().slice(0, 240),
          evidence: String(x?.evidence ?? "").trim().slice(0, 500),
        }));
        if (
          values.some((x) => !x.criterion || !x.evidence) ||
          new Set(values.map((x) => x.criterion)).size !== values.length
        ) {
          throw new Error(
            "verification criteria must be non-empty and unique and each needs evidence",
          );
        }
        return values;
      };
      const normalizeTitle = (raw: unknown): string => {
        const title = String(raw ?? "").trim();
        if (!title) throw new Error("title is required");
        return title.slice(0, 400);
      };
      const parseDue = (raw: unknown): number | undefined => {
        const value = String(raw ?? "").trim();
        if (!value) return undefined;
        // Strict ISO-8601 only: Date.parse also accepts "tomorrow"-style
        // strings in some engines and rolls 2026-02-30 over to Mar 2.
        const m = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/.exec(value);
        const due = m ? Date.parse(value) : NaN;
        if (!m || !Number.isFinite(due)) throw new Error("due must be a valid ISO-8601 date");
        const probe = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
        if (probe.getUTCFullYear() !== +m[1] || probe.getUTCMonth() !== +m[2] - 1 || probe.getUTCDate() !== +m[3]) {
          throw new Error("due must be a real calendar date");
        }
        return due;
      };
      const dependencyBlockers = (candidate: Task, list: Task[]): string[] =>
        (candidate.depends_on ?? []).filter((id) =>
          find(list, id)?.status !== "done"
        );
      const ensureAcyclic = (candidate: Task, list: Task[]) => {
        const graph = new Map(
          list.map((t) => [t.id, t.id === candidate.id ? candidate : t]),
        );
        graph.set(candidate.id, candidate);
        const visiting = new Set<string>(), visited = new Set<string>();
        const visit = (id: string) => {
          if (visiting.has(id)) {
            throw new Error("task dependencies contain a cycle");
          }
          if (visited.has(id)) return;
          visiting.add(id);
          for (const dep of graph.get(id)?.depends_on ?? []) {
            if (graph.has(dep)) visit(dep);
          }
          visiting.delete(id);
          visited.add(id);
        };
        visit(candidate.id);
      };
      const completionBlockers = (candidate: Task, list: Task[]): string[] => {
        const blockers = dependencyBlockers(candidate, list);
        const acceptance = candidate.acceptance ?? [];
        const evidence = new Map(
          (candidate.verification ?? []).map((
            v,
          ) => [v.criterion, v.evidence.trim()]),
        );
        for (const criterion of acceptance) {
          if (!evidence.get(criterion)) {
            blockers.push(`acceptance evidence missing: ${criterion}`);
          }
        }
        return blockers;
      };

      if (op === "add") {
        const list = await load();
        const title = normalizeTitle(args.title);
        const addStatus = args.status !== undefined ? parseStatus(args.status) : "pending";
        // Multi-part task: one board task per part, each with its own
        // acceptance criterion, instead of one mega-task. Terminal
        // adds and adds carrying verification evidence stay single so
        // their completion semantics are preserved.
        const parts = args.split_parts === false || addStatus === "done" || addStatus === "cancelled" ||
            args.verification !== undefined
          ? null
          : splitTaskParts({
            title,
            notes: String(args.notes ?? ""),
            acceptance: args.acceptance !== undefined ? normalizeAcceptance(args.acceptance) : undefined,
          });
        if (parts) {
          if (list.length + parts.length > 500) throw new Error("task board is full (500 tasks); clear finished tasks before adding more");
          const dependsOn = args.depends_on !== undefined ? canonicalDeps(args.depends_on, list) : undefined;
          const created: Task[] = [];
          let anyDuplicate = false;
          for (const [i, part] of parts.entries()) {
            const { task: tracked, duplicate } = await createBoardTask(s, {
              title: part.title,
              status: i === 0 ? addStatus : "pending",
              priority: parsePriority(args.priority ?? 0),
              notes: part.notes,
              assignee: normalizeAssignee(args.assignee),
              depends_on: dependsOn,
              acceptance: part.acceptance.length ? part.acceptance : undefined,
              due: args.due !== undefined ? parseDue(args.due) : undefined,
              now: ctx.now,
              historyNote: `part ${i + 1} of ${parts.length} (multi-part task split)`,
            });
            anyDuplicate ||= duplicate;
            created.push(tracked);
          }
          return {
            op,
            added: created[0],
            parts: created,
            split: true,
            ...(anyDuplicate ? { duplicate: true } : {}),
            next: created[0].title,
          };
        }
        // One open task per normalized title: a re-add (retry, queued
        // request, decomposition, file task) merges into the existing
        // task instead of creating a duplicate.
        const existing = findOpenDuplicate(list, title);
        if (!existing && list.length >= 500) throw new Error("task board is full (500 tasks); clear finished tasks before adding more");
        const status = args.status !== undefined ? parseStatus(args.status) : "pending";
        const dependsOn = args.depends_on !== undefined ? canonicalDeps(args.depends_on, list) : undefined;
        const acceptance = args.acceptance !== undefined ? normalizeAcceptance(args.acceptance) : undefined;
        const verification = args.verification !== undefined ? normalizeVerification(args.verification) : undefined;
        const probe: Task = {
          ...(existing ?? {
            id: ulid(ctx.now).slice(-12).toLowerCase(), title, status,
            priority: 0, notes: "", created: ctx.now, updated: ctx.now,
          }),
          status,
          ...(dependsOn ? { depends_on: [...new Set([...(existing?.depends_on ?? []), ...dependsOn])].filter((d) => d !== existing?.id) } : {}),
          ...(acceptance ? { acceptance: [...new Set([...(existing?.acceptance ?? []), ...acceptance])] } : {}),
          ...(verification ? { verification: [...new Map([...(existing?.verification ?? []), ...verification].map((v) => [v.criterion, v])).values()] } : {}),
        };
        ensureAcyclic(probe, list);
        const blockers = status === "done" ? completionBlockers(probe, list) : [];
        if (blockers.length) {
          throw new Error(`cannot mark task done: ${blockers.join("; ")}`);
        }
        const { task: tracked, duplicate } = await createBoardTask(s, {
          title,
          status,
          priority: parsePriority(args.priority ?? 0),
          notes: String(args.notes ?? ""),
          assignee: normalizeAssignee(args.assignee),
          depends_on: dependsOn,
          acceptance,
          verification,
          due: args.due !== undefined ? parseDue(args.due) : undefined,
          now: ctx.now,
        });
        return {
          op,
          added: tracked,
          ...(duplicate ? { duplicate: true, existing_id: tracked.id } : {}),
          next: tracked.title,
          ...(tracked.status !== "done" &&
              (tracked.depends_on?.length || tracked.acceptance?.length)
            ? {
              ready: dependencyBlockers(tracked, list).length === 0,
              requires_evidence: Boolean(tracked.acceptance?.length),
            }
            : {}),
        };
      }

      if (op === "update" || op === "assign" || op === "cancel") {
        const list = await load();
        const id = String(args.id ?? "");
        if (!id) throw new Error("id is required for update");
        const task = find(list, id);
        if (!task) throw new Error(`no task matches "${id}"`);
        const assignee = args.assignee !== undefined ? normalizeAssignee(args.assignee) : task.assignee;
        if (op === "assign" && !assignee) throw new Error("assignee is required for assign");
        const next: Task = {
          ...task,
          ...(assignee ? { assignee, assigned_at: assignee === task.assignee ? task.assigned_at ?? ctx.now : ctx.now } : {}),
          ...(args.title !== undefined
            ? { title: normalizeTitle(args.title) }
            : {}),
          ...(op === "cancel" ? { status: "cancelled" as Status } : args.status !== undefined ? { status: parseStatus(args.status) } : op === "assign" && task.status === "pending" ? { status: "active" as Status } : {}),
          ...(args.priority !== undefined ? { priority: parsePriority(args.priority) } : {}),
          ...(args.notes !== undefined
            ? { notes: String(args.notes).slice(0, 4000) }
            : op === "cancel" ? { notes: "Cancelled by the user." } : {}),
          ...(args.depends_on !== undefined
            ? { depends_on: canonicalDeps(args.depends_on, list, task.id) }
            : {}),
          ...(args.acceptance !== undefined
            ? { acceptance: normalizeAcceptance(args.acceptance) }
            : {}),
          ...(args.verification !== undefined
            ? { verification: normalizeVerification(args.verification) }
            : {}),
          ...(args.due !== undefined ? { due: parseDue(args.due) } : {}),
          updated: ctx.now,
        };
        // Renaming or reopening must not create a second open task with
        // a title another open task already owns.
        if (next.status !== "done" && next.status !== "cancelled" &&
          (taskDedupeKey(next.title) !== taskDedupeKey(task.title) ||
            task.status === "done" || task.status === "cancelled")) {
          const clash = findOpenDuplicate(list, next.title, task.id);
          if (clash) throw new Error(`duplicate task already exists: ${clash.id} "${clash.title}" — update that task instead`);
        }
        ensureAcyclic(next, list);
        const blockers = next.status === "done"
          ? completionBlockers(next, list)
          : [];
        if (blockers.length) {
          throw new Error(`cannot mark task done: ${blockers.join("; ")}`);
        }
        const tracked = withTaskTransition(next, next.status, ctx.now, next.assignee, op === "assign" ? `assigned to ${next.assignee}` : `status ${next.status}`);
        await s.put(["task", task.id], tracked);
        return {
          op,
          updated: tracked,
          ...(next.status === "done"
            ? { completion_evidence_recorded: tracked.acceptance?.length ?? 0 }
            : {}),
        };
      }

      if (op === "clear") {
        const list = await load();
        const clearStatus = args.status === undefined ? "done" : parseStatus(args.status);
        const candidates = list.filter((t) => t.status === clearStatus);
        // Deleting a task that a remaining task depends on orphans the
        // dependent forever (a missing dependency never reads as done).
        // Retain those, iteratively: retaining one can retain its own deps.
        const retained = new Set<string>();
        for (let changed = true; changed;) {
          changed = false;
          const remaining = list.filter((t) => !candidates.includes(t) || retained.has(t.id));
          for (const cand of candidates) {
            if (retained.has(cand.id)) continue;
            if (remaining.some((t) => t.id !== cand.id && (t.depends_on ?? []).includes(cand.id))) {
              retained.add(cand.id);
              changed = true;
            }
          }
        }
        const victims = candidates.filter((t) => !retained.has(t.id));
        await Promise.all(victims.map((t) => s.del(["task", t.id])));
        return {
          op,
          cleared: victims.length,
          remaining: list.length - victims.length,
          ...(retained.size ? { retained: [...retained], retained_reason: "still a dependency of a remaining task" } : {}),
        };
      }

      const list = await load();
      const owner = normalizeAssignee(args.assignee);
      const owned = owner ? list.filter((t) => t.assignee === owner) : list;
      const shown = args.include_done === true ? owned : owned.filter((t) => t.status !== "done" && t.status !== "cancelled");
      const counts = list.reduce<Record<string, number>>(
        (acc, t) => ({ ...acc, [t.status]: (acc[t.status] ?? 0) + 1 }),
        {},
      );
      const actionable = shown.filter((t) =>
        t.status !== "done" && t.status !== "cancelled" && dependencyBlockers(t, list).length === 0
      );
      const active = actionable.find((t) => t.status === "active") ??
        actionable.find((t) => t.status === "pending");
      const limit = Math.max(1, Math.min(500, Math.trunc(Number(args.limit ?? 100)) || 100));
      const page = shown.slice(0, limit);
      return {
        op: "list",
        total: list.length,
        ...(shown.length > page.length ? { truncated: true, shown: page.length } : {}),
        counts,
        next: active ? { id: active.id, title: active.title, ...(active.assignee ? { assignee: active.assignee } : {}) } : null,
        by_assignee: Object.fromEntries([...new Set(list.map((t) => t.assignee).filter(Boolean))].map((a) => [a, list.filter((t) => t.assignee === a && t.status !== "done" && t.status !== "cancelled").length])),
        ready_count: actionable.length,
        tasks: page.map((t) => ({
          id: t.id,
          title: truncate(t.title, 240),
          status: t.status,
          ...(t.assignee ? { assignee: t.assignee } : {}),
          priority: t.priority,
          ...(t.depends_on?.length
            ? {
              depends_on: t.depends_on,
              blocked_by: dependencyBlockers(t, list),
            }
            : {}),
          ...(t.acceptance?.length
            ? {
              acceptance: t.acceptance,
              verified: (t.verification ?? []).filter((v) => v.evidence.trim())
                .map((v) => v.criterion),
            }
            : {}),
          ...(t.notes ? { notes: truncate(t.notes, 300) } : {}),
          ...(t.due && Number.isFinite(t.due) && Math.abs(t.due) <= 8.64e15 ? { due: new Date(t.due).toISOString() } : {}),
          updated: Number.isFinite(t.updated) && Math.abs(t.updated) <= 8.64e15 ? new Date(t.updated).toISOString() : "",
        })),
      };
    },
  },
];

export type { Json };
