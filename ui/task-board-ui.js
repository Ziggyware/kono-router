// Granular task board UI: the pinned Tasks bar as a scrollable, collapsible
// tree — one FEATURE group per feature with its scope / design / implement /
// test / complete sub-tasks — plus manual create / edit / cancel.
//
// Loaded after ui/chat-render-tasks-live.js. ui/chat-render-tasks.js owns the
// snapshot (deriveTaskSnapshot / taskArrange) and calls taskBoardPinHtml,
// taskBoardPinSig, taskBoardFormOpen and taskBoardAfterPaint from syncTaskPin
// when they exist; when this file is absent the old flat bar renders.
// Classic script (shared globals). Every dynamic string goes through esc().
// ---- task board ui ----
const TASK_BOARD_OPEN_KEY = "kono_task_board_open";
const TASK_BOARD_STATUSES = ["pending", "active", "blocked", "done", "cancelled"];
const TASK_BOARD_ICON = { pending: "○", active: "●", blocked: "✗", done: "✓", cancelled: "⊘" };
const TASK_BOARD_LABEL = { pending: "queued", active: "running", blocked: "blocked", done: "done", cancelled: "cancelled" };
const TASK_BOARD_KIND_LABEL = { scope: "scope", design: "design", implement: "implement", test: "test", complete: "complete" };

/** In-memory inline form: {mode: "feature"|"subtask"|"edit", id?, parent?,
 *  title, status, evidence, error, busy, focus}. Value edits are mirrored
 *  here on every input so a repaint never loses what the user typed. */
let taskBoardForm = null;

