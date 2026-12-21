// Chat tasks: the per-turn task-board snapshot for the transcript —
// deriveTaskSnapshot folds this turn's task/workflow tool rows into one
// tasks array, and taskEntryHtml renders it as a collapsed tl-entry.
// The board itself is GLOBAL per tenant KV, never per-turn, so only this
// turn's own tool calls are folded in; tasks from other conversations
// can never leak in. A task completed before reload comes from the
// persisted snapshot (ui/chat-persistence.js restores it onto m._m.tasks;
// m._m.timeline.tasks is the same schema as a fallback), never invented.
// Split out of the chat tasks/questions UI to stay under the 24 KB
// cohesive ceiling; loaded after ui/chat-render-timeline-live.js and
// before ui/chat-render-tools.js. Classic script: the functions are called
// at paint time by the plumbing packet, so load order against the other
// slices only matters for the bundle markers, not for evaluation.
// ---- chat tasks (per-turn task snapshot) ----
// Status vocabulary is EXACTLY the board enum from toolbox/task.ts —
// never in_progress / waiting / cancelled. Workflow outcomes map onto
// it: done→done, failed→blocked, blocked→blocked, running→active,
// pending→pending. Durations are "—" when unknown, never invented:
// task rows carry no ms, so every tl-dur here is "—".
const TASK_STATUS_ORDER = { active: 0, pending: 1, blocked: 2, done: 3, cancelled: 4 };
const TASK_ROW_NAMES = new Set(["task", "todo", "plan", "task_board", "checklist"]);
const TASK_CAP = 50;
// Granular board: a feature carries five phase sub-tasks, so a snapshot that
// contains features may hold more rows (plain boards keep the 50 cap).
const TASK_CAP_FEATURES = 150;
const TASK_KINDS = new Set(["feature", "scope", "design", "implement", "test", "complete"]);
const TASK_PHASE_ORDER = { scope: 0, design: 1, implement: 2, test: 3, complete: 4 };
// Row index of the tool row being folded (Infinity for live/manual input):
// a task the user edited by hand (manualAt = row count at edit time) is not
// overwritten by older tool rows that replay on every derive.
let taskFoldRow = Infinity;
// Active-work spans per task id: [{from, until}] in row-index space, so a
// tool call can be attached to the task(s) that were active while it ran.
const taskSpans = new Map();
const TASK_CALLS_CAP = 12;
const TASK_CALL_LABEL_CHARS = 160;
const TASK_MSGS_CAP = 8;
const TASK_MSG_CHARS = 800;
const TASK_EVIDENCE_CHARS = 4000;
const TASK_TITLE_CHARS = 400;
const TASK_NOTES_CHARS = 2000; // the description shown under a row on request
const TASK_DERIVED_TITLE_CHARS = 400;

function taskIsStatus(s) {
  // TASK_STATUSES is owned by ui/chat-persistence.js (loaded before this
  // slice in the bundle); resolve it there, with a standalone fallback
  // for slices loaded alone (e.g. the chat_tasks tests). typeof on an
  // undeclared identifier is safe. Do NOT redeclare it here: a second
  // top-level const in the same global scope throws at load time.
  const statuses = typeof TASK_STATUSES !== "undefined" ? TASK_STATUSES : new Set(["pending", "active", "blocked", "done", "cancelled"]);
  return typeof s === "string" && statuses.has(s);
}
function taskClipEvidence(value) {
  const s = String(value ?? "").trim();
  return s.length > TASK_EVIDENCE_CHARS ? s.slice(0, TASK_EVIDENCE_CHARS) + "…" : s;
}
/** Record a task's active window (row-index spans) as statuses fold. */
function taskNoteSpan(id, to, at) {
  if (!Number.isFinite(at)) return;
  let spans = taskSpans.get(id);
  if (!spans) { spans = []; taskSpans.set(id, spans); }
  const open = spans[spans.length - 1];
  if (to === "active") {
    if (!open || open.until != null) spans.push({ from: at, until: null });
  } else if (open && open.until == null) {
    open.until = at;
  }
}
/** Task ids a call's arguments bind to explicitly (team/workflow steps
 *  carry task_id when bound to board tasks). */
function taskCallTaskIds(req) {
  const out = [];
  const add = (v) => { if (typeof v === "string" && v && !out.includes(v)) out.push(v); };
  if (!req || typeof req !== "object") return out;
  add(req.task_id);
  if (Array.isArray(req.agents)) for (const a of req.agents) add(a && a.task_id);
  if (Array.isArray(req.steps)) for (const s of req.steps) add(s && s.task_id);
  return out;
}
/** One nested line for a call under its task: the same "what happened"
 *  descriptor the timeline row uses (hidden results stay hidden). */
function taskCallLabel(row) {
  let label = String(row?.name || "tool");
  try {
    if (typeof toolDescriptor === "function") label = String(toolDescriptor(row, { hidden: row?.result_hidden }));
  } catch { /* descriptor bugs must not lose the snapshot */ }
  return label.length > TASK_CALL_LABEL_CHARS ? label.slice(0, TASK_CALL_LABEL_CHARS - 1) + "…" : label;
}
/** The nested call lines under one task row. */
function taskCallsHtml(task) {
  return (Array.isArray(task.calls) ? task.calls : []).map((c) => {
    const mark = c.ok === false ? "✗" : c.ok === true ? "✓" : "…";
    return `<div class="tl-task-call${c.ok === false ? " tl-task-call-bad" : ""}"><span class="tl-task-call-mark" aria-hidden="true">${mark}</span><span class="tl-task-call-label">${esc(c.label)}</span></div>`;
  }).join("");
}
/** The nested message lines under one task row: what the agent said
 *  while the task was on the job, streamed in as it arrived. */
function taskMsgsHtml(task) {
  return (Array.isArray(task.msgs) ? task.msgs : []).map((msg) =>
    `<div class="tl-task-msg">${esc(msg.text)}</div>`).join("");
}
/** Result text for a task: every verification line plus notes, kept
 *  multi-line so the streaming view shows the actual result, not a
 *  one-line clip. */
