// Chat tasks: incremental live rendering — keyed task rows updated in
// place per paint (tlUpdateTasks and the tlIndexTasksNode /
// tlCreateTasksNode helpers), so streamed status changes appear as they
// arrive without a full re-render, without losing expanded state, focus,
// or scroll position. Split out of ui/chat-render-tasks.js to stay under
// the 24 KB cohesive ceiling; loaded right after it. Classic script:
// called at paint/stream time by the plumbing packet.
// ---- incremental tasks rendering (keyed rows, in-place updates) ----
// Frames carry seq; convergence is monotonic: a frame with a lower seq
// than the row already shows is stale and ignored, and a task that
// reached done never regresses to active/pending — a later done→active
// frame is stale, not a reopen. A task still non-terminal when the turn
// ends (stream aborts, user stops, deadline) renders as interrupted —
// never done, never still-running forever. Status text/classes only;
// node identity is preserved and innerHTML is never rebuilt.
function tlTasksNodeFromHtml(html) {
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  return tmp.firstElementChild;
}
function tlIndexTaskRow(root) {
  const node = {
    root,
    statusEl: root.querySelector(".tl-task-status"),
    titleEl: root.querySelector(".tl-lbl"),
    descEl: root.querySelector(".tl-task-desc"),
    evidenceEl: root.querySelector(".tl-task-evidence"),
    assigneeEl: root.querySelector(".tl-task-assignee"),
    callsEl: root.querySelector(".tl-task-calls"),
    msgsEl: root.querySelector(".tl-task-msgs"),
    seq: Number(root.getAttribute("data-task-seq")) || 0,
    status: root.getAttribute("data-task-status") || "pending",
  };
  return node;
}
/** The container a nested block (evidence/calls/msgs) lives in: the row's
 *  click-open detail rectangle. Legacy rows built before the fold may
 *  lack it — fall back to the row root so nothing is ever lost. */
function tlTaskNestRoot(rowNode) {
  return rowNode.descEl || rowNode.root;
}
/** Nested call/message blocks under a task row, kept in sync in place as
 *  the derive adds lines (calls land per round; messages stream in). */
function tlSyncTaskNests(rowNode, task) {
  const sync = (kind, html) => {
    const el = rowNode[kind];
    if (html) {
      if (!el) {
        const div = document.createElement("div");
        div.className = kind === "callsEl" ? "tl-task-calls" : "tl-task-msgs";
        tlTaskNestRoot(rowNode).appendChild(div);
        rowNode[kind] = div;
      }
      if (rowNode[kind].innerHTML !== html) rowNode[kind].innerHTML = html;
    } else if (el) {
      el.remove();
      rowNode[kind] = null;
    }
  };
  sync("callsEl", typeof taskCallsHtml === "function" ? taskCallsHtml(task) : "");
  sync("msgsEl", typeof taskMsgsHtml === "function" ? taskMsgsHtml(task) : "");
}
function tlIndexTasksNode(root) {
  const node = { key: "tasks", kind: "tasks", root, rows: new Map() };
  node.btn = root.querySelector(".tl-row-btn");
  node.body = root.querySelector(".tl-body");
  node.countsEl = node.btn ? node.btn.querySelector(".tl-tools") : null;
  node.summaryEl = node.btn ? node.btn.querySelector(".tl-task-live-summary") : null;
  node.progressEl = node.btn ? node.btn.querySelector(".tl-task-progress > span") : null;
  node.labelEl = node.btn ? node.btn.querySelector(".tl-lbl") : null;
  node.listEl = root.querySelector(".tl-task-list");
  if (node.listEl) {
    for (const rowRoot of [...node.listEl.querySelectorAll(".tl-task")]) {
      const id = rowRoot.getAttribute("data-task-id");
      if (id) node.rows.set(id, tlIndexTaskRow(rowRoot));
    }
  }
  return node;
}
function tlCreateTasksNode(tasks, m, ctx) {
  const root = tlTasksNodeFromHtml(taskEntryHtml(tasks, m, ctx));
  return root ? tlIndexTasksNode(root) : null;
}
/** Apply one task's state to its row, in place. Returns false when the
 *  frame is stale (lower seq) or would regress done→active/pending. */
