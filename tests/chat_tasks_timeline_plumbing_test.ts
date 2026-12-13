// Acceptance tests for chat tasks/questions timeline plumbing (Packet B).
// Grouping, keying, routing to the feature renderers/updaters, the
// tasks-only render gate, live in-place updates, and index.html load order.
//
// List derivation belongs to the feature slices (deriveTaskSnapshot /
// deriveQuestions); this packet only groups, keys, places, and routes.
// Placement follows the work-block model: one work block per turn, no
// round numbers — tasks/questions sit immediately after that block. No list
// is ever derived here from raw tool arguments: the ask_user result is a
// record-only acknowledgement (answer: null), so treating any non-null
// response as an answer would be wrong, and task state is evidence-gated
// on the board.
//
// The two timeline slices are loaded directly by file path (not
// readUiBundle): the four feature slices registered in index.html did not
// exist when this file was written, and readUiBundle would fail reading
// them. The live tests run on a real jsdom document ([ui] tests, ignored
// when jsdom is absent, like the other [ui] workspace tests).
import { createRequire } from "node:module";
import { readUiBundle } from "./ui_src.ts";

let jsdom: any = null;
try {
  jsdom = createRequire("/tmp/tools/package.json")("jsdom");
} catch {
  /* jsdom optional: live tests are ignored without it */
}

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const stripTags = (html: string) =>
  html.replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

const STATIC_START = "// ---- transcript timeline ----";
const STATIC_END = "// ---- end transcript timeline ----";
const ENTRIES_START = "// ---- transcript timeline entries ----";
const ENTRIES_END = "// ---- end transcript timeline entries ----";
const LIVE_START = "// ---- incremental timeline rendering (keyed nodes, in-place updates) ----";
const LIVE_END = "// ---- end transcript timeline ----";

async function readSlices(): Promise<{ staticSrc: string; liveSrc: string }> {
  const timeline = await Deno.readTextFile(new URL("../ui/chat-render-timeline.js", import.meta.url));
  const entries = await Deno.readTextFile(new URL("../ui/chat-render-timeline-entries.js", import.meta.url));
  const live = await Deno.readTextFile(new URL("../ui/chat-render-timeline-live.js", import.meta.url));
  const s0 = timeline.indexOf(STATIC_START);
  // The static split file has no end marker (the old monolithic bundle
  // did); the slice runs to end of file.
  let s1 = timeline.indexOf(STATIC_END, s0);
  if (s1 < 0) s1 = timeline.length;
  const e0 = entries.indexOf(ENTRIES_START);
  const e1 = entries.indexOf(ENTRIES_END, e0);
  const l0 = live.indexOf(LIVE_START);
  const l1 = live.indexOf(LIVE_END, l0);
  assert(s0 > 0 && s1 > s0 && e0 > 0 && e1 > e0 && l0 > 0 && l1 > l0, "timeline slice markers missing");
  // index.html order: the timeline slice loads first, entries right after.
  return { staticSrc: timeline.slice(s0, s1) + "\n" + entries.slice(e0, e1), liveSrc: live.slice(l0, l1) };
}

const esc = (value: unknown) =>
  String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const ms = (n: unknown) =>
  !Number.isFinite(n as number) ? "—" : (n as number) >= 1000 ? ((n as number) / 1000).toFixed(2) + "s" : (n as number).toFixed(0) + "ms";
const TOOL_ARG_CHARS = 4000;
const prettyToolText = (v: unknown) => typeof v === "string" ? v : JSON.stringify(v ?? "");
const clipToolText = (t: string, cap: number) => {
  const s = String(t ?? "");
  return { text: s.slice(0, cap), truncated: s.length > cap };
};

type StaticApi = {
  groupTimelineEntries: (events: Array<{ seconds: number; label: string }>, rows: Array<Record<string, any>>, live?: boolean, extra?: Record<string, any>) => Array<Record<string, any>>;
  tlEntryKey: (entry: Record<string, any>) => string;
  tlEntryHtml: (entry: Record<string, any>, m: Record<string, any>, ctx: Record<string, any>, isLast?: boolean) => string;
  timelineHtml: (m: Record<string, any>, i: number, prefs: Record<string, unknown>, registry?: Map<string, string>, nowSeconds?: number) => string;
  tlTasksExtra: (m: Record<string, any>, i: number) => Record<string, any>;
  tlTasksQuestions: (extra?: Record<string, any>) => Array<Record<string, any>>;
};

type StaticOpts = {
  toolRowsFor?: (m: unknown, i: number) => Array<Record<string, any>>;
  taskEntryHtml?: unknown;
  questionEntryHtml?: unknown;
  deriveTaskSnapshot?: unknown;
  deriveQuestions?: unknown;
};

function loadStatic(src: string, opts: StaticOpts = {}): StaticApi {
  const toolRowsFor = opts.toolRowsFor ?? (() => []);
  const preferences = { communicationLog: true, toolOutputChars: 4000 };
  const tlEditInfoForRow = () => null;
  const fn = new Function(
    "esc", "ms", "TOOL_ARG_CHARS", "prettyToolText", "clipToolText", "toolRowsFor", "preferences", "tlEditInfoForRow",
    "taskEntryHtml", "questionEntryHtml", "deriveTaskSnapshot", "deriveQuestions",
    `${src}; return { groupTimelineEntries, tlEntryKey, tlEntryHtml, timelineHtml, tlTasksExtra, tlTasksQuestions };`,
  );
  return fn(
    esc, ms, TOOL_ARG_CHARS, prettyToolText, clipToolText, toolRowsFor, preferences, tlEditInfoForRow,
    opts.taskEntryHtml, opts.questionEntryHtml, opts.deriveTaskSnapshot, opts.deriveQuestions,
  ) as StaticApi;
}

