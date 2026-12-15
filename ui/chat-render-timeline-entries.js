// Tasks/questions entry builders for the transcript timeline —
// tlNormalizeTasks, tlNormalizeQuestions, tlTasksQuestions,
// tlInsertTasksQuestions, and tlTasksExtra. Split out of
// ui/chat-render-timeline.js to stay under the 24 KB cohesive ceiling;
// loaded immediately after it. Classic script: the helpers are called
// at paint time by ui/chat-render-timeline.js (groupTimelineEntries /
// timelineHtml) and ui/chat-render-timeline-live.js, not at load time.
// ---- transcript timeline entries ----
/** Task/question plumbing for the chat tasks UI (Packet B).
 *  The feature slices own list derivation — deriveTaskSnapshot(m, i) in
 *  ui/chat-render-tasks.js (task/todo/plan/task_board/checklist rows plus
 *  agent_team/agent_workflow/workflow_status/durable_workflow_* folds, with
 *  the persisted snapshot on m._m.tasks else m._m.timeline.tasks as base)
 *  and deriveQuestions(m, i) in ui/chat-render-questions.js (ask_user calls
 *  joined to their role:"tool" result by tool_call_id, stored overlay on
 *  m._m.timeline.questions). This file never re-derives lists from raw tool
 *  arguments: the ask_user result is a record-only acknowledgement
 *  (answer: null), so treating any non-null response as an answer would be
 *  wrong, and task state is evidence-gated on the board. Lists arrive here
 *  via tlTasksExtra (derivation functions when loaded, stored snapshots
 *  otherwise). Placement follows the work-block model: one work block per
 *  turn, rounds never shown — the tasks entry and question cards sit
 *  immediately after that block (they are products of calls inside it),
 *  or at the end of the turn when there is no work to show. */
/** Strip a task list to the exact entry shape (a placement `round` never
 *  lands on it). Entries without an id carry no stable identity and drop. */
function tlNormalizeTasks(tasks) {
  const out = [];
  for (const [i, t] of (tasks ?? []).entries()) {
    if (!t || typeof t !== "object" || typeof t.id !== "string" || !t.id) continue;
    out.push({
      id: t.id,
      title: typeof t.title === "string" ? t.title : "",
      status: typeof t.status === "string" ? t.status : "pending",
      seq: Number.isFinite(t.seq) ? t.seq : i,
      ...(typeof t.evidence === "string" && t.evidence ? { evidence: t.evidence } : {}),
      ...(typeof t.assignee === "string" && t.assignee ? { assignee: t.assignee } : {}),
    });
  }
  return out;
}
function tlNormalizeQuestions(questions) {
  const out = [];
  for (const [i, q] of (questions ?? []).entries()) {
    if (!q || typeof q !== "object" || typeof q.id !== "string" || !q.id) continue;
    const entry = {
      id: q.id,
      text: typeof q.text === "string" ? q.text : "",
      status: typeof q.status === "string" ? q.status : "open",
      seq: Number.isFinite(q.seq) ? q.seq : i,
    };
    if (Array.isArray(q.options)) entry.options = q.options.filter((o) => typeof o === "string");
    if (q.answer != null) entry.answer = q.answer;
    if (Number.isFinite(q.answerSeq)) entry.answerSeq = q.answerSeq;
    out.push(entry);
  }
  return out;
}
/** Tasks/question entries for one message, in placement order — the
 *  tasks entry first, then questions by seq. `extra` (from tlTasksExtra)
 *  carries the pre-built lists and the message index. A stray `round`
 *  on a list item (persisted by older builds) is stripped by the
 *  normalisers and never lands on the entry shape: rounds are not
 *  shown, so they cannot anchor placement either. */
function tlTasksQuestions(extra) {
  const ex = extra ?? {};
  const messageIndex = Number.isFinite(ex.messageIndex) ? ex.messageIndex : 0;
  const out = [];
  const tasks = tlNormalizeTasks(ex.tasks);
  if (tasks.length) out.push({ type: "tasks", messageIndex, tasks, resumeState: ex.resumeState ?? null });
  const questions = tlNormalizeQuestions(ex.questions).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));`n  if (questions.length) out.push({ type: "questions", messageIndex, questions });
  return out;
}
/** Insert tasks/question entries into the grouped entries: immediately
 *  after the turn's LAST work block, in placement order — the task list
 *  and question cards are products of calls across the turn's rounds, so
 *  they read as its outcome, before any closing prose. A turn with no work
 *  block (tasks/questions only) takes them at the end. Existing entry
 *  order is otherwise untouched. Work blocks are per-round now. */
function tlInsertTasksQuestions(entries, extraEntries) {
  if (!extraEntries.length) return entries;
  let workIdx = -1;
  entries.forEach((e, idx) => { if (e.type === "work") workIdx = idx; });
  if (workIdx < 0) return [...entries, ...extraEntries];
  return [...entries.slice(0, workIdx + 1), ...extraEntries, ...entries.slice(workIdx + 1)];
}
/** Per-message task/question source for the timeline: the feature slices'
 *  derivation functions when loaded (they fold this turn's tool rows over
 *  the persisted snapshot), else the stored snapshots themselves —
 *  `m._m.tasks` (restored by ui/chat-persistence.js) else
 *  `m._m.timeline.tasks`, and `m._m.timeline.questions`. A derivation that
 *  throws must never take the timeline card down with it. A successfully
 *  derived list is written back onto `m._m.tasks` / `m._m.questions`:
 *  that write is the persistence layer's only producer on a fresh turn —
 *  timelineSummary() in ui/chat-persistence.js reads those live fields,
 *  and nothing else ever populates them. A throwing derivation falls back
 *  to the stored lists and writes nothing. */
function tlTasksExtra(m, i) {
  const k = m?._m ?? {};
  let tasks;
  let tasksDerived = false;
  if (typeof deriveTaskSnapshot === "function") {
    try {
      tasks = deriveTaskSnapshot(m, i);
      tasksDerived = Array.isArray(tasks);
    } catch { tasks = undefined; }
  }
  if (!Array.isArray(tasks)) {
    tasks = Array.isArray(k.tasks) ? k.tasks : (Array.isArray(k.timeline?.tasks) ? k.timeline.tasks : undefined);
  } else if (tasksDerived && m && typeof m === "object") {
    // Producer for the persistence layer: without this write the derived
    // snapshot is used for entry grouping and dropped, so a save after
    // paint has no live data and the lists depend on re-derivation after
    // reload — which reads role:"tool" messages capped at 4000 chars, so
    // an over-long board `list` response truncates, fails to parse, and
    // the tasks vanish.
    (m._m ??= {}).tasks = tasks;
  }
  let questions;
  let questionsDerived = false;
  if (typeof deriveQuestions === "function") {
    try {
      questions = deriveQuestions(m, i);
      questionsDerived = Array.isArray(questions);
    } catch { questions = undefined; }
  }
  if (!Array.isArray(questions)) {
    questions = Array.isArray(k.questions) ? k.questions : (Array.isArray(k.timeline?.questions) ? k.timeline.questions : undefined);
  } else if (questionsDerived && m && typeof m === "object") {
    (m._m ??= {}).questions = questions;
  }
  return { messageIndex: i, tasks, questions, resumeState: k.resumeState ?? null };
}
// ---- end transcript timeline entries ----
