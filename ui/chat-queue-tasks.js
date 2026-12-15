// Queued requests become tasks while the current reply is still running.
//
// A follow-up sent during a live reply used to sit as an inert chip until
// the turn settled. Now it is processed immediately: each queued request
// is written to the durable task board (pending, assigned to lead, full
// request text in notes) in one coalesced /v1/tools/execute batch, so the
// work is tracked, visible, and assigned before it ever dispatches. On
// dispatch the task is activated and its id rides the completion request
// (kono_queued_task_id) so the agent advances that task instead of
// creating a duplicate. Removing a queued request cancels its task;
// a task-creation failure never loses the queued request itself.
const QUEUE_TASK_BATCH_MS = 2000; // matches execute pacing: bursts batch
const QUEUE_TASK_BATCH_MAX = 16; // server execute cap

function queuedTaskTitle(text) {
  const line = String(text ?? "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? "";
  const title = line.replace(/\s+/g, " ").slice(0, 120);
  return title || "Queued request";
}

function queuedTaskLabel(item) {
  if (item?.taskId) return `task ${item.taskId}`;
  if (item?.taskState === "failed") return "task failed";
  return "making task…";
}

function queuedTaskCall(item) {
  return {
    name: "task",
    arguments: {
      op: "add",
      title: queuedTaskTitle(item.text),
      status: "pending",
      assignee: "lead",
      notes: `Queued while the previous reply was still running; dispatch in queue order.\n\n${String(item.text ?? "").slice(0, 3500)}`,
    },
  };
}

async function queuedTaskExecute(cs, calls) {
  if (typeof req !== "function" || !calls.length) return null;
  const d = await req("/v1/tools/execute", {
    method: "POST", admin: true, session: cs.session,
    purpose: "make tasks from queued requests",
    body: calls.length === 1
      ? { name: calls[0].name, arguments: calls[0].arguments }
      : { calls },
  });
  return d?.results ?? [];
}

// Create board tasks for every queued item that does not have one yet.
// Coalesced by scheduleQueuedTaskSync; dispatchQueued also awaits this so
// a fast-settling turn never dispatches ahead of its task.
async function flushQueuedTasks(cs) {
  if (!cs || cs._queueTaskFlushing) return cs?._queueTaskFlushing;
  const run = (async () => {
    for (;;) {
      const pending = (cs.queue ?? []).filter((item) =>
        !item.taskId && !item.taskCancelled && item.taskState !== "creating"
      ).slice(0, QUEUE_TASK_BATCH_MAX);
      if (!pending.length) return;
      for (const item of pending) item.taskState = "creating";
      let results = null;
      try {
        results = await queuedTaskExecute(cs, pending.map(queuedTaskCall));
      } catch { results = null; }
      pending.forEach((item, j) => {
        const r = results?.[j];
        const id = r?.ok ? r.result?.added?.id : null;
        if (id && !item.taskCancelled) {
          item.taskId = id;
          item.taskState = "created";
        } else {
          item.taskState = "failed";
          // Cancelled while the batch was in flight: settle the task we
          // just made instead of leaving orphaned pending work.
          if (id) cancelQueuedTask(cs, { ...item, taskId: id });
        }
      });
      if (typeof paintQueueBar === "function") paintQueueBar();
      if (typeof paintChatRail === "function") paintChatRail();
      // Items queued during the batch (or past the cap) go in the next
      // batch; failed items wait for dispatch-time retry, not a hot loop.
      if (!(cs.queue ?? []).some((item) =>
        !item.taskId && !item.taskCancelled && item.taskState === "pending"
      )) return;
    }
  })();
  cs._queueTaskFlushing = run;
  try { await run; } finally {
    if (cs._queueTaskFlushing === run) cs._queueTaskFlushing = null;
  }
}

function scheduleQueuedTaskSync(cs) {
  if (!cs || cs._queueTaskTimer) return;
  cs._queueTaskTimer = setTimeout(() => {
    cs._queueTaskTimer = null;
    flushQueuedTasks(cs).catch(() => {});
  }, QUEUE_TASK_BATCH_MS);
}

// A queued request removed before dispatch cancels its task: pending
// creation is dropped, a created task is marked blocked with the reason.
function cancelQueuedTask(cs, item) {
  if (!item) return;
  item.taskCancelled = true;
  if (!item.taskId) return;
  const id = item.taskId;
  item.taskId = null;
  queuedTaskExecute(cs, [{
    name: "task",
    arguments: {
      op: "update", id, status: "blocked",
      notes: "Removed from the follow-up queue before dispatch; cancelled.",
    },
  }]).catch(() => {});
}

// Dispatch-time: make sure the task exists (retry a failed creation once),
// then mark it active so the board shows the work running.
async function activateQueuedTask(cs, item) {
  if (!item) return null;
  if (!item.taskId && !item.taskCancelled) {
    if (item.taskState === "failed") item.taskState = "pending";
    if (!cs.queue.includes(item)) cs.queue.unshift(item);
    try { await flushQueuedTasks(cs); } finally {
      const at = cs.queue.indexOf(item);
      if (at >= 0) cs.queue.splice(at, 1);
    }
  }
  if (!item.taskId) return null;
  try {
    await queuedTaskExecute(cs, [{
      name: "task",
      arguments: { op: "assign", id: item.taskId, assignee: "lead" },
    }]);
  } catch { /* board activation is best-effort; the request still runs */ }
  return item.taskId;
}
