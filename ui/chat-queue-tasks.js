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


// ---- proper tasks per request ----
// Deterministic decomposition: a compound request becomes ordered,
// appropriately assigned tasks; a pure question/greeting becomes none
// (answering it is not board work). Used for queued requests (board
// tasks created while waiting) and immediate requests (provisional
// rows shown at once; the agent creates exactly these on the board).
const REQUEST_ACTION_VERBS = "fix|add|update|create|build|implement|remove|delete|change|make|ensure|allow|prevent|research|search|test|verify|check|audit|review|write|edit|move|rename|refactor|improve|optimi[sz]e|deploy|run|show|list|install|configure|set|enable|disable|support|handle|wire|integrate|replace|convert|generate|design|investigate|diagnose|repair|restore|migrate|document|explain|summari[sz]e|compare|analy[sz]e|find|look|go|open|close|start|stop|cancel|send|save|load|export|import|publish|release|merge|split|combine|separate|lock|pin|filter|sort|group|dedupe|validate|enforce|prefer|use|keep|stop";
function requestTaskAssignee(title) {
  const s = title.toLowerCase();
  if (/\b(test|verify|validate|check that|smoke|reproduce)\b/.test(s)) return "tester";
  if (/\b(review|audit|inspect|assess|evaluate)\b/.test(s)) return "reviewer";
  if (/\b(research|search|investigate|find out|look up|compare)\b/.test(s)) return "researcher";
  if (/\b(explain|summari[sz]e|document|write|draft)\b/.test(s)) return "lead";
  return "builder";
}
function requestTaskTitle(fragment) {
  let s = String(fragment ?? "").replace(/\s+/g, " ").trim()
    .replace(/^(?:please|kindly)\s+/i, "")
    .replace(/^(?:can|could|would) you\s+/i, "")
    .replace(/^i (?:want|need) you to\s+/i, "")
    .replace(/^(?:then|also|next|finally)\s+/i, "")
    .replace(/[.。]+$/, "").trim();
  if (s.length > 100) s = s.slice(0, 99).replace(/\s+\S*$/, "") + "…";
  return s ? s[0].toUpperCase() + s.slice(1) : "";
}
// Each planned task is a FEATURE: the board turns it into one feature task
// plus scope / design / implement / test / complete sub-tasks (the same five
// phases as toolbox/task-features.ts PHASE_KINDS — keep them aligned).
const FEATURE_PHASES = [
  { kind: "scope", label: "Scope" },
  { kind: "design", label: "Design" },
  { kind: "implement", label: "Implement" },
  { kind: "test", label: "Test" },
  { kind: "complete", label: "Complete" },
];
const GENERIC_TASK_ACCEPTANCE = /^(?:completed and verified|checked and reported)\b/i;
/** "Build a starfield with zoom controls, a settings panel and a legend" →
 *  ["Build a starfield", "Zoom controls", "Settings panel", "Legend"]: a
 *  request that enumerates features gets one feature task per feature.
 *  null when the fragment is not an enumeration. */