type LiveApi = StaticApi & {
  paintTimeline: (el: any, m: Record<string, any>, i: number) => void;
  tlHandleClick: (el: any, m: Record<string, any>, target: any) => Promise<void> | void;
};

type LiveOpts = {
  document: any;
  toolRowsFor: (m: unknown, i: number) => Array<Record<string, any>>;
  taskEntryHtml?: unknown;
  questionEntryHtml?: unknown;
  tlUpdateTasks?: unknown;
  tlUpdateQuestion?: unknown;
  tlIndexTasksNode?: unknown;
  deriveTaskSnapshot?: unknown;
  deriveQuestions?: unknown;
  performance?: { now: () => number };
};

function loadLive(staticSrc: string, liveSrc: string, opts: LiveOpts): LiveApi {
  const preferences = { communicationLog: true, toolOutputChars: 4000 };
  const copyText = async () => {};
  const tlEditInfoForRow = () => null;
  const performance = opts.performance ?? { now: () => 0 };
  const fn = new Function(
    "document", "esc", "ms", "TOOL_ARG_CHARS", "prettyToolText", "clipToolText", "toolRowsFor", "preferences", "performance", "copyText", "tlEditInfoForRow",
    "taskEntryHtml", "questionEntryHtml", "tlUpdateTasks", "tlUpdateQuestion", "tlIndexTasksNode", "deriveTaskSnapshot", "deriveQuestions",
    `${staticSrc}\n${liveSrc}; return { paintTimeline, tlHandleClick, groupTimelineEntries, tlEntryKey, tlEntryHtml, timelineHtml, tlTasksExtra, tlTasksQuestions };`,
  );
  return fn(
    opts.document, esc, ms, TOOL_ARG_CHARS, prettyToolText, clipToolText, opts.toolRowsFor, preferences, performance, copyText, tlEditInfoForRow,
    opts.taskEntryHtml, opts.questionEntryHtml, opts.tlUpdateTasks, opts.tlUpdateQuestion, opts.tlIndexTasksNode,
    opts.deriveTaskSnapshot, opts.deriveQuestions,
  ) as LiveApi;
}

const ev = (seconds: number, label: string) => ({ seconds, label });
const ctx = (live = false) => ({ cap: 4000, registry: new Map<string, string>(), nowSeconds: 0, live });

// Rows feed the work block the tasks/questions sit after. The task row is a real
// `task` tool call (response carries the board op); the ask_user row's
// response is the record-only acknowledgement (answer: null) — it must
// never be read as an answer.
const taskRow = (over: Record<string, any> = {}) => ({
  key: "call-t1", callId: "call-t1", name: "task",
  request: '{"op":"add","title":"Write the parser"}',
  response: '{"op":"add","added":{"id":"t1","title":"Write the parser","status":"pending"}}',
  status: "completed", ok: true, round: 1, ms: 10, ...over,
});
const askRow = (over: Record<string, any> = {}) => ({
  key: "call-q1", callId: "call-q1", name: "ask_user",
  request: JSON.stringify({ question: "Deploy now?", options: ["Yes", "No"] }),
  response: '{"recorded":true,"question":"Deploy now?","options":["Yes","No"],"kind":"choice","answer":null}',
  status: "completed", ok: true, round: 2, ms: null, ...over,
});
const fsRow = (over: Record<string, any> = {}) => ({
  key: "call-f1", callId: "call-f1", name: "fs_read",
  request: '{"path":"a.ts"}', response: "content", status: "completed", ok: true, round: 2, ms: 5, ...over,
});
const tasksList = [
  { id: "t1", title: "Write the parser", status: "pending", seq: 0 },
  { id: "t2", title: "Add tests", status: "pending", seq: 1 },
];
const questionsList = [{ id: "call-q1", text: "Deploy now?", options: ["Yes", "No"], status: "open", seq: 0 }];
const types = (entries: Array<Record<string, any>>) => entries.map((e) => e.type).join(",");

Deno.test("grouping: tasks entry sits after the turn's one work block", async () => {
  const { staticSrc } = await readSlices();
  const api = loadStatic(staticSrc);
  const events = [ev(0, "Routing to a model"), ev(2, "Running tool round 1: task"), ev(5, "Running tool round 2: fs_read")];
  const entries = api.groupTimelineEntries(events, [taskRow(), fsRow()], false, { messageIndex: 3, tasks: tasksList });
  eq(types(entries), "work,tasks", `entry order: ${JSON.stringify(entries.map((e) => e.type))}`);
  const tasks = entries[1];
  eq(api.tlEntryKey(tasks), "tasks:3", "tasks key carries the message index");
  eq(tasks.tasks.length, 2, "one tasks entry holds the whole turn list");
  eq(tasks.tasks[0].id, "t1");
  eq(tasks.tasks[0].seq, 0);
  eq(tasks.tasks[1].seq, 1);
  eq(tasks.tasks[1].status, "pending");
});

