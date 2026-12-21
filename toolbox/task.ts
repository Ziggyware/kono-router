// A durable task board. Agents that plan without externalising the plan drift;
// this gives them one call to write the plan down, one to advance it, and one to
// read it back after a context reset. Statuses are a small state machine, not
// free text, so "what is next?" has a deterministic answer.

import { store } from "./store.ts";
import { truncate, ulid } from "./util.ts";
import type { Json, ToolSpec } from "./types.ts";
import { childrenOf, completionBlockers as featureBlockers, descendantIds, detectTraits, featurePhasePlan, featureRollup, isPhaseKind, isTaskKind, TASK_KINDS, type PhaseKind, type TaskKind } from "./task-features.ts";
import { createBoardTask, findOpenDuplicate, normalizeAssignee, splitTaskParts, taskDedupeKey, withTaskTransition, type BoardTask } from "./task-board.ts";
import { assessTaskQuality } from "./task-quality.ts";

type Status = "pending" | "active" | "blocked" | "done" | "cancelled";
const ORDER: Record<Status, number> = {
  active: 0,
  pending: 1,
  blocked: 2,
  done: 3,
  cancelled: 4,
};

type Task = BoardTask;

/** Test seam: wrap the board store (e.g. count KV scans per op). Production
 *  callers never set this; null restores the default store. */
let storeOverride: ((caps: Parameters<typeof store>[0]) => ReturnType<typeof store>) | null = null;
export function setTaskBoardStoreForTests(fn: typeof storeOverride): void {
  storeOverride = fn;
}
const tasks = (ctx: Parameters<ToolSpec["run"]>[1]) => (storeOverride ?? store)(ctx.caps);