function taskResultText(t) {
  const lines = [];
  const verified = new Set();
  for (const v of Array.isArray(t?.verification) ? t.verification : []) {
    if (v && typeof v.evidence === "string" && v.evidence.trim()) {
      if (typeof v.criterion === "string") verified.add(v.criterion.trim());
      lines.push(typeof v.criterion === "string" && v.criterion.trim() ? `${v.criterion.trim()}: ${v.evidence.trim()}` : v.evidence.trim());
    }
  }
  // Acceptance criteria are part of the task text: show them expanded
  // under the title, not hidden until verification lands.
  for (const c of Array.isArray(t?.acceptance) ? t.acceptance : []) {
    if (typeof c === "string" && c.trim() && !verified.has(c.trim()))
      lines.push(`acceptance: ${c.trim()}`);
  }
  if (typeof t?.notes === "string" && t.notes.trim()) lines.push(t.notes.trim());
  return lines.length ? taskClipEvidence(lines.join("\n")) : null;
}
/** Assignment text (workflow step / team agent task) as a title: first
 *  line squashed to one line, capped. The id itself is the fallback —
 *  real data, never an invented title. */
function taskTitleFromText(text, fallback) {
  const s = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (!s) return fallback;
  return s.length > TASK_DERIVED_TITLE_CHARS ? s.slice(0, TASK_DERIVED_TITLE_CHARS - 1) + "…" : s;
}
function taskParseJson(value) {
  if (value == null) return null;
  if (typeof value === "object") return value;
  if (typeof value !== "string") return null;
  try {
    const p = JSON.parse(value);
    return p && typeof p === "object" ? p : null;
  } catch {
    return null;
  }
}
/** One board task object ({id, title, status, verification?...}) as a
 *  snapshot entry, or null when it carries no usable id/title/status. */
function taskBoardEntry(t) {
  if (!t || typeof t !== "object") return null;
  if (typeof t.id !== "string" || !t.id) return null;
  if (typeof t.title !== "string" || !t.title) return null;
  if (!taskIsStatus(t.status)) return null;
  const entry = { id: t.id, title: t.title.slice(0, TASK_TITLE_CHARS), status: t.status, ...(typeof t.assignee === "string" && t.assignee ? { assignee: t.assignee.slice(0, 80) } : {}), ...(typeof t.notes === "string" && t.notes ? { notes: t.notes.slice(0, TASK_NOTES_CHARS) } : {}) };
  if (typeof t.kind === "string" && TASK_KINDS.has(t.kind)) entry.kind = t.kind;
  if (typeof t.parent_id === "string" && t.parent_id && t.parent_id.length <= TASK_ID_CHARS) entry.parent = t.parent_id;
  const result = taskResultText(t);
  if (result) entry.evidence = result;
  return entry;
}
/** Merge one entry into the snapshot at seq. Latest seq wins, with one
 *  guard: a task that reached done never regresses to a non-terminal
 *  status (done→active/pending is a stale frame, not a reopen). Terminal
 *  →terminal (done↔blocked) and any non-terminal move still apply. */
const TASK_ID_CHARS = 200;
const TASK_MAP_CAP = 300;
function taskClipAssignee(v) {
  return typeof v === "string" && v ? v.slice(0, 80) : undefined;
}
function taskUpsert(map, entry, seq) {
  // Hostile/buggy rows: unbounded ids/assignees/board sizes must not blow
  // up the DOM or the per-paint derivation. Snapshot cap is 50; 200 map
  // entries leave headroom for clear/update folds.
  if (typeof entry.id !== "string" || !entry.id || entry.id.length > TASK_ID_CHARS) return null;
  const prev = map.get(entry.id);
  if (!prev && map.size >= TASK_MAP_CAP) return null;
  if (entry.assignee !== undefined) {
    const clipped = taskClipAssignee(entry.assignee);
    if (clipped) entry = { ...entry, assignee: clipped };
    else { const { assignee: _drop, ...rest } = entry; entry = rest; }
  }
  if (prev && typeof prev.manualAt === "number" && taskFoldRow < prev.manualAt) return prev;
  if (prev && prev.status === "done" && entry.status !== "done" && entry.status !== "blocked" && entry.status !== "cancelled") return prev;
  if (prev && prev.status === "cancelled" && entry.status !== "cancelled") return prev;
  const next = { ...entry, seq };
  if (!next.evidence && prev?.evidence) next.evidence = prev.evidence;
  if (!next.notes && prev?.notes) next.notes = prev.notes;
  if (!next.assignee && prev?.assignee) next.assignee = prev.assignee;
  if (!next.kind && prev?.kind) next.kind = prev.kind;
  if (!next.parent && prev?.parent) next.parent = prev.parent;
  if (!next.calls && prev?.calls) next.calls = prev.calls;
  if (!next.msgs && prev?.msgs) next.msgs = prev.msgs;
  if (next.manualAt === undefined && typeof prev?.manualAt === "number") next.manualAt = prev.manualAt;
  map.set(entry.id, next);
  if (next.status !== prev?.status) taskNoteSpan(entry.id, next.status, taskFoldRow);
  return next;
}
/** task/todo/plan/task_board/checklist rows: add/update upsert one task,
 *  list refreshes the tasks it names (unlisted tasks stay — a list hides
 *  done tasks unless include_done, so absence is not a deletion), clear
 *  drops the tasks of the cleared status (done by default). */
function taskFoldBoard(map, res, req, seq) {
  const op = typeof res.op === "string"
    ? res.op
    : res.added ? "add" : res.updated ? "update" : Array.isArray(res.tasks) ? "list" : typeof req?.op === "string" ? req.op : "";
  if (op === "add") {
    const e = taskBoardEntry(res.added);
    if (e) taskUpsert(map, e, seq);
    // A feature add returns its phase sub-tasks; a sub-task add returns the re-derived parent.
    for (const c of Array.isArray(res.children) ? res.children.slice(0, 20) : []) {
      const ce = taskBoardEntry(c);
      if (ce) taskUpsert(map, ce, seq);
    }
    const pe = taskBoardEntry(res.parent);
    if (pe) taskUpsert(map, pe, seq);
    return;
  }
  if (op === "update" || op === "cancel" || op === "assign") {
    // Batch (ids) updates several tasks in one call: updated[] is an
    // array there (single-task calls keep the plain object).
    const changed = Array.isArray(res.updated) ? res.updated : [res.updated];
    for (const u of changed.slice(0, 50)) {
      const e = taskBoardEntry(u);
      if (e) taskUpsert(map, e, seq);
    }
    const pe = taskBoardEntry(res.parent);
    if (pe) taskUpsert(map, pe, seq);
    for (const p of Array.isArray(res.parents) ? res.parents.slice(0, 20) : []) {
      const ppe = taskBoardEntry(p);
      if (ppe) taskUpsert(map, ppe, seq);
    }
    for (const id of Array.isArray(res.cancelled_children) ? res.cancelled_children.slice(0, 50) : []) {
      const prev = typeof id === "string" ? map.get(id) : null;
      if (prev && prev.status !== "done") taskUpsert(map, { ...prev, status: "cancelled" }, seq);
    }
    return;
  }
  if (op === "list" && Array.isArray(res.tasks)) {
    for (const t of res.tasks.slice(0, 500)) {
      const e = taskBoardEntry(t);
      if (e) taskUpsert(map, e, seq);
    }
    return;
  }
  if (op === "clear") {
    const status = taskIsStatus(req?.status) ? req.status : "done";
    for (const [id, t] of [...map]) if (t.status === status) map.delete(id);
  }
}
/** Evidence for a team-settled blocked step: the agent's error, else its
 *  first open item, else the bare failure flag — all from the response. */