function requestFeatureItems(fragment) {
  const m = /^(.{8,}?)\s+(?:with|including|featuring|plus|that (?:has|have|supports?|includes?)|which (?:has|have|supports?|includes?))\s+(.{6,})$/i.exec(String(fragment ?? "").trim());
  if (!m) return null;
  const tail = m[2].replace(/[.。]+$/, "");
  let items = tail.split(/\s*,\s*(?:(?:and|or)\s+)?|\s*;\s*|\s+&\s+/i).map((x) => x.trim()).filter(Boolean);
  if (items.length >= 2) {
    // "X, Y and Z": the serial "and" joins the last two items.
    const last = items[items.length - 1].split(/\s+and\s+/i).map((x) => x.trim()).filter(Boolean);
    if (last.length === 2) items.splice(items.length - 1, 1, ...last);
  }
  if (items.length === 1) {
    const two = tail.split(/\s+and\s+/i).map((x) => x.trim()).filter(Boolean);
    if (two.length === 2 && two.every((x) => x.split(/\s+/).length >= 2)) items = two;
  }
  items = items.map((x) => x.replace(/^(?:and|or)\s+/i, "").replace(/^(?:an?|the|some)\s+/i, ""));
  const words = (x) => x.split(/\s+/).length;
  if (items.length < 2 || items.length > 6 || items.some((x) => x.length < 3 || words(x) > 8)) return null;
  return { head: m[1].trim(), items };
}
function requestTaskPlan(text) {
  const raw = String(text ?? "").replace(/```[\s\S]*?```/g, " ").trim();
  if (!raw || raw.length < 3) return [];
  if (/^(?:hi|hello|hey|thanks|thank you|ok|okay|yes|no|cool|great|nice)[!.\s]*$/i.test(raw)) return [];
  const verbRe = new RegExp(`^(?:${REQUEST_ACTION_VERBS})\\b`, "i");
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // Explicit multi-part request: enumerated "Part title.: evidence"
  // lines and/or "acceptance: criterion" lines become one task per
  // part, each carrying its own acceptance criterion (paired by
  // order), instead of one mega-task. The remaining lines are the
  // parent goal, kept in every part's notes by the queue caller.
  {
    const partLines = [], acceptanceLines = [], contextLines = [];
    for (const line of lines) {
      const acc = /^acceptance\s*:\s*(.+)$/i.exec(line);
      if (acc) { acceptanceLines.push(acc[1].replace(/[.。]+$/, "").trim()); continue; }
      const bullet = /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(line);
      const body = bullet ? bullet[1] : line;
      const pair = /^(.{3,120}?)[.。]?\s*:\s+(.+)$/.exec(body);
      if (bullet || (pair && /[.。]\s*:/.test(body) && !/https?:/i.test(body))) {
        partLines.push(pair && !/^(?:https?|file)$/i.test(pair[1].trim())
          ? { title: pair[1].replace(/[.。]+$/, "").trim(), detail: pair[2].trim() }
          : { title: body.replace(/[.。]+$/, "").trim(), detail: "" });
      } else contextLines.push(line);
    }
    const explicit = partLines.length >= 2 ? partLines
      : acceptanceLines.length >= 2 ? acceptanceLines.map((title) => ({ title, detail: "" }))
      : null;
    if (explicit && (acceptanceLines.length >= 2 || partLines.some((part) => part.detail))) {
      const priority = /\b(urgent|asap|immediately|critical|broken|crash(?:ing|es)?|failing)\b/i.test(raw) ? 2 : 0;
      const seenParts = new Set();
      const plan = [];
      for (const [i, part] of explicit.entries()) {
        const title = requestTaskTitle(part.title);
        if (!title || seenParts.has(title.toLowerCase())) continue;
        seenParts.add(title.toLowerCase());
        const criterion = acceptanceLines.length === explicit.length ? acceptanceLines[i]
          : acceptanceLines[i] ?? null;
        plan.push({
          title,
          assignee: requestTaskAssignee(title),
          priority,
          acceptance: [criterion ?? (part.detail || "Completed and verified (tests/checks pass or evidence noted)")],
        });
        if (plan.length >= 12) break;
      }
      if (plan.length >= 2) return plan;
    }
  }
  // Bullet / numbered lines are explicit sub-requests.
    const bullets = lines.filter((l) => /^(?:[-*•]|\d+[.)])\s+/.test(l))
    .map((l) => l.replace(/^(?:[-*•]|\d+[.)])\s+/, ""));
  let fragments;
  const lineActionable = (l) => verbRe.test(l.replace(/^(?:please|can you|could you|would you)\s+/i, ""));
  if (bullets.length >= 2) fragments = bullets;
  else if (lines.length >= 2 && lines.every(lineActionable)) fragments = lines;
  else if (lines.length >= 2 && lineActionable(lines[0])) fragments = [lines[0]]; // rest is detail, kept in notes
  else {
    fragments = raw.replace(/\r?\n/g, " ")
      .split(new RegExp(`;\\s+|\\.\\s+(?=[A-Z0-9])|\\?\\s+(?=[A-Z0-9])|\\s+then\\s+|\\s+and also\\s+|,\\s+and\\s+(?=(?:${REQUEST_ACTION_VERBS})\\b)|\\s+and\\s+(?=(?:${REQUEST_ACTION_VERBS})\\b)`, "i"))
      .map((s) => s.trim()).filter(Boolean);
  }
  // Merge tiny fragments into the previous task; cap at 6 tasks.
  const merged = [];
  for (const f of fragments) {
    if (f.length < 12 && merged.length) merged[merged.length - 1] += " " + f;
    else merged.push(f);
  }
  while (merged.length > 6) merged[5] += "; " + merged.pop();
  const actionable = merged.filter((f) => {
    const s = f.replace(/^(?:please|can you|could you|would you)\s+/i, "");
    return verbRe.test(s) || /\b(?:fix|add|update|create|build|implement|remove|ensure|allow|prevent|research|test|verify|audit|review|refactor|deploy)\b/i.test(s);
  });
  // A pure question with no actionable clause gets no board tasks.
  if (!actionable.length) return [];
  const use = merged.length === 1 ? merged : actionable.length ? merged.filter((f) => actionable.includes(f) || f.length >= 24) : merged;
  const priority = /\b(urgent|asap|immediately|critical|broken|crash(?:ing|es)?|failing)\b/i.test(raw) ? 2 : 0;
  const seen = new Set();
  const plan = [];
  for (const f of use) {
    const split = requestFeatureItems(f);
    const titles = split ? [split.head, ...split.items] : [f];
    for (const t of titles) {
      const title = requestTaskTitle(t);
      if (!title || seen.has(title.toLowerCase())) continue;
      seen.add(title.toLowerCase());
      const assignee = requestTaskAssignee(title);
      plan.push({
        title, assignee, priority,
        acceptance: [assignee === "tester" || assignee === "reviewer"
          ? "Checked and reported with evidence"
          : "Completed and verified (tests/checks pass or evidence noted)"],
      });
    }
  }
  return plan.slice(0, 8);
}
function queuedTaskCalls(item) {
  const plan = item.taskPlan ??= requestTaskPlan(item.text);
  const done = item.taskDoneIdx ??= new Set();
  return plan.map((task, i) => ({ task, i })).filter(({ i }) => !done.has(i)).map(({ task, i }) => ({
    name: "task",
    arguments: {
      op: "add",
      title: task.title,
      status: "pending",
      assignee: task.assignee,
      ...(task.priority ? { priority: task.priority } : {}),
      // One FEATURE per planned task: the board adds the five phase
      // sub-tasks. Only real (non-boilerplate) criteria ride along; they
      // are verified at the feature's "complete" phase.
      kind: "feature",
      ...((task.acceptance ?? []).filter((c) => !GENERIC_TASK_ACCEPTANCE.test(c)).length
        ? { acceptance: task.acceptance.filter((c) => !GENERIC_TASK_ACCEPTANCE.test(c)) } : {}),
      notes: `Queued while the previous reply was still running; part ${i + 1} of ${plan.length} for this request — do in order.\n\n${String(item.text ?? "").slice(0, 3500)}`,
    },
    _item: item, _idx: i,
  }));
}

