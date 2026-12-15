// A durable task board. Agents that plan without externalising the plan drift;
// this gives them one call to write the plan down, one to advance it, and one to
// read it back after a context reset. Statuses are a small state machine, not
// free text, so "what is next?" has a deterministic answer.

import { store } from "./store.ts";
import { truncate, ulid } from "./util.ts";
import type { Json, ToolSpec } from "./types.ts";
import { normalizeAssignee, withTaskTransition, type BoardTask } from "./task-board.ts";

type Status = "pending" | "active" | "blocked" | "done";
const ORDER: Record<Status, number> = {
  active: 0,
  pending: 1,
  blocked: 2,
  done: 3,
};

type Task = BoardTask;

const tasks = (ctx: Parameters<ToolSpec["run"]>[1]) => store(ctx.caps);

export const taskTools: ToolSpec[] = [
  {
    name: "task",
    kind: "task",
    aliases: ["todo", "plan", "task_board", "checklist"],
    description:
      "A durable task board for multi-step work. add creates a task, assign names its owner and activates it, update moves it between pending/active/blocked/done or edits it, list returns the board with the next action first, clear removes finished tasks. Use it to externalise a plan before a long tool-using run and to report progress precisely.",
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["add", "assign", "update", "list", "clear"],
          default: "list",
        },
        id: { type: "string", description: "Task id (or a unique prefix)." },
        title: { type: "string" },
        assignee: { type: "string", description: "Named owner responsible for this task (lead, builder, tester, reviewer, or a person/agent name)." },
        status: {
          type: "string",
          enum: ["pending", "active", "blocked", "done"],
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
        include_done: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const s = tasks(ctx);
      const op = String(args.op ?? "list");
      const load = async (): Promise<Task[]> =>
        (await s.list<Task>(["task"], { limit: 500 }))
          .map((r) => r.value)
          .filter((t) => t && typeof t.title === "string")
          .sort((a, b) =>
            ORDER[a.status] - ORDER[b.status] || b.priority - a.priority ||
            a.created - b.created
          );

      const find = (list: Task[], id: string): Task | undefined => {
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
        const due = Date.parse(value);
        if (!Number.isFinite(due)) {
          throw new Error("due must be a valid ISO-8601 date");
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
        const task: Task = {
          id: ulid(ctx.now).slice(-12).toLowerCase(),
          title: normalizeTitle(args.title),
          status: (args.status as Status) ?? "pending",
          priority: Math.max(0, Math.min(3, Number(args.priority ?? 0))),
          notes: String(args.notes ?? "").slice(0, 4000),
          ...(normalizeAssignee(args.assignee) ? { assignee: normalizeAssignee(args.assignee), assigned_at: ctx.now } : {}),
          ...(args.depends_on !== undefined
            ? { depends_on: canonicalDeps(args.depends_on, list) }
            : {}),
          ...(args.acceptance !== undefined
            ? { acceptance: normalizeAcceptance(args.acceptance) }
            : {}),
          ...(args.verification !== undefined
            ? { verification: normalizeVerification(args.verification) }
            : {}),
          created: ctx.now,
          updated: ctx.now,
          ...(args.due !== undefined ? { due: parseDue(args.due) } : {}),
        };
        ensureAcyclic(task, list);
        const blockers = task.status === "done"
          ? completionBlockers(task, list)
          : [];
        if (blockers.length) {
          throw new Error(`cannot mark task done: ${blockers.join("; ")}`);
        }
        const tracked = withTaskTransition(task, task.status, ctx.now, task.assignee, task.assignee ? `assigned to ${task.assignee}` : "created");
        await s.put(["task", task.id], tracked);
        return {
          op,
          added: tracked,
          next: task.title,
          ...(task.status !== "done" &&
              (task.depends_on?.length || task.acceptance?.length)
            ? {
              ready: dependencyBlockers(task, list).length === 0,
              requires_evidence: Boolean(task.acceptance?.length),
            }
            : {}),
        };
      }

      if (op === "update" || op === "assign") {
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
          ...(args.status !== undefined ? { status: args.status as Status } : op === "assign" && task.status === "pending" ? { status: "active" as Status } : {}),
          ...(args.priority !== undefined
            ? { priority: Math.max(0, Math.min(3, Number(args.priority))) }
            : {}),
          ...(args.notes !== undefined
            ? { notes: String(args.notes).slice(0, 4000) }
            : {}),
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
        const victims = args.status === "done" || args.status === undefined
          ? list.filter((t) => t.status === "done")
          : list.filter((t) => t.status === args.status);
        await Promise.all(victims.map((t) => s.del(["task", t.id])));
        return {
          op,
          cleared: victims.length,
          remaining: list.length - victims.length,
        };
      }

      const list = await load();
      const owner = normalizeAssignee(args.assignee);
      const owned = owner ? list.filter((t) => t.assignee === owner) : list;
      const shown = args.include_done === true ? owned : owned.filter((t) => t.status !== "done");
      const counts = list.reduce<Record<string, number>>(
        (acc, t) => ({ ...acc, [t.status]: (acc[t.status] ?? 0) + 1 }),
        {},
      );
      const actionable = shown.filter((t) =>
        t.status !== "done" && dependencyBlockers(t, list).length === 0
      );
      const active = actionable.find((t) => t.status === "active") ??
        actionable.find((t) => t.status === "pending");
      return {
        op: "list",
        total: list.length,
        counts,
        next: active ? { id: active.id, title: active.title, ...(active.assignee ? { assignee: active.assignee } : {}) } : null,
        by_assignee: Object.fromEntries([...new Set(list.map((t) => t.assignee).filter(Boolean))].map((a) => [a, list.filter((t) => t.assignee === a && t.status !== "done").length])),
        ready_count: actionable.length,
        tasks: shown.map((t) => ({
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
          ...(t.due ? { due: new Date(t.due).toISOString() } : {}),
          updated: new Date(t.updated).toISOString(),
        })),
      };
    },
  },
];

export type { Json };