function taskTeamBlockEvidence(rep) {
  if (!rep) return null;
  if (typeof rep.error === "string" && rep.error.trim()) return taskClipEvidence(rep.error);
  const open = Array.isArray(rep.report?.open) ? rep.report.open.find((x) => typeof x === "string" && x.trim()) : null;
  if (open) return taskClipEvidence(open);
  if (rep.ok === false) return "agent reported failure";
  return null;
}
/** agent_team rows: settled steps carry the board id + final status.
 *  Titles come from the board snapshot when known, else the assignment
 *  text the team call itself carried in its request args, else the id. */
function taskFoldTeam(map, res, req, seq) {
  const textById = new Map();
  for (const a of Array.isArray(req?.agents) ? req.agents : []) {
    if (a && typeof a.task_id === "string" && typeof a.task === "string") textById.set(a.task_id, a.task);
  }
  const reportById = new Map();
  for (const r of Array.isArray(res.reports) ? res.reports : []) {
    if (r && typeof r.taskId === "string") reportById.set(r.taskId, r);
  }
  for (const s of Array.isArray(res.settled) ? res.settled : []) {
    if (!s || typeof s.id !== "string" || !taskIsStatus(s.status)) continue;
    const prev = map.get(s.id);
    const rep = reportById.get(s.id);
    const entry = { id: s.id, title: prev?.title ?? taskTitleFromText(textById.get(s.id), s.id), status: s.status, ...(s.assignee || rep?.role ? { assignee: s.assignee || rep.role } : {}) };
    if (s.status === "blocked") {
      const ev = taskTeamBlockEvidence(rep);
      if (ev) entry.evidence = ev;
    } else if (s.status === "done") {
      const lines = [];
      if (typeof rep?.report?.summary === "string" && rep.report.summary.trim()) lines.push(rep.report.summary.trim());
      for (const c of Array.isArray(rep?.report?.checks) ? rep.report.checks : []) if (typeof c === "string" && c.trim()) lines.push(c.trim());
      if (lines.length) entry.evidence = taskClipEvidence(lines.join("\n"));
    }
    taskUpsert(map, entry, seq);
  }
}
/** agent_workflow rows: step outcomes {id, status, reason?, report?}.
 *  Titles come from the request args' step task text, else the id. */
function taskFoldWorkflow(map, res, req, seq) {
  const textById = new Map();
  for (const s of Array.isArray(req?.steps) ? req.steps : []) {
    if (s && typeof s.id === "string" && typeof s.task === "string") textById.set(s.id, s.task);
  }
  for (const s of Array.isArray(res.steps) ? res.steps : []) {
    if (!s || typeof s.id !== "string" || typeof s.status !== "string") continue;
    const status = s.status === "done" ? "done" : s.status === "failed" || s.status === "blocked" ? "blocked" : null;
    if (!status) continue;
    const prev = map.get(s.id);
    const entry = { id: s.task_id || s.id, title: prev?.title ?? taskTitleFromText(textById.get(s.id), s.id), status, ...(s.assignee ? { assignee: s.assignee } : {}) };
    if (status === "blocked" && typeof s.reason === "string" && s.reason.trim()) entry.evidence = taskClipEvidence(s.reason);
    else if (status === "done") {
      const lines = [];
      if (typeof s.report?.report?.summary === "string" && s.report.report.summary.trim()) lines.push(s.report.report.summary.trim());
      for (const c of Array.isArray(s.report?.report?.checks) ? s.report.report.checks : []) if (typeof c === "string" && c.trim()) lines.push(c.trim());
      if (lines.length) entry.evidence = taskClipEvidence(lines.join("\n"));
    }
    taskUpsert(map, entry, seq);
  }
}
/** workflow_status rows: the stored run record {run: {steps: [{id, role,
 *  status}]}} with run-record statuses pending|running|done|failed. */
function taskFoldWorkflowStatus(map, res, _req, seq) {
  const steps = Array.isArray(res.run?.steps) ? res.run.steps : null;
  if (!steps) return;
  for (const s of steps) {
    if (!s || typeof s.id !== "string" || typeof s.status !== "string") continue;
    const status = s.status === "done" ? "done" : s.status === "running" ? "active" : s.status === "failed" ? "blocked" : s.status === "pending" ? "pending" : null;
    if (!status) continue;
    const prev = map.get(s.id);
    taskUpsert(map, { id: s.task_id || s.id, title: prev?.title ?? s.id, status, ...(s.assignee || s.role ? { assignee: s.assignee || s.role } : {}) }, seq);
  }
}
/** durable_workflow_* rows: create/status/continue/reconcile all return
 *  {run: {steps: [{id, role, depends_on, state, attempts, reason?,
 *  summary?}]}} with states pending|running|done|failed|blocked; list
 *  returns {runs: [{id, states: [{id, state}]}]}. Step task text comes
 *  from the create call's request args when this turn carries it. */
function taskFoldDurable(map, res, req, seq) {
  const textById = new Map();
  for (const s of Array.isArray(req?.steps) ? req.steps : []) {
    if (s && typeof s.id === "string" && typeof s.task === "string") textById.set(s.id, s.task);
  }
  const foldState = (id, state, reason, assignee) => {
    if (typeof id !== "string" || typeof state !== "string") return;
    const status = state === "done" ? "done" : state === "running" ? "active" : state === "failed" || state === "blocked" ? "blocked" : state === "pending" ? "pending" : null;
    if (!status) return;
    const prev = map.get(id);
    const entry = { id, title: prev?.title ?? taskTitleFromText(textById.get(id), id), status, ...(assignee ? { assignee } : {}) };
    if (typeof reason === "string" && reason.trim()) entry.evidence = taskClipEvidence(reason);
    taskUpsert(map, entry, seq);
  };
  if (res.run && Array.isArray(res.run.steps)) {
    for (const s of res.run.steps) foldState(s?.task_id || s?.id, s?.state, s?.reason, s?.assignee || s?.role);
    return;
  }
  if (Array.isArray(res.runs)) {
    for (const r of res.runs) {
      if (!r || !Array.isArray(r.states)) continue;
      for (const s of r.states) foldState(s?.id, s?.state, null);
    }
  }
}
/** In-flight calls fold from their streaming request arguments, so an
 *  active task (and any result text already in the call) is visible
 *  before the tool result lands. Board add uses a stream-scoped id
 *  until the result assigns the real one; update resolves id prefixes
 *  against known tasks. Nothing is invented: titles/status/notes all
 *  come from the arguments themselves. */