Deno.test("grouping: question entry sits after the work block; the ack is NOT an answer", async () => {
  const { staticSrc } = await readSlices();
  const api = loadStatic(staticSrc);
  const events = [ev(0, "Thinking"), ev(2, "Running tool round 1: fs_read"), ev(5, "Running tool round 2: ask_user")];
  const entries = api.groupTimelineEntries(events, [fsRow({ round: 1 }), askRow()], false, { messageIndex: 1, questions: questionsList });
  eq(types(entries), "prose,work,question");
  const q = entries[2].question;
  eq(api.tlEntryKey(entries[2]), "question:call-q1", "question key is the stable tool call id");
  eq(q.text, "Deploy now?");
  eq(q.options.join(","), "Yes,No");
  eq(q.status, "open", "record-only acknowledgement leaves the question open");
  assert(q.answer === undefined, "no answer is invented from the ack result");
  const answered = api.groupTimelineEntries(
    events, [fsRow({ round: 1 }), askRow()],
    false,
    { messageIndex: 1, questions: [{ ...questionsList[0], status: "answered", answer: "Yes", answerSeq: 4 }] },
  );
  eq(answered[2].question.status, "answered");
  eq(answered[2].question.answer, "Yes");
  eq(answered[2].question.answerSeq, 4);
  eq(api.tlEntryKey(answered[2]), "question:call-q1", "key is unchanged once answered");
});

Deno.test("grouping: no lists, no entries — nothing is invented from rows alone", async () => {
  const { staticSrc } = await readSlices();
  const api = loadStatic(staticSrc);
  const events = [ev(1, "Running tool round 1: task"), ev(3, "Running tool round 2: ask_user")];
  const entries = api.groupTimelineEntries(events, [taskRow(), askRow()], false, { messageIndex: 0 });
  assert(!entries.some((e) => e.type === "tasks" || e.type === "question"), "rows alone produce no tasks/question entries");
  eq(types(entries), "work", "both rounds fold into one work block");
});

Deno.test("grouping: keys are stable across regroups and collision-proof", async () => {
  const { staticSrc } = await readSlices();
  const api = loadStatic(staticSrc);
  const events = [ev(1, "Running tool round 1: ask_user"), ev(3, "Running tool round 2: ask_user")];
  const rows = [askRow({ round: 1 }), askRow({ key: "call-q2", callId: "call-q2", round: 2 })];
  const qs = [
    { id: "call-q1", text: "First?", status: "open", seq: 0 },
    { id: "call-q2", text: "Second?", status: "open", seq: 1 },
  ];
  const a = api.groupTimelineEntries(events, rows, false, { messageIndex: 4, questions: qs });
  const b = api.groupTimelineEntries(events, rows, false, { messageIndex: 4, questions: qs });
  const keysA = a.map((e) => api.tlEntryKey(e));
  const keysB = b.map((e) => api.tlEntryKey(e));
  eq(JSON.stringify(keysA), JSON.stringify(keysB), "regrouping yields identical keys");
  eq(new Set(keysA).size, keysA.length, "no key collides within a turn");
  assert(keysA.includes("question:call-q1") && keysA.includes("question:call-q2"), `both question keys present: ${keysA}`);
  const withTasks = api.groupTimelineEntries(events, [taskRow({ round: 1 }), ...rows], false, { messageIndex: 4, tasks: tasksList, questions: qs });
  assert(withTasks.some((e) => api.tlEntryKey(e) === "tasks:4"), "tasks key uses the message index");
});

Deno.test("grouping: a stale round on a list item is stripped; placement follows the work block", async () => {
  const { staticSrc } = await readSlices();
  const api = loadStatic(staticSrc);
  const events = [ev(1, "Running tool round 1: fs_read"), ev(3, "Running tool round 2: fs_read")];
  const extra = {
    messageIndex: 2,
    tasks: [{ id: "x1", title: "From state", status: "running", seq: 0, round: 2 }],
    questions: [{ id: "call-q9", text: "From state?", status: "open", seq: 0, round: 1 }],
  };
  const entries = api.groupTimelineEntries(events, [fsRow({ round: 1 }), fsRow({ round: 2 })], false, extra);
  eq(types(entries), "work,tasks,question", "tasks then questions after the work block, stale rounds ignored");
  eq(entries[2].question.text, "From state?");
  assert(!("round" in entries[2].question), "stale round never lands on the question shape");
  eq(entries[1].tasks[0].title, "From state");
  assert(!("round" in entries[1].tasks[0]), "stale round never lands on the task shape");
});

Deno.test("tlTasksExtra: derivation functions win; stored snapshots are the fallback; a throwing derivation never kills the card", async () => {
  const { staticSrc } = await readSlices();
  const derivedTasks = [{ id: "d1", title: "Derived", status: "active", seq: 0 }];
  const derivedQs = [{ id: "call-qd", text: "Derived?", status: "open", seq: 0 }];
  const api = loadStatic(staticSrc, {
    deriveTaskSnapshot: () => derivedTasks,
    deriveQuestions: () => derivedQs,
  });
  const m: Record<string, any> = { _m: { tasks: [{ id: "s1", title: "Stored", status: "pending", seq: 0 }], timeline: { questions: [{ id: "call-qs", text: "Stored?", status: "open", seq: 0 }] } } };
  const extra = api.tlTasksExtra(m, 2);
  eq(extra.tasks, derivedTasks, "derived tasks win over stored");
  eq(extra.questions, derivedQs, "derived questions win over stored");
  eq(extra.messageIndex, 2);
  eq(m._m.tasks, derivedTasks, "derived tasks are written back onto m._m for persistence");
  eq(m._m.questions, derivedQs, "derived questions are written back onto m._m for persistence");
  // Fallback reads run against a fresh message carrying only the stored
  // snapshot: the write-back above replaced m._m.tasks with the derived
  // list, which is the derived snapshot's job, not the fallback's.
  const stored: Record<string, any> = { _m: { tasks: [{ id: "s1", title: "Stored", status: "pending", seq: 0 }], timeline: { questions: [{ id: "call-qs", text: "Stored?", status: "open", seq: 0 }] } } };
  const api2 = loadStatic(staticSrc);
  const extra2 = api2.tlTasksExtra(stored, 5);
  eq(extra2.tasks[0].id, "s1", "m._m.tasks is the stored fallback");
  eq(extra2.questions[0].id, "call-qs", "m._m.timeline.questions is the stored fallback");
  const m2: Record<string, any> = { _m: { timeline: { tasks: [{ id: "t9", title: "Timeline", status: "done", seq: 0 }] } } };
  eq(api2.tlTasksExtra(m2, 0).tasks[0].id, "t9", "m._m.timeline.tasks is the second fallback");
  const api3 = loadStatic(staticSrc, {
    deriveTaskSnapshot: () => { throw new Error("boom"); },
    deriveQuestions: () => { throw new Error("boom"); },
  });
  const extra3 = api3.tlTasksExtra(stored, 1);
  eq(extra3.tasks[0].id, "s1", "throwing derivation falls back to stored tasks");
  eq(extra3.questions[0].id, "call-qs", "throwing derivation falls back to stored questions");
});