function queuedTaskLabel(item) {
  if (item?.taskIds?.length) return item.taskIds.length > 1 ? `${item.taskIds.length} tasks` : `task ${item.taskIds[0]}`;
  if (item?.taskId) return `task ${item.taskId}`;
  if (item?.taskState === "failed") return "task failed";
  if (item && !(item.taskPlan ??= requestTaskPlan(item.text)).length) return "queued";
  return "making task…";
}

async function queuedTaskExecute(cs, calls) {
  if (typeof req !== "function" || !calls.length) return null;
  const d = await req("/v1/tools/execute", {
    method: "POST", admin: true, session: cs.session,
    purpose: "make tasks from queued requests",
    body: calls.length === 1
      ? { name: calls[0].name, arguments: calls[0].arguments }
      : { calls: calls.map(({ name, arguments: args }) => ({ name, arguments: args })) },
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
        !item.taskCancelled && item.taskState !== "creating" &&
        (item.taskPlan?.length ?? requestTaskPlan(item.text).length) > (item.taskDoneIdx?.size ?? 0)
      );
      if (!pending.length) return;
      const calls = [];
      for (const item of pending) {
        for (const call of queuedTaskCalls(item)) {
          if (calls.length >= QUEUE_TASK_BATCH_MAX) break;
          calls.push(call);
        }
        if (calls.length >= QUEUE_TASK_BATCH_MAX) break;
      }
      if (!calls.length) return;
      const touched = [...new Set(calls.map((c) => c._item))];
      for (const item of touched) item.taskState = "creating";
      let results = null;
      try {
        results = await queuedTaskExecute(cs, calls);
      } catch { results = null; }
      calls.forEach((call, j) => {
        const item = call._item;
        const r = results?.[j];
        const id = r?.ok ? r.result?.added?.id : null;
        if (id && !item.taskCancelled) {
          item.taskDoneIdx.add(call._idx);
          item.taskIds ??= [];
          item.taskIds[call._idx] = id;
          item.taskId = item.taskIds.find(Boolean) ?? null;
        } else if (id) {
          cancelQueuedTask(cs, { ...item, taskId: id, taskIds: [id] });
        }
      });
      for (const item of touched) {
        item.taskState = (item.taskDoneIdx?.size ?? 0) >= (item.taskPlan?.length ?? 0) ? "created" : "failed";
      }
      if (typeof paintQueueBar === "function") paintQueueBar();
      if (typeof paintChatRail === "function") paintChatRail();
      if (!(cs.queue ?? []).some((item) =>
        !item.taskCancelled && item.taskState === "pending"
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
  const ids = [...new Set([...(item.taskIds ?? []), ...(item.taskId ? [item.taskId] : [])].filter(Boolean))];
  item.taskId = null;
  item.taskIds = [];
  if (!ids.length) return;
  queuedTaskExecute(cs, ids.map((id) => ({
    name: "task",
    arguments: {
      op: "cancel", id,
      notes: "Removed from the follow-up queue before dispatch; cancelled.",
    },
  }))).catch(() => {});
}

// Dispatch-time: make sure the task exists (retry a failed creation once),
// then mark it active so the board shows the work running.
async function activateQueuedTask(cs, item) {
  if (!item) return null;
  if (!item.taskCancelled && (item.taskDoneIdx?.size ?? 0) < (item.taskPlan?.length ?? requestTaskPlan(item.text).length)) {
    if (item.taskState === "failed") item.taskState = "pending";
    if (!cs.queue.includes(item)) cs.queue.unshift(item);
    try { await flushQueuedTasks(cs); } finally {
      const at = cs.queue.indexOf(item);
      if (at >= 0) cs.queue.splice(at, 1);
    }
  }
  item.taskIds = (item.taskIds ?? []).filter(Boolean);
  item.taskId = item.taskIds[0] ?? null;
  if (!item.taskId) return null;
  try {
    await queuedTaskExecute(cs, [{
      name: "task",
      arguments: { op: "assign", id: item.taskId, assignee: item.taskPlan?.[0]?.assignee ?? "lead" },
    }]);
  } catch { /* board activation is best-effort; the request still runs */ }
  return item.taskId;
}