function taskFoldStreaming(map, row, req, seq, streamIds) {
  if (!req || typeof req !== "object") return;
  const name = typeof row.name === "string" ? row.name : "";
  const track = (id) => { if (streamIds) streamIds.add(id); return id; };
  if (TASK_ROW_NAMES.has(name)) {
    const op = typeof req.op === "string" ? req.op : "list";
    if (op === "add" && typeof req.title === "string" && req.title.trim()) {
      const entry = { id: track(`stream:${row.callId || seq}`), title: req.title.slice(0, TASK_TITLE_CHARS), status: taskIsStatus(req.status) ? req.status : "pending", ...(typeof req.assignee === "string" && req.assignee ? { assignee: req.assignee } : {}), ...(typeof req.kind === "string" && TASK_KINDS.has(req.kind) ? { kind: req.kind } : {}), ...(typeof req.notes === "string" && req.notes ? { notes: req.notes.slice(0, TASK_NOTES_CHARS) } : {}) };
      const result = taskResultText(req);
      if (result) entry.evidence = result;
      taskUpsert(map, entry, seq);
    } else if (op === "update" && typeof req.id === "string" && req.id) {
      const prev = map.get(req.id) ?? [...map.values()].find((t) => t.id.startsWith(req.id));
      const entry = {
        id: prev?.id ?? req.id,
        title: (typeof req.title === "string" && req.title.trim() ? req.title : prev?.title ?? req.id).slice(0, TASK_TITLE_CHARS),
        status: taskIsStatus(req.status) ? req.status : prev?.status ?? "active",
        ...(typeof req.assignee === "string" && req.assignee ? { assignee: req.assignee } : prev?.assignee ? { assignee: prev.assignee } : {}),
        ...(typeof req.notes === "string" && req.notes ? { notes: req.notes.slice(0, TASK_NOTES_CHARS) } : {}),
      };
      const result = taskResultText(req);
      if (result) entry.evidence = result;
      taskUpsert(map, entry, seq);
    }
    return;
  }
  if (name === "agent_team") {
    (Array.isArray(req.agents) ? req.agents : []).forEach((a, i) => {
      if (!a) return;
      const id = typeof a.task_id === "string" && a.task_id ? a.task_id : track(`stream:team:${row.callId || seq}:${i}`);
      const prev = map.get(id);
      taskUpsert(map, { id, title: prev?.title ?? taskTitleFromText(a.task, id), status: "active", ...(a.role ? { assignee: a.role } : {}) }, seq);
    });
    return;
  }
  if (name === "agent_workflow" || name.startsWith("durable_workflow_")) {
    for (const st of Array.isArray(req.steps) ? req.steps : []) {
      if (!st || typeof st.id !== "string") continue;
      const prev = map.get(st.id);
      if (prev && prev.status !== "pending") continue;
      taskUpsert(map, { id: st.id, title: prev?.title ?? taskTitleFromText(st.task, st.id), status: "pending", ...(st.role ? { assignee: st.role } : {}) }, seq);
    }
  }
}
/** Client mirror of toolbox/task-features.ts featureRollup: a feature's
 *  status follows its sub-tasks, so the panel is right even when the
 *  parent's own tool row is stale. */
function taskRollupStatus(kids) {
  const live = kids.filter((k) => k.status !== "cancelled");
  if (!kids.length) return null;
  if (!live.length) return "cancelled";
  const done = live.filter((k) => k.status === "done").length;
  if (done === live.length) return "done";
  if (live.some((k) => k.status === "active")) return "active";
  if (live.some((k) => k.status === "blocked")) return "blocked";
  return done > 0 ? "active" : "pending";
}
/** Final snapshot order. Plain boards: status-ordered (active, pending,
 *  blocked, done, cancelled). With features: each feature is followed by its
 *  sub-tasks in phase order (scope→complete), features status-ordered;
 *  a cancelled feature cancels its open sub-tasks, and a feature's status is
 *  rolled up from its sub-tasks. */
function taskArrange(map) {
  const all = [...map.values()];
  const features = all.filter((t) => t.kind === "feature");
  const byParent = new Map();
  for (const t of all) if (t.parent && map.has(t.parent)) (byParent.get(t.parent) ?? byParent.set(t.parent, []).get(t.parent)).push(t);
  for (const f of features) {
    const kids = byParent.get(f.id) ?? [];
    if (f.status === "cancelled") { for (const k of kids) if (k.status !== "done") k.status = "cancelled"; continue; }
    const roll = taskRollupStatus(kids);
    if (roll && !(roll === "cancelled" && f.status !== "cancelled")) f.status = roll;
  }
  const byStatus = (a, b) => TASK_STATUS_ORDER[a.status] - TASK_STATUS_ORDER[b.status] || a.seq - b.seq;
  if (!features.length) return all.sort(byStatus).slice(0, TASK_CAP);
  const kidIds = new Set();
  const out = [];
  const phase = (t) => TASK_PHASE_ORDER[t.kind] ?? 9;
  const loose = all.filter((t) => t.kind !== "feature" && !(t.parent && map.get(t.parent)?.kind === "feature"));
  for (const t of [...features, ...loose].sort(byStatus)) {
    out.push(t);
    if (t.kind === "feature") {
      for (const k of (byParent.get(t.id) ?? []).sort((a, b) => phase(a) - phase(b) || a.seq - b.seq)) { out.push(k); kidIds.add(k.id); }
    }
  }
  return out.slice(0, TASK_CAP_FEATURES);
}
/** The per-turn task snapshot: [{id, title, status, seq, evidence?}],
 *  status-ordered (active, pending, blocked, done), capped at 50.
 *  Base is the persisted snapshot when present — m._m.tasks (restored by
 *  ui/chat-persistence.js) else m._m.timeline.tasks — then this turn's
 *  tool rows fold on top in order. No row, no task: nothing is invented,
 *  and a failed call (ok === false) or an unparseable response changes
 *  nothing. Rows still running or waiting carry no result yet and fold
 *  nothing; the live slice re-derives as their results arrive. */