// ---- end-to-end: real slices + real persistence ----

type RealApi = StaticApi & {
  toolRowsFor: (m: unknown, i: number) => Array<Record<string, any>>;
  deriveTaskSnapshot: (m: unknown, i: number) => Array<Record<string, any>>;
  deriveQuestions: (m: unknown, i: number, messages?: unknown[]) => Array<Record<string, any>>;
};

/** The real feature slices in one scope, as the dashboard loads them:
 *  tool rows (ui/chat-render-tools.js) + task derivation
 *  (ui/chat-render-tasks.js) + question derivation
 *  (ui/chat-render-questions.js) + the timeline static slice, so
 *  tlTasksExtra calls the real deriveTaskSnapshot / deriveQuestions and
 *  timelineHtml paints through the real renderers. The tools slice
 *  declares TOOL_ARG_CHARS / prettyToolText / clipToolText, so they are
 *  not passed in as parameters. */
async function loadRealSlices(conv: { messages: unknown[] }): Promise<RealApi> {
  const { staticSrc } = await readSlices();
  const bundle = await readUiBundle("ui/chat-render.js");
  const toolsStart = bundle.indexOf("// ---- tool calls (nested under the response) ----");
  const toolsEnd = bundle.indexOf("// ---- end tool calls ----", toolsStart);
  assert(toolsStart > 0 && toolsEnd > toolsStart, "tool calls slice markers missing");
  const tasksSrc = await Deno.readTextFile(new URL("../ui/chat-render-tasks.js", import.meta.url));
  const tasksStart = tasksSrc.indexOf("// ---- chat tasks (per-turn task snapshot) ----");
  const tasksEnd = tasksSrc.indexOf("// ---- end chat tasks ----", tasksStart);
  assert(tasksStart > 0 && tasksEnd > tasksStart, "chat tasks slice markers missing");
  const questionsSrc = await Deno.readTextFile(new URL("../ui/chat-render-questions.js", import.meta.url));
  const questionsEnd = questionsSrc.indexOf("// ---- end question rendering ----");
  assert(questionsEnd > 0, "question rendering end marker missing");
  const textOf = (c: unknown) => typeof c === "string" ? c : "";
  const preferences = { communicationLog: true, toolOutputChars: 4000 };
  const tlEditInfoForRow = () => null;
  const combined = [
    bundle.slice(toolsStart, toolsEnd),
    tasksSrc.slice(tasksStart, tasksEnd),
    questionsSrc.slice(0, questionsEnd),
    staticSrc,
  ].join("\n");
  const fn = new Function(
    "conv", "esc", "ms", "preferences", "textOf", "tlEditInfoForRow",
    `${combined}; return { toolRowsFor, deriveTaskSnapshot, deriveQuestions, tlTasksExtra, timelineHtml, groupTimelineEntries, tlTasksQuestions };`,
  );
  return fn(conv, esc, ms, preferences, textOf, tlEditInfoForRow) as RealApi;
}

// Loads ui/chat-persistence.js as a classic script with stubbed browser
// globals, exposing the persistence API (same harness as
// tests/chat_tasks_questions_persistence_test.ts).
function loadPersistence(source: string, conv: { messages: unknown[] }) {
  const saved: unknown[] = [];
  const store = {
    get: (_k: string, dflt: unknown) => dflt,
    set: (_k: string, v: unknown) => { saved.push(v); return true; },
  };
  const api = new Function(
    "conv", "store", "addEventListener", "document", "setTimeout", "clearTimeout", "fetch",
    "toast", "apiBase", "headers", "req", "renderThread", "updateModelHint", "sessionId",
    "messageCreated", "netNote",
    `${source}\n; return { persistedConv, restoreTimeline, restoreTimelines, saveConv };`,
  )(
    conv, store, () => {}, { addEventListener: () => {} }, () => 0, () => {},
    async () => { throw new Error("no fetch in tests"); },
    () => {}, () => "", () => ({}), async () => { throw new Error("no req in tests"); },
    () => {}, () => {}, () => "test-session",
    (m: { _m?: { created?: number } }) => (typeof m?._m?.created === "number" ? m._m.created : null),
    (e: unknown) => String(e),
  ) as {
    persistedConv: (lean?: boolean) => { savedAt: number; messages: Array<Record<string, unknown>> };
    restoreTimeline: (m: unknown) => unknown;
    restoreTimelines: (messages: unknown) => unknown;
    saveConv: () => void;
  };
  return { api, saved, store };
}