export const taskTools: ToolSpec[] = [
  {
    name: "task",
    kind: "task",
    // KV-backed board: list/cancel under lock contention routinely
    // exceeds the 4s registry default and timed out mid-cancel.
    timeoutMs: 120_000,
    aliases: ["todo", "plan", "task_board", "checklist"],
    description:
      "A durable task board for multi-step work. add creates a task — a multi-part task (enumerated part lines and/or acceptance: lines in title/notes) is split into one task per part, each with its own acceptance criterion, returned as parts[]; if an open task with the same title already exists it merges into and returns that task with duplicate:true instead of creating a second one, assign names its owner and activates it, update moves it between pending/active/blocked/done/cancelled or edits it (update accepts ids to move up to 50 tasks in one call — shared fields, completion gates enforced per task, failures reported per id), cancel marks a task cancelled by the user (terminal; do not work on it), list returns the board with the next action first plus ready — the parallel-ready queue of open tasks with no unmet dependencies, clear removes finished tasks. GRANULAR BOARD: add with kind=\"feature\" creates one feature task plus five chained sub-tasks (scope, design, implement, test, complete), each with its own acceptance criterion; pass parent=<feature id> (and optionally kind=<phase>) to add a custom sub-task, or parent=<id> with subtasks=[…] to decompose into several sub-tasks in one call (chain:true makes each depend on the previous). A feature rolls up from its sub-tasks and can only be done when every sub-task is done or cancelled; cancelling a feature cancels its open sub-tasks. Completion is judged, not declared: evidence must be specific (a placeholder like \"done\" is rejected), test sub-tasks need a test-run result, implement sub-tasks must name files/functions, and calculation or graphics work needs expected-value tests and stated units. update accepts evidence=\"...\" to record one piece of evidence against every unverified criterion. add/update report a quality block — creation-time lint grounded in SMART/INVEST/Given-When-Then practice (vague titles, unmeasurable criteria, oversized tasks) with suggested_acceptance lines to paste; finishing a task auto-starts the pending work that was waiting on it (activated_next). Use it to externalise a plan before a long tool-using run and to report progress precisely.",
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["add", "assign", "update", "cancel", "list", "clear"],
          default: "list",
        },
        id: { type: "string", description: "Task id (or a unique prefix)." },
        ids: {
          type: "array",
          maxItems: 50,
          items: { type: "string", minLength: 1, maxLength: 20 },
          description:
            "update/assign/cancel: change up to 50 tasks in one call (multi-tasking). Results come back as updated[] plus failed[{id,error}] with the completion gates enforced per task. Shared fields (status, assignee, priority, notes, due, evidence) apply to all; title, depends_on, acceptance, verification are refused — those run one call per task.",
        },
        title: { type: "string", description: "add: the task title (required) — a SHORT descriptive name in plain words, 3–8 words that say what will change (e.g. \"Guard canvas resize lookups\"). Never dump the request text, code, JSON, or acceptance criteria into the title — those belong in notes/acceptance. update/assign/cancel: a replacement title; blank or omitted keeps the current title unchanged." },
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
        kind: { type: "string", enum: [...TASK_KINDS], description: "feature = a parent task that gets five phase sub-tasks on add; scope|design|implement|test|complete = a phase sub-task." },
        parent: { type: "string", description: "Parent feature id (or unique prefix): add this task as a sub-task of that feature." },
        subtasks: {
          type: "array",
          maxItems: 20,
          items: { type: "string", minLength: 1, maxLength: 200 },
          description:
            "With parent=<feature id>: create these sub-tasks in one call (one task per entry). An acceptance array of the same length pairs by order. Pair with chain:true to make each sub-task depend on the previous one.",
        },
        chain: { type: "boolean", default: false, description: "With subtasks: chain them sequentially (each depends on the previous) instead of parallel." },
        phases: { type: "array", maxItems: 5, items: { type: "string", enum: ["scope", "design", "implement", "test", "complete"] }, description: "With kind=feature: which phase sub-tasks to create (default all five)." },
        evidence: { type: "string", maxLength: 500, description: "With status=done: evidence recorded against every acceptance criterion that has none yet (test result, file path, observed value)." },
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
      if (args.ids !== undefined && !(op === "update" || op === "assign" || op === "cancel")) {
        throw new Error("ids is only for update/assign/cancel (add creates one task per call; list/clear take no target)");
      }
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
        const title = String(raw ?? "").replace(/\s+/g, " ").trim().replace(/[.。;；]+\s*$/, "").trim();
        if (!title) throw new Error("title is required — name the task in one line");
        // A title names one outcome in one line. File lists and spec
        // walkthroughs ("— write a.js, b.js … Must follow design: …")
        // are exactly what turns a task into an unfocusable mega-task;
        // that detail belongs in notes/sub-task notes.
        if (title.length > 240) {
          throw new Error(`title is too long (${title.length} chars) — name the outcome in one line (≤240 chars); move file lists and spec detail to notes`);
        }
        return title;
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
        (candidate.depends_on ?? []).filter((id) => {
          const dep = find(list, id);
          // A cancelled sibling phase (skipped scope, say) must not wedge the chain.
          return dep?.status !== "done" && !(dep?.status === "cancelled" && !!candidate.parent_id && dep.parent_id === candidate.parent_id);
        });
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
      // Completion is judged by toolbox/task-features.ts: dependencies,
      // evidence quality, kind-specific proof and the feature rollup.
      const completionBlockers = (candidate: Task, list: Task[]): string[] =>
        featureBlockers({ task: candidate, list });
      const parseKind = (raw: unknown): TaskKind | undefined => {
        if (raw === undefined || raw === "") return undefined;
        if (isTaskKind(raw)) return raw;
        throw new Error(`kind must be ${TASK_KINDS.join("|")}, got ${JSON.stringify(raw)}`);
      };
      /** Keep the op's board snapshot in sync with its writes: one KV scan
       *  per op, and parent rollups compute from this snapshot. */
      const splice = (list: Task[], t: Task) => {
        const i = list.findIndex((x) => x.id === t.id);
        if (i >= 0) list[i] = t;
        else list.push(t);
      };
      /** Creation-time quality report (advisory): never blocks a call and
       *  never inserts criteria — added criteria gate completion on real
       *  evidence, so the caller pastes what it can actually prove. */
      const qualityOf = (q: Parameters<typeof assessTaskQuality>[0]) => {
        const res = assessTaskQuality(q);
        return {
          quality: { score: res.score, warnings: res.warnings },
          ...(res.suggested_acceptance.length ? { suggested_acceptance: res.suggested_acceptance } : {}),
        };
      };
      /** Quality across a multi-create (parts/subtasks): average score,
       *  merged warnings, suggestions from the first task that needs them. */
      const multiQuality = (items: Array<{ title: string; acceptance?: readonly string[]; kind?: string }>) => {
        const reports = items.map((it) => assessTaskQuality({ ...it, featurePhases: false }));
        const first = reports.find((r) => r.suggested_acceptance.length);
        return {
          quality: {
            score: Math.round(reports.reduce((a, r) => a + r.score, 0) / Math.max(1, reports.length)),
            warnings: [...new Set(reports.flatMap((r) => r.warnings))].slice(0, 5),
          },
          ...(first ? { suggested_acceptance: first.suggested_acceptance } : {}),
        };
      };
      /** Re-derive a feature's status from its sub-tasks (never resurrects
       *  a cancelled feature unless a sub-task is live again). `list` is the
       *  op's board snapshot with the just-changed tasks already spliced in —
       *  no extra KV scan per parent sync. */
      const syncParent = async (parentId: string | undefined, list: Task[]): Promise<Task | undefined> => {
        if (!parentId) return undefined;
        const parent = list.find((t) => t.id === parentId);
        if (!parent) return undefined;
        const kids = list.filter((t) => t.parent_id === parentId);
        if (!kids.length) return parent;
        const roll = featureRollup(kids);
        if (roll.status === parent.status) return parent;
        if (parent.status === "cancelled" && roll.status !== "active") return parent;
        const t = withTaskTransition({ ...parent }, roll.status, ctx.now, parent.assignee, `rollup: ${roll.done}/${roll.total - roll.cancelled} sub-tasks done`);
        await s.put(["task", parent.id], t);
        splice(list, t);
        return t;
      };

      if (op === "add") {
        const list = await load();
        // subtasks-mode decomposes into children of an existing feature;
        // the entries name the work, so no top-level title is required.
        const subs = Array.isArray(args.subtasks)
          ? args.subtasks.map((v: unknown) => normalizeTitle(v)).filter(Boolean)
          : [];
        if (args.subtasks !== undefined && !subs.length) throw new Error("subtasks must name at least one sub-task");
        if (subs.length && (args.parent === undefined || !String(args.parent).trim())) {
          throw new Error("subtasks needs parent=<feature id> to attach the sub-tasks to");
        }
        const title = normalizeTitle(args.title ?? (subs.length ? subs[0] : ""));
        const addStatus = args.status !== undefined ? parseStatus(args.status) : "pending";
        const addKind = parseKind(args.kind);
        if (addKind === "feature" && !subs.length) {
          // One feature task + chained phase sub-tasks.
          const phases = Array.isArray(args.phases) ? args.phases.filter(isPhaseKind) as PhaseKind[] : undefined;
          const notes = String(args.notes ?? "");
          const acceptanceIn = args.acceptance !== undefined ? normalizeAcceptance(args.acceptance) : [];
          const traits = detectTraits(title, notes, acceptanceIn);
          const plan = featurePhasePlan(title, { phases, traits, extraAcceptance: acceptanceIn });
          if (list.length + plan.length + 1 > 500) throw new Error("task board is full (500 tasks); clear finished tasks before adding more");
          const priority = parsePriority(args.priority ?? 0);
          const due = args.due !== undefined ? parseDue(args.due) : undefined;
          const { task: parent, duplicate } = await createBoardTask(s, {
            title,
            status: addStatus === "done" || addStatus === "cancelled" ? "pending" : addStatus,
            priority,
            notes,
            assignee: normalizeAssignee(args.assignee) ?? "lead",
            kind: "feature",
            traits,
            due,
            now: ctx.now,
          }, list);
          splice(list, parent);
          const children: Task[] = [];
          let prev: string | undefined;
          for (const [i, ph] of plan.entries()) {
            const { task: child } = await createBoardTask(s, {
              title: ph.title,
              status: i === 0 && addStatus === "active" ? "active" : "pending",
              priority,
              notes: ph.notes,
              assignee: ph.assignee,
              acceptance: ph.acceptance,
              depends_on: prev ? [prev] : undefined,
              parent_id: parent.id,
              kind: ph.kind,
              traits,
              now: ctx.now,
              historyNote: `${ph.kind} phase of feature`,
            }, list);
            splice(list, child);
            children.push(child);
            prev = child.id;
          }
          const synced = (await syncParent(parent.id, list)) ?? parent;
          return {
            op,
            feature: true,
            added: synced,
            children,
            ...(duplicate ? { duplicate: true, existing_id: parent.id } : {}),
            next: children.find((c) => c.status !== "done" && c.status !== "cancelled")?.title ?? synced.title,
            ...(traits.length ? { traits } : {}),
            ...qualityOf({ title, notes, acceptance: acceptanceIn, featurePhases: true }),
          };
        }
        const parentRef = args.parent !== undefined && String(args.parent).trim() ? find(list, String(args.parent)) : undefined;
        if (args.parent !== undefined && String(args.parent).trim() && !parentRef) throw new Error(`parent does not match a task: ${args.parent}`);
        if (parentRef && parentRef.kind !== "feature") throw new Error(`parent ${parentRef.id} is not a feature task`);
        if (parentRef) {
          // Decomposition in one call: subtasks[] creates N children of the
          // feature (optionally chained), instead of one call per sub-task.
          if (subs.length) {
            if (list.length + subs.length > 500) throw new Error("task board is full (500 tasks); clear finished tasks before adding more");
            const paired = args.acceptance !== undefined ? normalizeAcceptance(args.acceptance) : undefined;
            const chain = args.chain === true;
            const baseDeps = !chain && args.depends_on !== undefined ? canonicalDeps(args.depends_on, list) : undefined;
            const created: Task[] = [];
            let prev: string | undefined;
            for (const [i, sub] of subs.entries()) {
              const { task: child } = await createBoardTask(s, {
                title: sub,
                status: "pending",
                priority: parsePriority(args.priority ?? parentRef.priority ?? 0),
                notes: String(args.notes ?? ""),
                assignee: normalizeAssignee(args.assignee),
                depends_on: chain ? (prev ? [prev] : baseDeps) : baseDeps,
                acceptance: paired?.length === subs.length ? [paired[i]] : undefined,
                parent_id: parentRef.id,
                kind: addKind,
                traits: parentRef.traits,
                now: ctx.now,
                historyNote: `sub-task ${i + 1} of ${subs.length} of ${parentRef.id}`,
              }, list);
              splice(list, child);
              created.push(child);
              prev = child.id;
            }
            const synced = await syncParent(parentRef.id, list);
            return {
              op,
              subtasks: true,
              added: created[0],
              children: created,
              parent: synced,
              ...multiQuality(subs.map((sub: string, i: number) => ({
                title: sub,
                acceptance: paired?.length === subs.length ? [paired[i]] : [],
                kind: addKind,
              }))),
              next: created[0].title,
            };
          }
          // Custom sub-task of a feature: single task, inherits the traits.
          if (list.length >= 500) throw new Error("task board is full (500 tasks); clear finished tasks before adding more");
          const { task: child, duplicate } = await createBoardTask(s, {
            title,
            status: addStatus === "done" || addStatus === "cancelled" ? "pending" : addStatus,
            priority: parsePriority(args.priority ?? parentRef.priority ?? 0),
            notes: String(args.notes ?? ""),
            assignee: normalizeAssignee(args.assignee),
            depends_on: args.depends_on !== undefined ? canonicalDeps(args.depends_on, list) : undefined,
            acceptance: args.acceptance !== undefined ? normalizeAcceptance(args.acceptance) : undefined,
            parent_id: parentRef.id,
            kind: addKind,
            traits: parentRef.traits,
            now: ctx.now,
          }, list);
          splice(list, child);
          const synced = await syncParent(parentRef.id, list);
          return {
            op, added: child, parent: synced, ...(duplicate ? { duplicate: true, existing_id: child.id } : {}) , next: child.title,
            ...qualityOf({ title, notes: String(args.notes ?? ""), acceptance: args.acceptance !== undefined ? normalizeAcceptance(args.acceptance) : [], kind: addKind, traits: parentRef.traits }),
          };
        }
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
            }, list);
            splice(list, tracked);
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
            ...multiQuality(parts.map((part) => ({ title: part.title, acceptance: part.acceptance }))),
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
        // evidence="..." works on add exactly as on update: recorded
        // against every unverified criterion when the add lands done.
        let verifyRecords = verification;
        if (status === "done" && args.evidence !== undefined) {
          const text = String(args.evidence ?? "").trim().slice(0, 500);
          const mergedAcceptance = [...new Set([...(existing?.acceptance ?? []), ...(acceptance ?? [])])];
          const have = new Set([...(existing?.verification ?? []), ...(verifyRecords ?? [])].filter((v) => v.evidence.trim()).map((v) => v.criterion));
          const unverified = mergedAcceptance.filter((c) => !have.has(c));
          if (!text && unverified.length) {
            throw new Error(`evidence is empty — describe what was observed (test name, file path, observed value), e.g. evidence="deno test: 12 passed"`);
          }
          const add = unverified.map((criterion) => ({ criterion, evidence: text }));
          if (text && add.length) verifyRecords = [...(verifyRecords ?? []), ...add];
        }
        const probe: Task = {
          ...(existing ?? {
            id: ulid(ctx.now).slice(-12).toLowerCase(), title, status,
            priority: 0, notes: "", created: ctx.now, updated: ctx.now,
          }),
          status,
          ...(dependsOn ? { depends_on: [...new Set([...(existing?.depends_on ?? []), ...dependsOn])].filter((d) => d !== existing?.id) } : {}),
          ...(acceptance ? { acceptance: [...new Set([...(existing?.acceptance ?? []), ...acceptance])] } : {}),
          ...(verifyRecords ? { verification: [...new Map([...(existing?.verification ?? []), ...verifyRecords].map((v) => [v.criterion, v])).values()] } : {}),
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
          verification: verifyRecords,
          due: args.due !== undefined ? parseDue(args.due) : undefined,
          now: ctx.now,
        }, list);
        splice(list, tracked);
        return {
          op,
          added: tracked,
          ...(duplicate ? { duplicate: true, existing_id: tracked.id } : {}),
          next: tracked.title,
          ...qualityOf({ title, notes: String(args.notes ?? ""), acceptance: acceptance ?? [], kind: addKind }),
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
        // Multi-tasking: ids applies one call to up to 50 tasks with the
        // completion gates enforced per task. Shared fields (status,
        // assignee, priority, notes, due, evidence) apply to all; the
        // single-task fields (title, depends_on, acceptance, verification)
        // are refused here — those run one call per task.
        const rawIds = args.ids;
        const batch = rawIds !== undefined;
        if (batch && String(args.id ?? "").trim()) throw new Error("pass either id or ids, not both");
        const ids: string[] = batch
          ? [...new Set((Array.isArray(rawIds) ? rawIds : [rawIds]).map((v) => String(v ?? "").trim()).filter(Boolean))]
          : [String(args.id ?? "")];
        if (batch) {
          if (!ids.length) throw new Error("ids must name at least one task");
          if (String(args.title ?? "").trim()) {
            throw new Error("title is a single-task rename — drop title when using ids (renames run one call per task)");
          }
          if (args.depends_on !== undefined || args.acceptance !== undefined || args.verification !== undefined) {
            throw new Error("depends_on/acceptance/verification are single-task edits — drop them when using ids (those run one call per task)");
          }
        } else if (!ids[0]) throw new Error(`id is required for ${op}`);
        /** One task's transition. Throws the same actionable errors the
         *  single-task call always did; splices its writes into `list` so
         *  later batch items and the rollups see them. */
        const applyOne = async (task: Task): Promise<{ tracked: Task; cascaded: string[]; activated: Task[] }> => {
        const assignee = args.assignee !== undefined ? normalizeAssignee(args.assignee) : task.assignee;
        if (op === "assign" && !assignee) throw new Error("assignee is required for assign");
        const next: Task = {
          ...task,
          ...(assignee ? { assignee, assigned_at: assignee === task.assignee ? task.assigned_at ?? ctx.now : ctx.now } : {}),
          // A blank title means "keep the current one": vendors that fill
          // every schema key with ""/null and the board UI's untouched
          // field must not fail the update or erase the title.
          ...(String(args.title ?? "").trim()
            ? { title: normalizeTitle(args.title) }
            : {}),
          ...(op === "cancel" ? { status: "cancelled" as Status } : args.status !== undefined ? { status: parseStatus(args.status) } : op === "assign" && task.status === "pending" ? { status: "active" as Status } : {}),
          ...(args.priority !== undefined ? { priority: parsePriority(args.priority) } : {}),
          ...(typeof args.notes === "string"
            ? { notes: args.notes.slice(0, 4000) }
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
        // evidence="..." is shorthand: one piece of evidence recorded
        // against every criterion that has none yet. Blank evidence on a
        // gated done is a caller mistake — say so instead of recording an
        // empty proof that later reads as "acceptance evidence missing".
        if (args.evidence !== undefined && next.status === "done") {
          const text = String(args.evidence ?? "").trim().slice(0, 500);
          const have = new Set((next.verification ?? []).filter((v) => v.evidence.trim()).map((v) => v.criterion));
          const unverified = (next.acceptance ?? []).filter((c) => !have.has(c));
          if (!text && unverified.length) {
            throw new Error(`evidence is empty — describe what was observed (test name, file path, observed value), e.g. evidence="deno test: 12 passed"`);
          }
          const add = unverified.map((criterion) => ({ criterion, evidence: text }));
          if (text && add.length) next.verification = [...(next.verification ?? []).filter((v) => v.evidence.trim()), ...add];
        }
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
        const writes: Task[] = [tracked];
        // Cancelling a feature cancels everything still open beneath it.
        const cascaded: string[] = [];
        if (next.status === "cancelled" && task.status !== "cancelled" && task.kind === "feature") {
          for (const id of descendantIds(list, task.id)) {
            const kid = list.find((t) => t.id === id);
            if (!kid || kid.status === "done" || kid.status === "cancelled") continue;
            writes.push(withTaskTransition({ ...kid, notes: kid.notes || `Cancelled with feature ${task.id}.` }, "cancelled", ctx.now, kid.assignee, `cancelled with feature ${task.id}`));
            cascaded.push(kid.id);
          }
        }
        // Apply to the in-memory board first: the auto-advance scan below
        // must see this task (and its cascade) as finished.
        for (const t of writes) splice(list, t);
        // Auto-advance: finishing a task releases the pending work that was
        // waiting on it (chained phases, dependency queues) — one call both
        // settles the task and starts what it unblocked, instead of a
        // separate activate round trip per dependent. Blocked tasks are a
        // human signal and stay put; completion gates still apply on done.
        const activated: Task[] = [];
        const finishedIds = new Set<string>();
        if (task.status !== tracked.status && (tracked.status === "done" || tracked.status === "cancelled")) finishedIds.add(tracked.id);
        for (const id of cascaded) finishedIds.add(id);
        if (finishedIds.size) {
          for (const t of list) {
            if (activated.length >= 10) break;
            if (t.status !== "pending" || !(t.depends_on ?? []).some((d) => finishedIds.has(d))) continue;
            if (dependencyBlockers(t, list).length) continue;
            const adv = withTaskTransition({ ...t }, "active", ctx.now, t.assignee, "auto-started: dependencies finished");
            activated.push(adv);
            splice(list, adv);
          }
        }
        // Batched KV writes: one round trip for task, cascade and releases.
        await s.putMany([...writes, ...activated].map((t) => ({ key: ["task", t.id], value: t })));
        // Assigning/activating a feature starts its first unfinished phase.
        if (task.kind === "feature" && next.status === "active" && task.status !== "active") {
          const kids = childrenOf(list, task.id);
          if (!kids.some((k) => k.status === "active")) {
            const first = kids.find((k) => k.status === "pending");
            if (first) {
              const firstActive = withTaskTransition(first, "active", ctx.now, first.assignee, "feature activated");
              await s.put(["task", first.id], firstActive);
              splice(list, firstActive);
            }
          }
        }
        return { tracked, cascaded, activated };
        };
        const updated: Task[] = [];
        const failed: Array<{ id: string; error: string }> = [];
        const cascadedAll: string[] = [];
        const activatedAll: Task[] = [];
        for (const taskId of ids) {
          try {
            const task = find(list, taskId);
            if (!task) throw new Error(`no task matches "${taskId}"`);
            const { tracked, cascaded, activated } = await applyOne(task);
            updated.push(tracked);
            cascadedAll.push(...cascaded);
            activatedAll.push(...activated);
          } catch (e) {
            if (!batch) throw e;
            failed.push({ id: taskId, error: String(e instanceof Error ? e.message : e) });
          }
        }
        // Parents of touched tasks re-roll from the shared snapshot.
        const parents: Task[] = [];
        const seenParents = new Set<string>();
        for (const t of updated) {
          if (t.parent_id && !seenParents.has(t.parent_id)) {
            seenParents.add(t.parent_id);
            const rolled = await syncParent(t.parent_id, list);
            if (rolled) parents.push(rolled);
          }
        }
        if (!batch) {
          const task = find(list, ids[0])!;
          return {
            op,
            updated: updated[0],
            ...(cascadedAll.length ? { cancelled_children: cascadedAll } : {}),
            ...(parents[0] ? { parent: parents[0] } : {}),
            ...(task.kind === "feature" ? { rollup: featureRollup(list.filter((t) => t.parent_id === task.id)) } : {}),
            ...(updated[0].status === "done"
              ? { completion_evidence_recorded: updated[0].acceptance?.length ?? 0 }
              : {}),
            ...(activatedAll.length
              ? { activated_next: activatedAll.map((t) => ({ id: t.id, title: t.title })) }
              : {}),
            // Re-lint when the caller edited what the task promises.
            ...(args.acceptance !== undefined || String(args.title ?? "").trim()
              ? qualityOf({
                title: updated[0].title,
                notes: updated[0].notes ?? "",
                acceptance: updated[0].acceptance ?? [],
                kind: updated[0].kind,
                traits: updated[0].traits,
              })
              : {}),
          };
        }
        // Batch (ids): successes land in updated[], per-task failures
        // (gates, blockers, unknown ids) land in failed[] — one call must
        // not lose its successes to a single task's completion gate.
        return {
          op,
          ids,
          updated,
          ...(failed.length ? { failed } : {}),
          ...(cascadedAll.length ? { cancelled_children: cascadedAll } : {}),
          ...(parents.length ? { parents } : {}),
          ...(activatedAll.length
            ? { activated_next: activatedAll.map((t) => ({ id: t.id, title: t.title })) }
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
        await s.delMany(victims.map((t) => ["task", t.id]));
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
        next: active
          ? {
            id: active.id,
            title: active.title,
            ...(active.assignee ? { assignee: active.assignee } : {}),
            ...(active.kind ? { kind: active.kind } : {}),
            // Enough to start without a describe round trip.
            ...(active.acceptance?.length
              ? { acceptance: active.acceptance.slice(0, 5).map((c) => truncate(c, 160)) }
              : {}),
          }
          : null,
        // Parallel-ready queue: open tasks with no unmet dependencies —
        // the slice a team lead can dispatch to concurrent agents. `next`
        // stays the single best pick; `ready` is everything claimable now.
        ready: actionable.slice(0, 10).map((t) => ({
          id: t.id,
          title: truncate(t.title, 120),
          ...(t.assignee ? { assignee: t.assignee } : {}),
          ...(t.kind ? { kind: t.kind } : {}),
        })),
        by_assignee: Object.fromEntries([...new Set(list.map((t) => t.assignee).filter(Boolean))].map((a) => [a, list.filter((t) => t.assignee === a && t.status !== "done" && t.status !== "cancelled").length])),
        ready_count: actionable.length,
        tasks: page.map((t) => ({
          id: t.id,
          title: truncate(t.title, 240),
          status: t.status,
          ...(t.assignee ? { assignee: t.assignee } : {}),
          ...(t.kind ? { kind: t.kind } : {}),
          ...(t.parent_id ? { parent_id: t.parent_id } : {}),
          ...(t.kind === "feature" ? { progress: (({ done, total, cancelled, pct }) => ({ done, total: total - cancelled, pct }))(featureRollup(list.filter((k) => k.parent_id === t.id))) } : {}),
          ...(t.traits?.length ? { traits: t.traits } : {}),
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