function tlUpdateTaskRow(rowNode, task, interrupted, resumeState) {
  const incomingSeq = Number.isFinite(task.seq) ? task.seq : 0;
  if (incomingSeq < rowNode.seq) return false;
  if (rowNode.status === "done" && task.status !== "done" && task.status !== "blocked") return false;
  rowNode.seq = incomingSeq;
  const isInterrupted = interrupted && (task.status === "active" || task.status === "pending");
  const status = isInterrupted ? "interrupted" : task.status;
  const resumeMark = typeof taskResumeMark === "function" ? taskResumeMark(resumeState) : null;
  const mark = status === "interrupted" ? "○ interrupted" : taskStatusMark(task.status, resumeState);
  if (rowNode.statusEl && rowNode.statusEl.textContent !== mark) rowNode.statusEl.textContent = mark;
  if (rowNode.titleEl && rowNode.titleEl.textContent !== task.title) rowNode.titleEl.textContent = task.title;
  const owner = typeof task.assignee === "string" && task.assignee ? `@${task.assignee}` : "";
  if (owner && !rowNode.assigneeEl) {
    const span = document.createElement("span"); span.className = "tl-task-assignee"; span.textContent = owner;
    // After the name — the row order is status, name, assignee, cancel;
    // nested blocks live inside the detail now, so anchoring to them
    // (as this once did) would throw once a row carries one.
    if (rowNode.titleEl?.after) rowNode.titleEl.after(span);
    else rowNode.root.insertBefore(span, rowNode.root.firstChild);
    rowNode.assigneeEl = span;
  } else if (rowNode.assigneeEl && rowNode.assigneeEl.textContent !== owner) {
    if (owner) rowNode.assigneeEl.textContent = owner; else { rowNode.assigneeEl.remove(); rowNode.assigneeEl = null; }
  }
  const rowCls = ["tl-task", task.status === "done" ? "tl-task-done" : "", task.status === "blocked" ? "tl-task-blocked" : "", task.status === "active" && !isInterrupted && !resumeMark ? "tl-running" : "", isInterrupted ? "tl-task-interrupted" : ""].filter(Boolean).join(" ");
  if (rowNode.root.className !== rowCls) rowNode.root.className = rowCls;
  rowNode.root.setAttribute("data-task-seq", String(incomingSeq));
  rowNode.root.setAttribute("data-task-status", task.status);
  rowNode.status = task.status;
  const evidence = typeof task.evidence === "string" && task.evidence ? task.evidence : null;
  if (evidence) {
    if (!rowNode.evidenceEl) {
      const span = document.createElement("div");
      span.className = "tl-task-evidence";
      span.textContent = evidence;
      tlTaskNestRoot(rowNode).appendChild(span);
      rowNode.evidenceEl = span;
    } else if (rowNode.evidenceEl.textContent !== evidence) {
      rowNode.evidenceEl.textContent = evidence;
    }
  } else if (rowNode.evidenceEl) {
    rowNode.evidenceEl.remove();
    rowNode.evidenceEl = null;
  }
  tlSyncTaskNests(rowNode, task);
  return true;
}
/** In-place update of a tasks node from a fresh snapshot entry
 *  {type:"tasks", tasks:[{id,title,status,seq,evidence?}], interrupted?}.
 *  Header counts, row statuses, titles, and evidence update as text;
 *  rows are appended/removed/reordered without rebuilding the node, and
 *  open/closed state and scroll position are never touched here. */
function tlUpdateTasks(node, entry, m) {
  if (!node || !node.root || !node.listEl) return;
  const tasks = Array.isArray(entry?.tasks) ? entry.tasks : [];
  const interrupted = entry?.interrupted === true;
  const resumeState = entry?.resumeState ?? m?._m?.resumeState ?? null;
  const counts = taskCountsText(tasks) + (typeof taskResumeCountsSuffix === "function" ? taskResumeCountsSuffix(resumeState) : "");
  if (node.countsEl && node.countsEl.textContent !== counts) node.countsEl.textContent = counts;
  const done = tasks.filter((t) => t.status === "done").length;
  const label = `Tasks ${done}/${tasks.length}`;
  if (node.labelEl && node.labelEl.textContent !== label) node.labelEl.textContent = label;
  const summary = typeof taskHeaderSummary === "function" ? taskHeaderSummary(tasks) : "";
  if (node.summaryEl && node.summaryEl.textContent !== summary) node.summaryEl.textContent = summary;
  if (node.progressEl?.style) node.progressEl.style.width = `${tasks.length ? Math.round((done / tasks.length) * 100) : 0}%`;
  if (node.root) node.root.classList.toggle("tl-tasks-live", tasks.some((t) => t.status === "active" && !interrupted));
  const running = !(typeof taskResumeMark === "function" && taskResumeMark(resumeState)) &&
    tasks.some((t) => t.status === "active" && !interrupted);
  if (node.btn) node.btn.classList.toggle("tl-running", running);
  const seen = new Set();
  tasks.forEach((task, idx) => {
    if (!task || typeof task.id !== "string" || !taskIsStatus(task.status)) return;
    seen.add(task.id);
    let rowNode = node.rows.get(task.id);
    if (!rowNode) {
      const root = tlTasksNodeFromHtml(taskRowHtml(task, resumeState));
      if (!root) return;
      rowNode = tlIndexTaskRow(root);
      node.rows.set(task.id, rowNode);
    }
    tlUpdateTaskRow(rowNode, task, interrupted, resumeState);
    const at = node.listEl.children[idx];
    if (at !== rowNode.root) node.listEl.insertBefore(rowNode.root, at ?? null);
  });
  for (const [id, rowNode] of [...node.rows]) {
    if (!seen.has(id)) {
      rowNode.root.remove();
      node.rows.delete(id);
    }
  }
}
// ---- end incremental tasks rendering ----