Deno.test("plumbing: painting a live turn writes the derived lists onto m._m so persistedConv saves them", async () => {
  // A live turn: one `task` list call whose board response is over the
  // 4000-char tool-message cap, plus one ask_user call answered only by
  // the record-only acknowledgement. NO hand-populated _m.tasks /
  // _m.questions on the input message — the whole point is that painting
  // produces them. Without the tlTasksExtra write-back, persistedConv
  // would save no tasks/questions at all, and a reload re-derivation
  // would fail on the capped (truncated) board list.
  const boardTasks = Array.from({ length: 8 }, (_, n) => ({
    id: `board-t${n}`,
    title: `Board task ${n} — ${"x".repeat(500)}`,
    status: n === 0 ? "active" : "pending",
    priority: 0,
    updated: "2026-12-12T00:00:00.000Z",
  }));
  const listJson = JSON.stringify({ op: "list", total: boardTasks.length, counts: {}, next: null, ready_count: 0, tasks: boardTasks });
  assert(listJson.length > 4000, `fixture board list must exceed the 4000-char cap, got ${listJson.length}`);
  const m: Record<string, any> = {
    role: "assistant",
    content: "Working through the list.",
    tool_calls: [
      { id: "call-t1", type: "function", function: { name: "task", arguments: JSON.stringify({ op: "list" }) } },
      { id: "call-q1", type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "Deploy now?", options: ["Yes", "No"] }) } },
    ],
    _m: { live: true, communications: [] },
  };
  const conv = {
    messages: [
      { role: "user", content: "run the board and ask me" },
      m,
      { role: "tool", tool_call_id: "call-t1", content: listJson },
      { role: "tool", tool_call_id: "call-q1", content: '{"recorded":true,"question":"Deploy now?","options":["Yes","No"],"kind":"choice","answer":null}' },
    ],
    savedAt: 0,
  };
  assert(m._m.tasks === undefined && m._m.questions === undefined, "input must not hand-populate _m.tasks/_m.questions");
  const api = await loadRealSlices(conv);
  // Paint path: timelineHtml runs tlTasksExtra internally.
  const html = api.timelineHtml(m, 1, { communicationLog: true, toolOutputChars: 4000 });
  assert(html.includes("Board task 0"), `painted card shows the derived tasks: ${html.slice(0, 300)}`);
  assert(html.includes("Deploy now?"), "painted card shows the derived question");
  // The write-back: the derived snapshot now lives on the message.
  assert(Array.isArray(m._m.tasks), "tlTasksExtra wrote the derived tasks onto m._m");
  eq(m._m.tasks.length, 8, "all eight board tasks written back");
  eq(m._m.tasks.map((t: any) => t.id).join(","), boardTasks.map((t) => t.id).join(","), "written-back task ids match the board");
  assert(Array.isArray(m._m.questions), "tlTasksExtra wrote the derived questions onto m._m");
  eq(m._m.questions.length, 1, "one question written back");
  eq(m._m.questions[0].id, "call-q1");
  eq(m._m.questions[0].status, "open", "record-only acknowledgement leaves the question open");
  // Persistence: the saved timeline carries both lists even though the
  // saved tool message itself is capped at 4000 chars.
  const persistSource = await readUiBundle("ui/chat-persistence");
  const { api: persist } = loadPersistence(persistSource, conv);
  const saved = persist.persistedConv();
  const savedTool = saved.messages[2] as Record<string, any>;
  assert(typeof savedTool.content === "string" && savedTool.content.length < listJson.length, "saved tool content lost the tail of the board list");
  const tl = (saved.messages[1] as Record<string, any>)._m.timeline as Record<string, any>;
  assert(tl, "assistant message persists _m.timeline");
  assert(Array.isArray(tl.tasks) && tl.tasks.length === 8, `saved timeline keeps all 8 tasks, got ${JSON.stringify(tl.tasks)?.slice(0, 120)}`);
  eq(tl.tasks.map((t: any) => t.id).join(","), boardTasks.map((t) => t.id).join(","), "saved task ids match the board");
  assert(Array.isArray(tl.questions) && tl.questions.length === 1, "saved timeline keeps the question");
  eq(tl.questions[0].id, "call-q1");
  eq(tl.questions[0].text, "Deploy now?");
  eq(tl.questions[0].status, "open");
});

Deno.test("gate: a tasks-only turn with no communications still renders; no tasks, no card", async () => {
  const { staticSrc } = await readSlices();
  let rows: Array<Record<string, any>> = [taskRow({ round: null })];
  const api = loadStatic(staticSrc, { toolRowsFor: () => rows });
  const m = { role: "assistant", content: "", _m: { communications: [], live: false, tasks: tasksList } };
  const html = api.timelineHtml(m, 1, { communicationLog: true, toolOutputChars: 4000 });
  assert(html.includes("Write the parser"), `tasks-only card renders the task list: ${html.slice(0, 200)}`);
  rows = [fsRow({ round: null })];
  const mNoTasks = { role: "assistant", content: "", _m: { communications: [], live: false } };
  eq(api.timelineHtml(mNoTasks, 1, { communicationLog: true, toolOutputChars: 4000 }), "", "no communications and no tasks/questions renders nothing");
  eq(api.timelineHtml(m, 1, { communicationLog: false, toolOutputChars: 4000 }), "", "communicationLog off renders nothing even with tasks");
  // Derivation wins over rows: an empty derived list means no card even
  // though a task tool call ran this turn.
  const apiDerived = loadStatic(staticSrc, { toolRowsFor: () => rows, deriveTaskSnapshot: () => [], deriveQuestions: () => [] });
  eq(apiDerived.timelineHtml(m, 1, { communicationLog: true, toolOutputChars: 4000 }), "", "empty derived lists render nothing");
});