function taskBoardOpenMap() {
  try { const v = JSON.parse(localStorage.getItem(TASK_BOARD_OPEN_KEY) || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}
function taskBoardSetOpen(id, open) {
  const map = taskBoardOpenMap();
  map[id] = open;
  const keys = Object.keys(map);
  if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete map[k];
  try { localStorage.setItem(TASK_BOARD_OPEN_KEY, JSON.stringify(map)); } catch {}
}
/** A feature is open unless the reader chose otherwise; by default only the
 *  ones with work in flight (active/blocked) are open so the panel stays short. */
function taskBoardIsOpen(feature, map = taskBoardOpenMap()) {
  if (Object.prototype.hasOwnProperty.call(map, feature.id)) return !!map[feature.id];
  return feature.status === "active" || feature.status === "blocked";
}
function taskBoardFormOpen() { return !!taskBoardForm; }
function taskBoardPinSig() {
  return JSON.stringify([taskBoardForm ? [taskBoardForm.mode, taskBoardForm.id ?? "", taskBoardForm.parent ?? "", taskBoardForm.error ?? "", !!taskBoardForm.busy] : null, taskBoardOpenMap()]);
}

function taskBoardGroups(tasks) {
  const ids = new Set(tasks.map((t) => t.id));
  const kids = new Map();
  for (const t of tasks) if (t.parent && ids.has(t.parent)) (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)).push(t);
  const features = tasks.filter((t) => t.kind === "feature");
  const loose = tasks.filter((t) => t.kind !== "feature" && !(t.parent && ids.has(t.parent)));
  return { features, loose, kids };
}
function taskBoardTerminal(t) { return t.status === "done" || t.status === "cancelled"; }
function taskBoardCounts(kids) {
  const live = kids.filter((k) => k.status !== "cancelled");
  const done = live.filter((k) => k.status === "done").length;
  return { done, total: live.length, pct: live.length ? Math.round((done / live.length) * 100) : 0 };
}

function taskBoardFormHtml(f) {
  const edit = f.mode === "edit";
  const label = f.mode === "feature" ? "Feature name" : f.mode === "subtask" ? "Sub-task" : "Task title";
  const status = edit ? `<select name="status" aria-label="Status" class="tb-select">${TASK_BOARD_STATUSES.map((s) => `<option value="${s}"${f.status === s ? " selected" : ""}>${TASK_BOARD_LABEL[s]}</option>`).join("")}</select>` : "";
  const evidence = edit ? `<input type="text" name="evidence" class="tb-input tb-evidence" maxlength="500" value="${esc(f.evidence ?? "")}" placeholder="Evidence to mark done (test result, file, value)" aria-label="Completion evidence"${f.status === "done" ? "" : " hidden"}>` : "";
  return `<form class="tb-form" data-tb-form="${esc(f.mode)}" data-id="${esc(f.id ?? "")}" data-parent="${esc(f.parent ?? "")}" novalidate><input type="text" name="title" class="tb-input" maxlength="200" value="${esc(f.title ?? "")}" placeholder="${esc(label)}…" aria-label="${esc(label)}" autocomplete="off">${status}${evidence}<button type="submit" class="tb-btn tb-primary"${f.busy ? " disabled" : ""}>${edit ? "Save" : f.mode === "feature" ? "Add feature" : "Add sub-task"}</button><button type="button" class="tb-btn" data-tb="form-cancel">Cancel</button>${f.error ? `<div class="tb-form-err" role="alert">${esc(f.error)}</div>` : ""}</form>`;
}

function taskBoardRowHtml(t, resume) {
  if (taskBoardForm?.mode === "edit" && taskBoardForm.id === t.id) return `<div class="tb-row-edit">${taskBoardFormHtml(taskBoardForm)}</div>`;
  const row = taskRowHtml(t, resume);
  const edit = `<button type="button" class="tb-icon-btn" data-tb="edit" data-id="${esc(t.id)}" title="Edit task" aria-label="Edit task"${String(t.id).startsWith("stream:") ? " disabled" : ""}>✎</button>`;
  return row.replace('<button type="button" class="tl-task-cancel"', edit + '<button type="button" class="tl-task-cancel"');
}

function taskBoardFeatureHtml(f, children, resume, map) {
  const open = taskBoardIsOpen(f, map);
  const { done, total, pct } = taskBoardCounts(children);
  const terminal = taskBoardTerminal(f);
  const real = !String(f.id).startsWith("stream:");
  const head = taskBoardForm?.mode === "edit" && taskBoardForm.id === f.id
    ? `<div class="tb-fhead tb-fhead-edit">${taskBoardFormHtml(taskBoardForm)}</div>`
    : `<div class="tb-fhead"><button type="button" class="tb-chev" data-tb="toggle" data-id="${esc(f.id)}" aria-expanded="${open}" aria-label="${open ? "Collapse" : "Expand"} feature" title="${open ? "Collapse" : "Expand"}">${open ? "▾" : "▸"}</button><span class="tb-ico" data-status="${esc(f.status)}" title="${esc(TASK_BOARD_LABEL[f.status] ?? f.status)}" aria-label="${esc(TASK_BOARD_LABEL[f.status] ?? f.status)}">${TASK_BOARD_ICON[f.status] ?? "○"}</span><span class="tb-ftitle" title="${esc(f.title)}">${esc(f.title)}</span>${total ? `<span class="tb-fcount" title="${done} of ${total} sub-tasks done">${done}/${total}</span><span class="tb-fbar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="Feature progress"><span style="width:${pct}%"></span></span>` : ""}${f.assignee ? `<span class="tb-fowner">@${esc(f.assignee)}</span>` : ""}<button type="button" class="tb-icon-btn" data-tb="edit" data-id="${esc(f.id)}" title="Edit feature" aria-label="Edit feature"${real ? "" : " disabled"}>✎</button><button type="button" class="tb-icon-btn" data-tb="addsub" data-id="${esc(f.id)}" title="Add a sub-task" aria-label="Add a sub-task"${real && !terminal ? "" : " disabled"}>+</button><button type="button" class="tl-task-cancel" data-task-cancel="${esc(f.id)}" data-task-cancel-status="${esc(f.status)}"${terminal ? " disabled" : ""} title="${terminal ? "Feature already " + esc(f.status) : "Cancel feature and its open sub-tasks"}" aria-label="Cancel feature">✕</button></div>`;
  const addForm = taskBoardForm?.mode === "subtask" && taskBoardForm.parent === f.id ? taskBoardFormHtml(taskBoardForm) : "";
  const body = children.map((c) => taskBoardRowHtml(c, resume)).join("");
  return `<section class="tb-feature" data-task-id="${esc(f.id)}" data-feature-id="${esc(f.id)}" data-task-status="${esc(f.status)}" data-open="${open}">${head}<div class="tb-fbody"${open || addForm ? "" : " hidden"}>${body}${addForm}</div></section>`;
}

/** Whole pinned bar. `view` = {open, incomplete} from taskPinState(). */
function taskBoardPinHtml(tasks, view) {
  const { open, incomplete } = view;
  const resume = null;
  const map = taskBoardOpenMap();
  const { features, loose, kids } = taskBoardGroups(tasks);
  const done = tasks.filter((x) => x.status === "done").length;
  const counts = taskCountsText(tasks);
  const keep = (t) => !incomplete || !taskBoardTerminal(t);
  const groupHtml = [];
  for (const f of features) {
    const children = (kids.get(f.id) ?? []).filter(keep);
    if (incomplete && taskBoardTerminal(f)) continue;
    groupHtml.push(taskBoardFeatureHtml(f, children, resume, map));
  }
  for (const t of loose.filter(keep)) groupHtml.push(taskBoardRowHtml(t, resume));
  const feature = taskBoardForm?.mode === "feature" ? taskBoardFormHtml(taskBoardForm) : "";
  const list = groupHtml.length ? groupHtml.join("") : `<div class="task-pin-empty">${tasks.length ? "No incomplete tasks" : "No tasks yet — add a feature to start."}</div>`;
  const hasFeatures = features.length > 0;
  return `<div class="task-pin-head"><button type="button" class="task-pin-toggle" data-task-pin="toggle" aria-expanded="${open}" title="${open ? "Contract" : "Expand"} task list">${open ? "▾" : "▸"} Tasks ${done}/${tasks.length}</button>${counts ? `<span class="task-pin-counts">${esc(counts)}</span>` : ""}<span class="task-pin-summary">${esc(taskHeaderSummary(tasks))}</span>${taskProgressHtml(tasks)}${taskCancelRunningHtml(tasks)}${open && hasFeatures ? `<button type="button" class="tb-btn" data-tb="expand-all" title="Expand every feature">expand all</button><button type="button" class="tb-btn" data-tb="collapse-all" title="Collapse every feature">collapse all</button>` : ""}<button type="button" class="tb-btn tb-primary" data-tb="new-feature" title="Add a feature (with scope, design, implement, test and complete sub-tasks)">+ feature</button><button type="button" class="task-pin-filter${incomplete ? " on" : ""}" data-task-pin="filter" aria-pressed="${incomplete}" title="Show incomplete tasks only">incomplete</button></div>${open ? `<div class="tl-task-list task-pin-list tb-scroll" data-view-state-key="task-pin-list" tabindex="0" aria-label="Task list">${feature}${list}</div>` : ""}`;
}

/** After innerHTML: focus the form input once, keep the form value live. */
function taskBoardAfterPaint(bar) {
  if (!taskBoardForm || !taskBoardForm.focus) return;
  taskBoardForm.focus = false;
  const input = bar?.querySelector?.(`.tb-form input[name="title"]`);
  if (input) { input.focus(); try { input.setSelectionRange(input.value.length, input.value.length); } catch {} }
}
function taskBoardRepaint() {
  if (typeof taskPinSig !== "undefined") taskPinSig = "";
  if (typeof syncTaskPin === "function") syncTaskPin();
}

// ---- applying a board result to this conversation's snapshot ----
function taskBoardUnmarkCancelled(id) {
  try {
    const set = taskUserCancelled(); if (!set.delete(id)) return;
    localStorage.setItem("kono_cancelled_tasks", JSON.stringify([...set]));
  } catch {}
}
/** Fold a successful manual task call into the latest message that carries
 *  the board, flagged manualAt so older tool rows replaying on the next
 *  derive cannot overwrite the user's edit. */
function taskBoardApply(result, args) {
  if (typeof conv === "undefined" || !Array.isArray(conv.messages) || !conv.messages.length) return false;
  let i = -1;
  for (let k = conv.messages.length - 1; k >= 0; k--) if (deriveTaskSnapshot(conv.messages[k], k).length) { i = k; break; }
  if (i < 0) i = conv.messages.length - 1;
  const m = conv.messages[i];
  const snap = deriveTaskSnapshot(m, i);
  const map = new Map(snap.map((t) => [t.id, { ...t }]));
  const seq = snap.reduce((n, t) => Math.max(n, Number.isFinite(t.seq) ? t.seq : 0), 0) + 1;
  // Drop the entries this result re-states so the monotonic guards (done never
  // reopens, cancelled is terminal) do not block a deliberate manual change.
  // updated[] is an array on batch (ids) updates; parents[] lists re-rolled features.
  const named = [
    result?.added,
    ...(Array.isArray(result?.updated) ? result.updated : [result?.updated]),
    result?.parent,
    ...(Array.isArray(result?.parents) ? result.parents : []),
    ...(Array.isArray(result?.children) ? result.children : []),
  ];
  for (const t of named) if (t && typeof t.id === "string") { map.delete(t.id); if (t.status !== "cancelled") taskBoardUnmarkCancelled(t.id); }
  taskFoldRow = Infinity;
  taskFoldBoard(map, result, args, seq);
  const rowCount = typeof toolRowsFor === "function" ? (toolRowsFor(m, i) ?? []).length : 0;
  for (const t of map.values()) if (t.seq === seq) t.manualAt = rowCount;
  m._m = m._m ?? {};
  m._m.tasks = [...map.values()];
  if (typeof saveConv === "function") saveConv();
  if (typeof renderThread === "function") renderThread();
  return true;
}
async function taskBoardCall(args) {
  const cs = typeof activeConvState === "function" ? activeConvState() : null;
  const d = await req("/v1/tools/execute", { method: "POST", admin: true, session: cs?.session ?? "", purpose: "task board edit", body: { name: "task", arguments: args } });
  const r = d?.results?.[0];
  if (!r || r.ok === false) throw new Error((r && (r.error || r.message)) || "the task board refused the change");
  return r.result;
}

async function taskBoardSubmit(form) {
  const f = taskBoardForm;
  if (!f || f.busy) return;
  const title = String(f.title ?? "").replace(/\s+/g, " ").trim();
  if (!title) { f.error = "Enter a name."; taskBoardRepaint(); return; }
  let args;
  if (f.mode === "feature") args = { op: "add", kind: "feature", title, assignee: "lead" };
  else if (f.mode === "subtask") args = { op: "add", parent: f.parent, title };
  else {
    const prev = f.snapshot ?? {};
    if (f.status === "cancelled" && prev.status !== "cancelled") args = { op: "cancel", id: f.id, ...(title !== prev.title ? { title } : {}) };
    else {
      args = { op: "update", id: f.id };
      if (title !== prev.title) args.title = title;
      if (f.status && f.status !== prev.status) args.status = f.status;
      if (args.status === "done" && String(f.evidence ?? "").trim()) args.evidence = String(f.evidence).trim();
      if (Object.keys(args).length === 2) { taskBoardForm = null; taskBoardRepaint(); return; } // nothing changed
    }
  }
  f.busy = true; f.error = "";
  taskBoardRepaint();
  try {
    const result = await taskBoardCall(args);
    if (!taskBoardApply(result, args)) throw new Error("Open a conversation first — tasks belong to a chat.");
    taskBoardForm = null;
  } catch (err) {
    f.busy = false;
    f.error = String(err?.message ?? err).replace(/^cannot mark task done:\s*/i, "Cannot complete yet: ").slice(0, 400);
    f.focus = true;
  }
  taskBoardRepaint();
}

function taskBoardFindTask(id) {
  if (typeof conv === "undefined" || !Array.isArray(conv.messages)) return null;
  for (let k = conv.messages.length - 1; k >= 0; k--) {
    const snap = deriveTaskSnapshot(conv.messages[k], k);
    if (snap.length) return snap.find((t) => t.id === id) ?? null;
  }
  return null;
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function" && !document.__konoTaskBoard) {
  document.__konoTaskBoard = true;
  document.addEventListener("click", (e) => {
    const btn = e.target?.closest?.("[data-tb]");
    if (!btn || btn.disabled) return;
    const act = btn.getAttribute("data-tb");
    const id = btn.getAttribute("data-id") ?? "";
    e.preventDefault(); e.stopPropagation();
    if (act === "toggle") {
      const sec = btn.closest(".tb-feature");
      taskBoardSetOpen(id, sec?.getAttribute("data-open") !== "true");
    } else if (act === "expand-all" || act === "collapse-all") {
      for (const sec of document.querySelectorAll("#task-pin .tb-feature")) taskBoardSetOpen(sec.getAttribute("data-feature-id"), act === "expand-all");
    } else if (act === "new-feature") {
      taskBoardForm = { mode: "feature", title: "", error: "", focus: true };
    } else if (act === "addsub") {
      taskBoardSetOpen(id, true);
      taskBoardForm = { mode: "subtask", parent: id, title: "", error: "", focus: true };
    } else if (act === "edit") {
      const t = taskBoardFindTask(id);
      if (!t) return;
      taskBoardForm = { mode: "edit", id, title: t.title, status: t.status, evidence: "", snapshot: { title: t.title, status: t.status }, error: "", focus: true };
    } else if (act === "form-cancel") {
      taskBoardForm = null;
    } else return;
    taskBoardRepaint();
  }, true);
  document.addEventListener("input", (e) => {
    const form = e.target?.closest?.("[data-tb-form]");
    if (!form || !taskBoardForm) return;
    const el = e.target;
    if (el.name === "title") taskBoardForm.title = el.value;
    else if (el.name === "evidence") taskBoardForm.evidence = el.value;
  });
  document.addEventListener("change", (e) => {
    const el = e.target;
    if (!el?.closest?.("[data-tb-form]") || !taskBoardForm || el.name !== "status") return;
    taskBoardForm.status = el.value;
    const ev = el.closest("form")?.querySelector?.(".tb-evidence");
    if (ev) ev.hidden = el.value !== "done";
  });
  document.addEventListener("submit", (e) => {
    const form = e.target?.closest?.("[data-tb-form]");
    if (!form) return;
    e.preventDefault();
    taskBoardSubmit(form);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && taskBoardForm && e.target?.closest?.("[data-tb-form]")) { taskBoardForm = null; taskBoardRepaint(); }
  });
}
// ---- end task board ui ----