function deriveTaskSnapshot(m, i) {
  const map = new Map();
  let nextSeq = 0;
  taskSpans.clear();
  const stored = Array.isArray(m?._m?.tasks) ? m._m.tasks : Array.isArray(m?._m?.timeline?.tasks) ? m._m.timeline.tasks : null;
  if (stored) {
    for (const t of stored.slice(0, 500)) {
      if (!t || typeof t !== "object") continue;
      if (typeof t.id !== "string" || !t.id || t.id.length > TASK_ID_CHARS) continue;
      if (typeof t.title !== "string" || !t.title) continue;
      if (!taskIsStatus(t.status)) continue;
      const seq = Number.isFinite(t.seq) ? Math.floor(t.seq) : nextSeq;
      const entry = { id: t.id, title: t.title.slice(0, TASK_TITLE_CHARS), status: t.status, seq, ...(typeof t.assignee === "string" && t.assignee ? { assignee: t.assignee.slice(0, 80) } : {}), ...(typeof t.notes === "string" && t.notes ? { notes: t.notes.slice(0, TASK_NOTES_CHARS) } : {}) };
      if (typeof t.evidence === "string" && t.evidence) entry.evidence = taskClipEvidence(t.evidence);
      if (typeof t.kind === "string" && TASK_KINDS.has(t.kind)) entry.kind = t.kind;
      if (typeof t.parent === "string" && t.parent) entry.parent = t.parent.slice(0, TASK_ID_CHARS);
      if (Number.isFinite(t.manualAt)) entry.manualAt = Math.floor(t.manualAt);
      if (Array.isArray(t.calls)) {
        const calls = [];
        for (const c of t.calls.slice(0, TASK_CALLS_CAP)) {
          const label = typeof c?.label === "string" ? c.label.slice(0, TASK_CALL_LABEL_CHARS) : "";
          if (!label) continue;
          calls.push({
            id: typeof c?.id === "string" ? c.id.slice(0, 48) : "",
            ...(typeof c?.name === "string" && c.name ? { name: c.name.slice(0, 40) } : {}),
            label,
            ok: c?.ok !== false,
          });
        }
        if (calls.length) entry.calls = calls;
      }
      if (Array.isArray(t.msgs)) {
        const msgs = [];
        for (const msg of t.msgs.slice(0, TASK_MSGS_CAP)) {
          const text = typeof msg?.text === "string" ? msg.text.slice(0, TASK_MSG_CHARS) : "";
          if (!text) continue;
          msgs.push({ id: typeof msg?.id === "string" ? msg.id.slice(0, 48) : "", text });
        }
        if (msgs.length) entry.msgs = msgs;
      }
      map.set(t.id, entry);
      // A task carried active from an earlier turn is still on the job:
      // its window covers this turn's rows from the start.
      if (t.status === "active") taskNoteSpan(t.id, "active", -1);
      nextSeq = Math.max(nextSeq, seq + 1);
    }
  }
  const rows = typeof toolRowsFor === "function" ? toolRowsFor(m, i) : [];
  const rowList = (Array.isArray(rows) ? rows : []).slice(-500);
  const liveStreams = new Set();
  for (const [rowIdx, row] of rowList.entries()) {
    taskFoldRow = rowIdx;
    const seq = nextSeq++;
    if (!row || row.ok === false) continue;
    const req = taskParseJson(row.request);
    if (row.running || row.pending) { taskFoldStreaming(map, row, req, seq, liveStreams); continue; }
    const res = taskParseJson(row.response);
    if (!res) continue;
    const name = typeof row.name === "string" ? row.name : "";
    if (TASK_ROW_NAMES.has(name)) taskFoldBoard(map, res, req, seq);
    else if (name === "agent_team") taskFoldTeam(map, res, req, seq);
    else if (name === "agent_workflow") taskFoldWorkflow(map, res, req, seq);
    else if (name === "workflow_status") taskFoldWorkflowStatus(map, res, req, seq);
    else if (name.startsWith("durable_workflow_")) taskFoldDurable(map, res, req, seq);
  }
  taskFoldRow = Infinity;
  // Provisional stream rows exist only while their call is in flight.
  // Once the result lands (or a persisted snapshot kept one whose call
  // has since finished), drop every stream entry this pass did not
  // regenerate — otherwise the same task shows twice: its stream:… row
  // beside the real id its result assigned.
  for (const key of [...map.keys()]) {
    if (key.startsWith("stream:") && !liveStreams.has(key)) map.delete(key);
  }
  // Tool calls and messages belong under their task: the task row shows
  // what it took to do the work and what the agent said while doing it.
  // A call binds explicitly when its arguments name the task (team/
  // workflow task_id), otherwise both attach to the task(s) active while
  // the row ran. task-tool rows are the board's own bookkeeping — the row
  // already reflects them — so calls from them stay out of the nest.
  const putNested = (arr, item, cap) => {
    const at = arr.findIndex((x) => x.id === item.id);
    if (at >= 0) { arr[at] = item; return; }
    if (arr.length < cap) arr.push(item);
  };
  for (const [rowIdx, row] of rowList.entries()) {
    if (!row) continue;
    const name = typeof row.name === "string" ? row.name : "";
    const req = TASK_ROW_NAMES.has(name) ? null : taskParseJson(row.request);
    let targets = req ? taskCallTaskIds(req).filter((id) => map.has(id)).slice(0, 4) : [];
    if (!targets.length) {
      for (const [id, spans] of taskSpans) {
        if (!map.has(id)) continue;
        if (spans.some((s) => rowIdx >= s.from && (s.until == null || rowIdx <= s.until))) targets.push(id);
        if (targets.length >= 3) break;
      }
    }
    if (!targets.length) continue;
    const call = req ? {
      id: String(row.callId || row.key || `r${rowIdx}`).slice(0, 48),
      name,
      label: taskCallLabel(row),
      ok: row.ok,
    } : null;
    const interim = typeof row.interim === "string" && row.interim.trim()
      ? { id: `t${i}:m${rowIdx}`.slice(0, 48), text: row.interim.trim().slice(0, TASK_MSG_CHARS) }
      : null;
    for (const id of targets) {
      const e = map.get(id);
      if (!e) continue;
      if (call) {
        if (!Array.isArray(e.calls)) e.calls = [];
        putNested(e.calls, call, TASK_CALLS_CAP);
      }
      if (interim) {
        if (!Array.isArray(e.msgs)) e.msgs = [];
        putNested(e.msgs, interim, TASK_MSGS_CAP);
      }
    }
  }
  // The closing message (or the text streaming in right now) belongs to
  // the task the stream is working on — refreshed in place each paint.
  // Only the assistant's stream: the user's request text is already the
  // task's title/notes, never a nested message.
  const tail = m?.role === "assistant" && typeof m?.content === "string" ? m.content.trim() : "";
  if (tail) {
    const at = Math.max(0, rowList.length - 1);
    const item = { id: `t${i}:tail`.slice(0, 48), text: tail.slice(0, TASK_MSG_CHARS) };
    for (const [id, spans] of taskSpans) {
      const e = map.get(id);
      if (!e) continue;
      if (!spans.some((s) => at >= s.from && (s.until == null || at <= s.until))) continue;
      if (!Array.isArray(e.msgs)) e.msgs = [];
      putNested(e.msgs, item, TASK_MSGS_CAP);
    }
  }
  const cancelled = taskUserCancelled();
  for (const t of map.values()) if (t.status !== "done" && cancelled.has(t.id)) t.status = "cancelled";
  return taskArrange(map);
}
/** Resume-state override for an active task's mark: while the run is
 *  only resuming or parked, the panel must not claim "running". */