Deno.test("grouping: existing behavior unchanged (status drop, seam suppression, prose keys)", async () => {
  const { staticSrc } = await readSlices();
  const api = loadStatic(staticSrc);
  // Machine status and the seam are never rendered; surviving lines are
  // plain prose around the one work block. No thought rows, no rounds.
  const seam = api.groupTimelineEntries(
    [ev(0, "Routing to a model"), ev(1, "Running tool round 1: fs_read"), ev(2, "Tool round 1 finished; waiting for model"), ev(3, "Thinking more")],
    [fsRow({ round: 1 })],
  );
  assert(!seam.some((e) => JSON.stringify(e).includes("finished; waiting")), "seam label is never an entry");
  assert(!seam.some((e) => JSON.stringify(e).includes("Routing")), "machine-status label is dropped at grouping");
  eq(types(seam), "work,prose", "status dropped, seam suppressed, prose after the work block");
  // A surviving line becomes top-level prose, keyed prose:<index>.
  const prose = api.groupTimelineEntries([ev(0, "Quick note"), ev(0, "Running tool round 1: fs_read")], [fsRow({ round: 1 })]);
  eq(types(prose), "prose,work");
  eq(api.tlEntryKey(prose[0]), "prose:0");
  eq(prose[0].text, "Quick note");
});

Deno.test("routing: tlEntryHtml calls the feature renderers when present, with (tasks|question, m, ctx)", async () => {
  const { staticSrc } = await readSlices();
  const seen: Array<unknown> = [];
  const taskEntryHtml = (tasks: unknown, m: unknown, c: unknown) => {
    seen.push(["tasks", tasks, m === "M", c === "C"]);
    return "<div class=\"tl-entry\" data-stub-tasks>STUB-TASKS</div>";
  };
  const questionEntryHtml = (question: unknown, m: unknown, c: unknown) => {
    seen.push(["question", question, m === "M", c === "C"]);
    return "<div class=\"tl-entry\" data-stub-question>STUB-Q</div>";
  };
  const api = loadStatic(staticSrc, { taskEntryHtml, questionEntryHtml });
  const tasksEntry = { type: "tasks", messageIndex: 1, tasks: [{ id: "t1", title: "T", status: "pending", seq: 0 }], index: 0 };
  const qEntry = { type: "question", question: { id: "call-q1", text: "Q?", status: "open", seq: 0 }, index: 1 };
  eq(api.tlEntryHtml(tasksEntry, "M" as any, "C" as any), "<div class=\"tl-entry\" data-stub-tasks>STUB-TASKS</div>");
  eq(api.tlEntryHtml(qEntry, "M" as any, "C" as any), "<div class=\"tl-entry\" data-stub-question>STUB-Q</div>");
  eq(JSON.stringify(seen), JSON.stringify([["tasks", tasksEntry.tasks, true, true], ["question", qEntry.question, true, true]]));
});

Deno.test("routing: tlEntryHtml falls back to a minimal row when the feature slices are absent", async () => {
  const { staticSrc } = await readSlices();
  const api = loadStatic(staticSrc);
  const m = { _m: {} };
  const tasksHtml = api.tlEntryHtml({ type: "tasks", messageIndex: 1, tasks: [{ id: "t1", title: "Write the parser", status: "pending", seq: 0 }] }, m, ctx());
  assert(tasksHtml.includes('data-tl-key="tasks:1"'), "fallback tasks row carries its key");
  assert(tasksHtml.includes("Write the parser"), "fallback tasks row lists the task");
  assert(tasksHtml.includes("0/1 done"), "fallback tasks row summarises progress");
  const qHtml = api.tlEntryHtml({ type: "question", question: { id: "call-q1", text: "Deploy now?", options: ["Yes", "No"], status: "open", seq: 0 } }, m, ctx());
  assert(qHtml.includes('data-tl-key="question:call-q1"'), "fallback question row carries its key");
  assert(stripTags(qHtml).includes("Deploy now?"), "fallback question row shows the question");
});

Deno.test("index.html registers the four task/question slices after timeline-live, before tools", async () => {
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  const order = [
    "ui/chat-render-timeline-live.js",
    "ui/chat-render-tasks.js",
    "ui/chat-render-tasks-live.js",
    "ui/chat-render-questions.js",
    "ui/chat-render-questions-live.js",
    "ui/chat-render-tools.js",
  ];
  const idx = order.map((f) => {
    const i = html.indexOf(`<script src="/${f}"></script>`);
    assert(i >= 0, `${f} is not registered in index.html`);
    return i;
  });
  for (let k = 1; k < idx.length; k++) assert(idx[k] > idx[k - 1], `${order[k]} must load after ${order[k - 1]}`);
});

// ---- live paintTimeline tests (real jsdom document) ----

function makeArticle(document: any) {
  const article = document.createElement("article");
  const md = document.createElement("div");
  md.className = "md";
  article.appendChild(md);
  article.scrollTop = 50;
  return article;
}

Deno.test({
  name: "[ui] live: tasks-only turn paints the card; a status change updates textContent in place",
  ignore: !jsdom,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { staticSrc, liveSrc } = await readSlices();
    const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
    const api = loadLive(staticSrc, liveSrc, { document, toolRowsFor: () => [] });
    const article = makeArticle(document);
    const m: Record<string, any> = { role: "assistant", content: "", _m: { communications: [], live: true, tasks: tasksList } };
    api.paintTimeline(article, m, 1);
    const card = article.querySelector(".tl-card");
    assert(card, "tasks-only turn renders the card with no communications");
    const btn = article.querySelector('[data-tl-key="tasks:1"]') as any;
    assert(btn, "tasks row keyed tasks:1 exists");
    const entryEl = btn.closest(".tl-entry");
    const labelEl = btn.querySelector(".tl-lbl");
    assert(labelEl.textContent.includes("0/2 done"), `initial label counts done tasks: ${labelEl.textContent}`);
    const labelSpan = labelEl;
    // Status change: both tasks done. Same nodes, textContent only.
    m._m.tasks = [
      { id: "t1", title: "Write the parser", status: "done", seq: 0 },
      { id: "t2", title: "Add tests", status: "done", seq: 1 },
    ];
    api.paintTimeline(article, m, 1);
    const btn2 = article.querySelector('[data-tl-key="tasks:1"]') as any;
    eq(btn2, btn, "tasks button node identity preserved across repaint");
    eq(btn2.closest(".tl-entry"), entryEl, "tasks entry node identity preserved");
    eq(btn2.querySelector(".tl-lbl"), labelSpan, "label span is the same node, not rebuilt");
    assert(labelSpan.textContent.includes("2/2 done"), `label updated in place: ${labelSpan.textContent}`);
    const lines = [...article.querySelectorAll("[data-tl-task]")].map((el: any) => el.textContent);
    assert(lines.every((t: string) => t.includes("done")), `per-task lines updated in place: ${lines}`);
    eq(article.scrollTop, 50, "scroll position untouched by repaint");
  },
});

Deno.test({
  name: "[ui] live: shipped tasks renderer (bare tasks key) still keeps node identity; tlUpdateTasks gets the indexed node",
  ignore: !jsdom,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { staticSrc, liveSrc } = await readSlices();
    const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
    const calls: Array<Record<string, any>> = [];
    // Mimics the shipped ui/chat-render-tasks.js + ui/chat-render-tasks-live.js:
    // bare "tasks" key on root and button, .tl-task-list rows, indexer that
    // builds listEl/rows, updater that touches textContent only.
    const taskEntryHtml = (tasks: any) => {
      const rows = tasks.map((t: any) =>
        `<div class="tl-task" data-task-id="${t.id}" data-task-seq="${t.seq}" data-task-status="${t.status}"><span class="tl-task-status">${t.status}</span><span class="tl-lbl">${t.title}</span></div>`).join("");
      return `<div class="tl-entry" data-tl-key="tasks"><button type="button" class="tl-row-btn" data-tl-key="tasks" data-state="closed" aria-expanded="false"><span class="tl-chev">▸</span><span class="tl-lbl">Tasks</span><span class="tl-tools">${tasks.length} pending</span></button><div class="tl-body" hidden><div class="tl-task-list">${rows}</div></div></div>`;
    };
    const tlIndexTasksNode = (root: any) => {
      const node: any = { key: "tasks", kind: "tasks", root, rows: new Map() };
      node.btn = root.querySelector(".tl-row-btn");
      node.body = root.querySelector(".tl-body");
      node.countsEl = node.btn ? node.btn.querySelector(".tl-tools") : null;
      node.listEl = root.querySelector(".tl-task-list");
      if (node.listEl) {
        for (const r of [...node.listEl.querySelectorAll(".tl-task")]) {
          const id = r.getAttribute("data-task-id");
          if (id) node.rows.set(id, { root: r, statusEl: r.querySelector(".tl-task-status"), status: r.getAttribute("data-task-status") });
        }
      }
      return node;
    };
    const tlUpdateTasks = (node: any, entry: any, m: any) => {
      calls.push({ node, entry, m });
      if (node.countsEl) node.countsEl.textContent = `${entry.tasks.length} tasks`;
      for (const t of entry.tasks) {
        const row = node.rows.get(t.id);
        if (row?.statusEl && row.statusEl.textContent !== t.status) row.statusEl.textContent = t.status;
      }
    };
    const api = loadLive(staticSrc, liveSrc, { document, toolRowsFor: () => [], taskEntryHtml, tlIndexTasksNode, tlUpdateTasks });
    const article = makeArticle(document);
    const m: Record<string, any> = { role: "assistant", content: "", _m: { communications: [], live: true, tasks: tasksList } };
    api.paintTimeline(article, m, 1);
    const btn = article.querySelector('[data-tl-key="tasks:1"]') as any;
    assert(btn, "DOM key is normalised to tasks:1 even though the renderer emitted bare tasks");
    eq(article.querySelector(".tl-entry")?.getAttribute("data-tl-key"), "tasks:1", "root key normalised too");
    // First paint creates the node; the updater runs on later paints.
    eq(calls.length, 0, "first paint creates the node, it does not update it");
    const firstNode = (article as any)._tl.nodes.get("tasks:1");
    assert(firstNode, "created node is indexed by key");
    assert(firstNode.listEl, "delegated indexer supplied listEl");
    eq(firstNode.rows.size, 2, "delegated indexer supplied the per-row index");
    eq(firstNode.root, btn.closest(".tl-entry"), "indexed node wraps the created entry");
    m._m.tasks = [
      { id: "t1", title: "Write the parser", status: "done", seq: 0 },
      { id: "t2", title: "Add tests", status: "pending", seq: 1 },
    ];
    api.paintTimeline(article, m, 1);
    assert(calls.length >= 1, "tlUpdateTasks is called on status change");
    eq(calls[0].node, firstNode, "same indexed node object is passed on update");
    eq(calls[0].entry.type, "tasks", "updater receives the timeline entry");
    eq(calls[0].m, m);
    const btn2 = article.querySelector('[data-tl-key="tasks:1"]') as any;
    eq(btn2, btn, "button node identity preserved across repaint with the shipped renderer");
    const row1 = article.querySelector('[data-task-id="t1"] .tl-task-status') as any;
    eq(row1.textContent, "done", "row status updated in place");
  },
});