function taskResumeMark(resumeState) {
  if (resumeState?.state === "resuming") return "◌ resuming";
  if (resumeState?.state === "parked") return "◌ parked";
  return null;
}
function taskResumeCountsSuffix(resumeState) {
  if (resumeState?.state === "resuming") {
    const next = Number.isFinite(resumeState.nextInMs) ? `, next try in ${Math.ceil(resumeState.nextInMs / 1000)}s` : "";
    return ` · resuming (attempt ${resumeState.attempt ?? "?"}${next})`;
  }
  if (resumeState?.state === "parked") return " · parked — waiting to resume";
  return "";
}
function taskStatusMark(status, resumeState) {
  if (status === "active") return taskResumeMark(resumeState) ?? "● running";
  if (status === "done") return "✓ done";
  if (status === "blocked") return "✗ blocked";
  if (status === "cancelled") return "⊘ cancelled";
  return "○ queued";
}
function taskRowClass(status) {
  return ["tl-task", status === "done" ? "tl-task-done" : "", status === "blocked" ? "tl-task-blocked" : "", status === "cancelled" ? "tl-task-cancelled" : "", status === "active" ? "tl-running" : ""].filter(Boolean).join(" ");
}
/** One task row. The title is .tl-lbl so a done task strikes through
 *  per dashboard.css; the status span is .tl-task-status (its colour
 *  comes from the row's state class). Every
 *  string is esc()aped — board titles and workflow text are
 *  model-generated and untrusted. No duration span: task durations are
 *  not measured, and the transcript shows no placeholder for them. */
function taskRowHtml(task, resumeState) {
  const cls = taskResumeMark(resumeState) && task.status === "active"
    ? taskRowClass(task.status).replace(" tl-running", "")
    : taskRowClass(task.status);
  // Leading "@"s are display convention only: stored assignees may already
  // carry one ("@builder"), and prepending again reads as "@@builder".
  const owner = `<span class="tl-task-assignee">${task.assignee ? "@" + esc(String(task.assignee).replace(/^@+/, "")) : ""}</span>`;
  // Cancel is always visible on every task row (chat + pinned bar);
  // terminal tasks show it disabled. Cancelling an active/streaming
  // task also stops the run (see the click handler).
  const terminal = task.status === "done" || task.status === "cancelled";
  const cancel = `<button type="button" class="tl-task-cancel" data-task-cancel="${esc(task.id)}" data-task-cancel-status="${esc(task.status)}"${terminal ? " disabled" : ""} title="${terminal ? "Task already " + esc(task.status) : "Cancel task" + (task.status === "active" ? " and stop the run" : "")}" aria-label="Cancel task">✕</button>`;
  // The tool calls (and their results) this task's work produced — and
  // what the agent said while doing it — one line each. They live inside
  // the click-open detail, not the row: the row is one compact line.
  const ev = task.evidence ? `<div class="tl-task-evidence">${esc(task.evidence)}</div>` : "";
  const calls = taskCallsHtml(task);
  const callsHtml = calls ? `<div class="tl-task-calls">${calls}</div>` : "";
  const msgs = taskMsgsHtml(task);
  const msgsHtml = msgs ? `<div class="tl-task-msgs">${msgs}</div>` : "";
  // The name shows on exactly one line (ellipsis when it overflows); the
  // full title, its notes, and every nested result block render in one
  // rectangle under the row when the reader clicks the name/ellipsis —
  // the rectangle scrolls, so every character is reachable. Folded state
  // survives repaints via taskDescOpen.
  const descOpen = taskDescOpen.has(String(task.id));
  const descText = task.notes ? `${task.title}\n\n${task.notes}` : String(task.title);
  const descHtml = `<div class="tl-task-desc"${descOpen ? "" : " hidden"}><div class="tl-task-desc-text">${esc(descText)}</div>${ev}${callsHtml}${msgsHtml}</div>`;
  // Literal spaces between the spans: flex/grid gaps are invisible to text
  // selection, copy and screen readers, which otherwise read
  // "● runningCreate … simulation@builder✕" as one run-on word string.
  // (Whitespace-only anonymous flex/grid items are not rendered, so the
  // visual layout is unchanged.)
  return `<div class="${cls}" data-task-id="${esc(task.id)}" data-task-seq="${esc(task.seq)}" data-task-status="${esc(task.status)}"${task.kind ? ` data-task-kind="${esc(task.kind)}"` : ""}${task.parent ? ` data-task-parent="${esc(task.parent)}"` : ""}><span class="tl-task-status">${esc(taskStatusMark(task.status, resumeState))}</span> <span class="tl-lbl tl-task-name" role="button" tabindex="0" data-task-name="${esc(task.id)}" aria-expanded="${descOpen}" title="${esc(task.title)}">${esc(task.title)}</span> ${owner} ${cancel}${descHtml}</div>`;
}