Deno.test({
  name: "[ui] live: a manual toggle survives repaints (btn._tlUser is respected)",
  ignore: !jsdom,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { staticSrc, liveSrc } = await readSlices();
    const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
    const api = loadLive(staticSrc, liveSrc, { document, toolRowsFor: () => [] });
    const article = makeArticle(document);
    const m: Record<string, any> = { role: "assistant", content: "", _m: { communications: [], live: true, tasks: tasksList } };
    api.paintTimeline(article, m, 1);
    const btn = article.querySelector('[data-tl-key="tasks:1"]') as any;
    assert(btn, "tasks row exists");
    // Real click path: the reader folds the row; paint must not re-fold it.
    await api.tlHandleClick(article, m, btn);
    eq(btn.getAttribute("aria-expanded"), "false", "click folds the row");
    assert(btn._tlUser === true, "click marks the button as reader-owned");
    m._m.tasks = [
      { id: "t1", title: "Write the parser", status: "done", seq: 0 },
      { id: "t2", title: "Add tests", status: "pending", seq: 1 },
    ];
    api.paintTimeline(article, m, 1);
    const btn2 = article.querySelector('[data-tl-key="tasks:1"]') as any;
    eq(btn2, btn, "same node after repaint");
    eq(btn2.getAttribute("aria-expanded"), "false", "manual fold survives the repaint");
    assert(btn2._tlUser === true, "manual-toggle mark survives the repaint");
  },
});

Deno.test({
  name: "[ui] live: question answer flows through tlUpdateQuestion as the question object; fallback shows the answer line",
  ignore: !jsdom,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { staticSrc, liveSrc } = await readSlices();
    const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
    const calls: Array<Record<string, any>> = [];
    const tlUpdateQuestion = (node: any, entry: any, m: any) => {
      // Mirrors the shipped updater's node handling: it takes the CARD
      // element (its own tests call tlUpdateQuestion(card, question, m)).
      calls.push({ node, entry, m });
      const card = node?.classList?.contains?.("tl-q-card") ? node : (node?.querySelector?.(".tl-q-card") ?? node?.root);
      const statusEl = card?.querySelector?.(".tl-q-status");
      if (statusEl) statusEl.textContent = entry.status;
    };
    const questionEntryHtml = (question: any) =>
      `<div class="tl-q-card" data-tl-key="question:${question.id}" data-qid="${question.id}" data-q-status="${question.status}"><p class="tl-q-text">${question.text}</p><div class="tl-q-status dim">Awaiting reply</div></div>`;
    const api = loadLive(staticSrc, liveSrc, {
      document,
      toolRowsFor: () => [],
      questionEntryHtml,
      tlUpdateQuestion,
    });
    const article = makeArticle(document);
    const m: Record<string, any> = {
      role: "assistant", content: "", _m: { communications: [], live: true, timeline: { questions: questionsList } },
    };
    api.paintTimeline(article, m, 1);
    const card = article.querySelector('[data-tl-key="question:call-q1"]') as any;
    assert(card, "question row keyed by tool call id exists");
    // First paint creates the node; the updater runs on later paints.
    eq(calls.length, 0, "first paint creates the node, it does not update it");
    const firstNode = (article as any)._tl.nodes.get("question:call-q1");
    assert(firstNode, "created question node is indexed by key");
    m._m.timeline.questions = [{ ...questionsList[0], status: "answered", answer: "Yes", answerSeq: 4 }];
    api.paintTimeline(article, m, 1);
    const card2 = article.querySelector('[data-tl-key="question:call-q1"]') as any;
    eq(card2, card, "question node identity preserved once answered");
    assert(calls.length >= 1, "tlUpdateQuestion is called on answer");
    eq(calls[0].node, firstNode.root, "updater receives the card element, as the shipped updater expects");
    eq(calls[0].entry.id, "call-q1", "updater receives the question object, not the timeline wrapper");
    assert(calls[0].entry.type === undefined, "no timeline-entry wrapper fields on the updater argument");
    eq(calls[0].entry.status, "answered");
    eq(calls[0].entry.answer, "Yes");

    // Fallback path (no feature updater): the answer line appears in place.
    const document2 = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
    const api2 = loadLive(staticSrc, liveSrc, { document: document2, toolRowsFor: () => [] });
    const article2 = makeArticle(document2);
    const m2: Record<string, any> = {
      role: "assistant", content: "", _m: { communications: [], live: true, timeline: { questions: questionsList } },
    };
    api2.paintTimeline(article2, m2, 1);
    m2._m.timeline.questions = [{ ...questionsList[0], status: "answered", answer: "Yes", answerSeq: 4 }];
    api2.paintTimeline(article2, m2, 1);
    const text = article2.querySelector(".tl-card").textContent;
    assert(text.includes("Answer: Yes"), `fallback shows the linked answer: ${text}`);
  },
});