// Task-name expansion state: clicking the ellipsized name (or its row's
// name span) toggles the description rectangle under the row. It survives
// repainted rows (the snapshot re-renders from this set) so a section the
// reader opened is never re-hidden by the next update.
const taskDescOpen = new Set();
function taskDescToggle(el) {
  const id = el.getAttribute("data-task-name");
  if (!id) return;
  const row = el.closest(".tl-task");
  const desc = row?.querySelector(":scope > .tl-task-desc");
  const open = !taskDescOpen.has(id);
  if (open) taskDescOpen.add(id); else taskDescOpen.delete(id);
  el.setAttribute("aria-expanded", String(open));
  if (desc) {
    if (open) desc.removeAttribute("hidden");
    else desc.setAttribute("hidden", "");
    return;
  }
  // Row rendered without the rectangle (older snapshot): build it from the
  // label's full text so the click always shows something real.
  if (!row || !open) return;
  const d = document.createElement("div");
  d.className = "tl-task-desc";
  d.textContent = el.getAttribute("title") || el.textContent || "";
  row.insertBefore(d, row.querySelector(".tl-task-evidence, .tl-task-calls, .tl-task-msgs") ?? null);
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("click", (e) => {
    const el = e.target?.closest?.(".tl-task-name");
    if (!el) return;
    e.preventDefault();
    taskDescToggle(el);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const el = e.target?.closest?.(".tl-task-name");
    if (!el) return;
    e.preventDefault();
    taskDescToggle(el);
  });
}
/** Header-level cancel for running tasks: always visible in the task
 *  header / pinned bar whenever a task is active, even when the task
 *  list is collapsed — the per-row ✕ lives inside the collapsible
 *  body, so without this a running task cannot be cancelled from a
 *  contracted view. */
function taskCancelRunningHtml(tasks) {
  const active = (tasks ?? []).filter((x) => x.status === "active");
  if (!active.length) return "";
  const ids = active.map((x) => x.id).join(",");
  return `<button type="button" class="tl-task-cancel-running" data-task-cancel-running="${esc(ids)}" title="Cancel ${active.length} running task${active.length === 1 ? "" : "s"} and stop the run" aria-label="Cancel running tasks">✕ cancel running${active.length > 1 ? ` (${active.length})` : ""}</button>`;
}
function taskProgressHtml(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const done = list.filter((x) => x.status === "done").length;
  const pct = list.length ? Math.round((done / list.length) * 100) : 0;
  return `<span class="tl-task-progress" role="progressbar" aria-label="Tasks complete" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></span>`;
}
/** One-line live summary for the header: what is running now, else the
 *  latest result that streamed in — visible even when collapsed. Clipped
 *  to one short line: the summary is a preview, never a second rendering
 *  of the full text (the detail rectangle carries that, exactly once). */
function taskSummaryClip(v) {
  let s = String(v ?? "").split("\n")[0];
  // Evidence like `done ["criterion": …]` is a verdict plus raw JSON —
  // show the verdict, drop the payload; the full text lives in the detail.
  const j = s.indexOf(" [\"");
  if (j > 0) s = s.slice(0, j);
  return s.length > 120 ? s.slice(0, 119) + "…" : s;
}
function taskHeaderSummary(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const active = list.filter((t) => t.status === "active");
  if (active.length) return `▶ ${active.map((t) => taskSummaryClip(t.title)).join(" · ")}`;
  const withResult = [...list].filter((t) => t.evidence).sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))[0];
  if (withResult) return `${taskSummaryClip(withResult.title)}: ${taskSummaryClip(withResult.evidence)}`;
  const next = list.find((t) => t.status === "pending");
  return next ? `next: ${taskSummaryClip(next.title)}` : "";
}
function taskCountsText(tasks) {
  const counts = { active: 0, pending: 0, blocked: 0, done: 0, cancelled: 0 };
  for (const t of tasks ?? []) if (taskIsStatus(t?.status)) counts[t.status]++;
  return ["active", "pending", "blocked", "done", "cancelled"].filter((s) => counts[s] > 0).map((s) => `${counts[s]} ${s}`).join(" · ");
}
/** The tasks entry: a collapsed tl-entry reusing the timeline row
 *  treatment (tl-row-btn, tl-chev, tl-lbl, the counts summary, tl-body).
 *  No count badge and no duration placeholder — the counts text is the
 *  summary, exactly as the work block's label names its tools. Collapsed
 *  by default; the reader's open/closed choice lives on m._m via
 *  tlIsOpen. Empty string when there is nothing to show — no invented
 *  section. */
function taskEntryHtml(tasks, m, ctx) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (!list.length) return "";
  // The plumbing key is tasks:<messageIndex> (see tlEntryKey in
  // ui/chat-render-timeline.js); emit it here too so two turns with
  // tasks never share one bare key and one open/closed state. Only
  // when ctx carries no messageIndex (direct renderer calls, tests)
  // fall back to the bare "tasks" key.
  const key = Number.isFinite(ctx?.messageIndex) ? `tasks:${ctx.messageIndex}` : "tasks";
  const open = typeof tlIsOpen === "function" ? tlIsOpen(m, key, true) : true; // tasks + status always visible unless reader folded
  const resumeState = ctx?.resumeState ?? m?._m?.resumeState ?? null;
  const running = !taskResumeMark(resumeState) && list.some((t) => t.status === "active");
  const counts = taskCountsText(list) + taskResumeCountsSuffix(resumeState);
  const summary = taskHeaderSummary(list);
  const done = list.filter((t) => t.status === "done").length;
  return `<div class="tl-entry tl-tasks-entry${running ? " tl-tasks-live" : ""}" data-tl-key="${key}"><div role="button" tabindex="0" class="tl-row-btn kono-collapse-btn${running ? " tl-running" : ""}" data-tl-key="${key}" data-state="${open ? "open" : "closed"}" aria-expanded="${open}"><span class="tl-chev kono-collapse-chev" aria-hidden="true">▸</span><span class="tl-lbl">Tasks ${done}/${list.length}</span>${counts ? `<span class="tl-tools">${esc(counts)}</span>` : ""}${summary ? `<span class="tl-task-live-summary">${esc(summary)}</span>` : ""}${taskProgressHtml(list)}${taskCancelRunningHtml(list)}</div><div class="tl-body kono-collapse-body"${open ? "" : " hidden"}><div class="tl-task-list">${list.map((t) => taskRowHtml(t, resumeState)).join("")}</div></div></div>`;
}
// User-cancelled task ids, persisted so a repaint/reload (snapshot is
// derived from old tool rows) cannot resurrect a cancelled task. The
// board row itself is cancelled server-side via op:"cancel".
function taskUserCancelled() {
  try { return new Set(JSON.parse(localStorage.getItem("kono_cancelled_tasks") || "[]")); } catch { return new Set(); }
}
function taskMarkUserCancelled(id) {
  const set = taskUserCancelled(); set.add(id);
  try { localStorage.setItem("kono_cancelled_tasks", JSON.stringify([...set].slice(-200))); } catch {}
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function" && !document.__konoTaskCancel) {
  document.__konoTaskCancel = true;
  document.addEventListener("click", async (e) => {
    const runningBtn = e.target?.closest?.("[data-task-cancel-running]");
    if (runningBtn && !runningBtn.disabled) {
      e.preventDefault(); e.stopPropagation();
      const ids = String(runningBtn.getAttribute("data-task-cancel-running") || "").split(",").filter(Boolean);
      const cs = typeof activeConvState === "function" ? activeConvState() : null;
      runningBtn.disabled = true; runningBtn.textContent = "cancelling…";
      if (cs) { cs.userStopped = true; try { userStopped = true; } catch {} cs.ctl?.abort(); }
      for (const id of ids) taskMarkUserCancelled(id);
      if (typeof renderThread === "function") renderThread();
      if (typeof syncTaskPin === "function") { taskPinSig = ""; syncTaskPin(); }
      for (const id of ids) {
        if (String(id).startsWith("stream:")) continue;
        try {
          await req("/v1/tools/execute", { method: "POST", admin: true, session: cs?.session ?? "", purpose: "cancel running tasks", body: { name: "task", arguments: { op: "cancel", id, notes: "Cancelled by the user (cancel running)." } } });
        } catch { /* local cancel already applied; board row reconciles on next snapshot */ }
      }
      return;
    }
    const btn = e.target?.closest?.("[data-task-cancel]");
    if (!btn || btn.disabled) return;
    e.preventDefault(); e.stopPropagation();
    const id = btn.getAttribute("data-task-cancel");
    const status = btn.getAttribute("data-task-cancel-status") || "";
    const cs = typeof activeConvState === "function" ? activeConvState() : null;
    btn.disabled = true; btn.textContent = "…";
    // Cancel stops: an active (or still-streaming) task is the live
    // run — abort it now, before the board round-trip. A pending task
    // that is a queued follow-up is pulled from the queue so it never
    // dispatches. Other queued tasks are separate and keep waiting.
    const stopRun = () => {
      if (!cs) return;
      cs.userStopped = true;
      try { userStopped = true; } catch {}
      cs.ctl?.abort();
    };
    if (cs && Array.isArray(cs.queue)) {
      const before = cs.queue.length;
      cs.queue = cs.queue.filter((item) => item.taskId !== id && !(item.taskIds ?? []).includes(id));
      if (cs.queue.length !== before && typeof paintQueueBar === "function") paintQueueBar();
    }
    if (status === "active" || String(id).startsWith("stream:")) stopRun();
    taskMarkUserCancelled(id);
    if (typeof renderThread === "function") renderThread();
    if (typeof syncTaskPin === "function") { taskPinSig = ""; syncTaskPin(); }
    if (String(id).startsWith("stream:")) return; // not on the board yet; stopping the run is the cancel
    try {
      const d = await req("/v1/tools/execute", { method: "POST", admin: true, session: cs?.session ?? "", purpose: "cancel task", body: { name: "task", arguments: { op: "cancel", id, notes: "Cancelled by the user." } } });
      const r = d?.results?.[0];
      if (r && r.ok === false) throw new Error(r.error || "cancel failed");
    } catch {
      btn.disabled = false; btn.textContent = "✕"; btn.title = "Cancel saved locally; board update failed — retry";
    }
  }, true);
}

// ---- pinned task bar: locked at the top of the chat view ----
// One bar, always visible above the thread (not scrolling with it),
// distinct accent-tinted background, expand/contract, and an
// incomplete-only filter. Shows the latest turn's task snapshot.
let taskPinSig = "";
function taskPinState() {
  try { return { open: localStorage.getItem("kono_task_pin_open") !== "0", incomplete: localStorage.getItem("kono_task_pin_incomplete") === "1" }; }
  catch { return { open: true, incomplete: false }; }
}
function syncTaskPin() {
  const bar = typeof document !== "undefined" ? document.getElementById("task-pin") : null;
  if (!bar || typeof conv === "undefined" || !Array.isArray(conv.messages)) return;
  let tasks = [];
  for (let i = conv.messages.length - 1; i >= 0; i--) {
    const snap = deriveTaskSnapshot(conv.messages[i], i);
    if (snap.length) { tasks = snap; break; }
  }
  const { open, incomplete } = taskPinState();
  const shown = incomplete ? tasks.filter((x) => x.status !== "done" && x.status !== "cancelled") : tasks;
  const boardUi = typeof taskBoardPinSig === "function" ? taskBoardPinSig() : "";
  const sig = JSON.stringify([open, incomplete, boardUi, tasks.map((x) => [x.id, x.status, x.title, x.assignee ?? "", x.evidence ?? "", x.kind ?? "", x.parent ?? ""])]);
  if (sig === taskPinSig && bar.childElementCount) return;
  taskPinSig = sig;
  if (!tasks.length && !(typeof taskBoardFormOpen === "function" && taskBoardFormOpen())) { bar.hidden = true; bar.replaceChildren(); return; }
  if (typeof taskBoardPinHtml === "function") { bar.hidden = false; bar.innerHTML = taskBoardPinHtml(tasks, { open, incomplete }); taskBoardAfterPaint(bar); return; }
  const done = tasks.filter((x) => x.status === "done").length;
  const counts = taskCountsText(tasks);
  bar.hidden = false;
  bar.innerHTML = `<div class="task-pin-head"><button type="button" class="task-pin-toggle" data-task-pin="toggle" aria-expanded="${open}" title="${open ? "Contract" : "Expand"} task list">${open ? "▾" : "▸"} Tasks ${done}/${tasks.length}</button>${counts ? `<span class="task-pin-counts">${esc(counts)}</span>` : ""}<span class="task-pin-summary">${esc(taskHeaderSummary(tasks))}</span>${taskProgressHtml(tasks)}${taskCancelRunningHtml(tasks)}<button type="button" class="task-pin-filter${incomplete ? " on" : ""}" data-task-pin="filter" aria-pressed="${incomplete}" title="Show incomplete tasks only">incomplete</button></div>${open ? `<div class="tl-task-list task-pin-list" data-view-state-key="task-pin-list">${shown.length ? shown.map((x) => taskRowHtml(x, null)).join("") : `<div class="task-pin-empty">No incomplete tasks</div>`}</div>` : ""}`;
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function" && !document.__konoTaskPin) {
  document.__konoTaskPin = true;
  document.addEventListener("click", (e) => {
    const btn = e.target?.closest?.("[data-task-pin]");
    if (!btn) return;
    const { open, incomplete } = taskPinState();
    try {
      if (btn.dataset.taskPin === "toggle") localStorage.setItem("kono_task_pin_open", open ? "0" : "1");
      else localStorage.setItem("kono_task_pin_incomplete", incomplete ? "0" : "1");
    } catch {}
    taskPinSig = "";
    syncTaskPin();
  });
}
// ---- end chat tasks ----
