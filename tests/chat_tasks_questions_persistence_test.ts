// Chat tasks/questions persistence (Packet A).
// `_m.timeline.tasks` + `_m.timeline.questions` round-trip through
// persistedConv/restoreTimeline with the same discipline as the timing
// summary: compact summary only, live wins per field, stored carried
// forward when live is absent, restore-only-when-undefined, idempotent
// re-save, caps enforced, absence means "no section".
import { readUiBundle } from "./ui_src.ts";

function assert(ok: unknown, msg = "assertion failed"): asserts ok { if (!ok) throw new Error(msg); }
const eq = (a: unknown, b: unknown, msg = "not deep-equal") => assert(JSON.stringify(a) === JSON.stringify(b), `${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
const MARK = "…[trimmed for storage]";

// Loads ui/chat-persistence.js as a classic script with stubbed browser
// globals, exposing the persistence API (same harness as
// tests/chat_timeline_persistence_test.ts).
function loadPersistence(source: string, conv: { messages: unknown[]; savedAt?: number }) {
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

type Msg = Record<string, any>;

function liveTasks(): Msg[] {
  return [
    { id: "t1", title: "Draft the persistence schema", status: "done", seq: 0, evidence: "tests green" },
    { id: "t2", title: "Wire the task board", status: "active", seq: 1 },
    { id: "t3", title: "Review the render packet", status: "blocked", seq: 2, evidence: "waiting on Packet R" },
    { id: "t4", title: "Queue the next slice", status: "pending", seq: 3 },
  ];
}
function liveQuestions(): Msg[] {
  return [
    { id: "q1", text: "Which backend should the tasks read from?", options: ["task board", "durable workflow", "both"], status: "answered", answer: "task board", seq: 0, answerSeq: 4 },
    { id: "q2", text: "Should stale questions auto-hide?", status: "open", seq: 1 },
    { id: "q3", text: "Old question, superseded by the rework", status: "stale", seq: 2 },
    { id: "q4", text: "Skipped while streaming", status: "skipped", seq: 3 },
  ];
}

Deno.test("tasks + questions round-trip through save and load with status, id and answer intact", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const conv = {
    messages: [
      { role: "user", content: "build it" },
      {
        role: "assistant", content: "Working through the list.",
        _m: { created: 1796000000000, trace: "abc123", tasks: liveTasks(), questions: liveQuestions() },
      },
    ],
    savedAt: 0,
  };
  const { api } = loadPersistence(source, conv);
  const saved = api.persistedConv();
  const am = saved.messages[1] as Msg;
  const tl = am._m.timeline as Msg;
  assert(tl, "assistant message must persist _m.timeline");
  // The _m allow-list is NOT widened: only created/trace/feedback/timeline.
  eq(Object.keys(am._m).sort(), ["created", "timeline", "trace"], "_m allow-list unchanged");
  eq(tl.tasks, liveTasks(), "tasks persist exactly as recorded");
  eq(tl.questions, liveQuestions(), "questions persist exactly as recorded");
  // Summary-only: exactly the contracted keys — no raw tool results.
  const taskKeys = new Set(["id", "title", "status", "seq", "evidence"]);
  for (const t of tl.tasks) assert(Object.keys(t).every((k) => taskKeys.has(k)), `task carries extra keys: ${Object.keys(t).join(",")}`);
  const questionKeys = new Set(["id", "text", "options", "status", "answer", "seq", "answerSeq"]);
  for (const q of tl.questions) assert(Object.keys(q).every((k) => questionKeys.has(k)), `question carries extra keys: ${Object.keys(q).join(",")}`);
  assert(!("evidence" in tl.tasks[1]), "evidence omitted when the live task has none");
  assert(!("options" in tl.questions[1]), "options omitted when the live question has none");
  assert(!("answer" in tl.questions[1]) && !("answerSeq" in tl.questions[1]), "answer/answerSeq omitted while open");

  // Load: a fresh conversation built from the saved payload hydrates at boot.
  const conv2 = { messages: JSON.parse(JSON.stringify(saved.messages)), savedAt: 0 };
  const { api: api2 } = loadPersistence(source, conv2);
  const loaded = conv2.messages[1] as Msg;
  eq(loaded._m.tasks, liveTasks(), "load restores tasks onto _m");
  eq(loaded._m.questions, liveQuestions(), "load restores questions onto _m");
  eq(loaded._m.tasks[1].status, "active", "task status survives the load");
  eq(loaded._m.questions[0].id, "q1", "question id survives the load");
  eq(loaded._m.questions[0].answer, "task board", "question answer survives the load");
  // Second save: identical timeline, nothing duplicated, nothing replayed.
  const saved2 = api2.persistedConv();
  eq((saved2.messages[1] as Msg)._m.timeline, tl, "save→load→save is idempotent");
  eq((api.persistedConv().messages[1] as Msg)._m.timeline, tl, "saving the live turn twice is idempotent");
});

Deno.test("old payloads without tasks or questions load exactly as before, no field invented", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const old = {
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant", content: "hello",
        _m: {
          created: 1796000000000, trace: "t1",
          timeline: {
            communications: [{ label: "Connecting to router", seconds: 0 }],
            executed: [{ id: "c1", ms: 42, ok: true, status: "completed", round: 1 }],
          },
        },
      },
      { role: "assistant", content: "no meta at all" },
      { role: "assistant", content: "live fields only", _m: { communications: [{ label: "live", seconds: 0 }] } },
    ],
    savedAt: 0,
  };
  const { api } = loadPersistence(source, JSON.parse(JSON.stringify(old)));
  const saved = api.persistedConv();
  const withTl = (saved.messages[1] as Msg)._m.timeline as Msg;
  assert(!("tasks" in withTl), "no tasks invented for a stored timeline without them");
  assert(!("questions" in withTl), "no questions invented for a stored timeline without them");
  eq(withTl.communications, [{ label: "Connecting to router", seconds: 0 }], "stored communications untouched");
  assert(!("timeline" in ((saved.messages[2] as Msg)._m ?? {})), "message without _m stays without _m");
  assert(!("tasks" in ((saved.messages[3] as Msg)._m.timeline ?? {})) && !("questions" in ((saved.messages[3] as Msg)._m.timeline ?? {})), "live-only turn gains no task/question section");
  // Restore is a no-op on payloads without the new fields.
  const m = { role: "assistant", content: "x", _m: { timeline: { communications: [{ label: "c", seconds: 0 }] } } };
  eq(api.restoreTimeline(m), m, "restore leaves a tasks-less message untouched");
  assert(!("tasks" in ((m as Msg)._m)) && !("questions" in ((m as Msg)._m)), "restore invents no _m.tasks/_m.questions");
});

Deno.test("re-save of an already-summarised snapshot is byte-identical", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const storedTl = {
    tasks: [
      { id: "t1", title: "Done task", status: "done", seq: 0, evidence: "tests green" },
      { id: "t2", title: "Active task", status: "active", seq: 1 },
    ],
    questions: [
      { id: "q1", text: "Pick one?", options: ["a", "b"], status: "answered", answer: "a", seq: 0, answerSeq: 2 },
    ],
  };
  // Stored-only path (library open / file import): _m.timeline survives,
  // but _m.tasks/_m.questions are unset until hydration.
  const conv = { messages: [{ role: "assistant", content: "old turn", _m: { timeline: JSON.parse(JSON.stringify(storedTl)) } }], savedAt: 0 };
  const { api, saved } = loadPersistence(source, conv);
  api.saveConv();
  eq((conv.messages[0] as Msg)._m.tasks, storedTl.tasks, "save hydrates tasks for render");
  eq((conv.messages[0] as Msg)._m.questions, storedTl.questions, "save hydrates questions for render");
  eq((saved.at(-1) as { messages: Array<Msg> }).messages[0]._m.timeline, storedTl, "next save keeps the stored tasks/questions");
  const firstSave = JSON.stringify((saved.at(-1) as { messages: Array<Msg> }).messages[0]._m.timeline);
  api.saveConv();
  eq(JSON.stringify((saved.at(-1) as { messages: Array<Msg> }).messages[0]._m.timeline), firstSave, "hydrated re-save is byte-identical");
  // Live path: re-summarising the live arrays is byte-identical too, even
  // for entries whose seq was defaulted on the first summary.
  const conv2 = {
    messages: [{
      role: "assistant", content: "live turn",
      _m: {
        tasks: [{ id: "t9", title: "No seq yet", status: "pending" }],
        questions: [{ id: "q9", text: "No seq yet?", status: "open" }],
      },
    }],
    savedAt: 0,
  };
  const { api: api2 } = loadPersistence(source, conv2);
  const s1 = JSON.stringify((api2.persistedConv().messages[0] as Msg)._m.timeline);
  const s2 = JSON.stringify((api2.persistedConv().messages[0] as Msg)._m.timeline);
  eq(s1, s2, "live re-save is byte-identical");
  const parsed = JSON.parse(s1) as Msg;
  eq(parsed.tasks[0].seq, 0, "missing seq defaults to the source index");
  eq(parsed.questions[0].seq, 0, "missing question seq defaults to the source index");
});

Deno.test("live tasks/questions win over a stored timeline; restore never clobbers live fields", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const conv = {
    messages: [{
      role: "assistant", content: "c",
      _m: {
        tasks: [{ id: "live-t", title: "Live task", status: "active", seq: 0 }],
        questions: [{ id: "live-q", text: "Live question?", status: "open", seq: 0 }],
        timeline: {
          tasks: [{ id: "stale-t", title: "Stale task", status: "pending", seq: 0 }],
          questions: [{ id: "stale-q", text: "Stale question?", status: "open", seq: 0 }],
        },
      },
    }],
    savedAt: 0,
  };
  const { api } = loadPersistence(source, conv);
  const saved = api.persistedConv();
  const tl = (saved.messages[0] as Msg)._m.timeline as Msg;
  eq(tl.tasks[0].id, "live-t", "live tasks win");
  eq(tl.questions[0].id, "live-q", "live questions win");
  const m = JSON.parse(JSON.stringify(conv.messages[0])) as Msg;
  api.restoreTimeline(m);
  eq(m._m.tasks[0].id, "live-t", "restore keeps live tasks");
  eq(m._m.questions[0].id, "live-q", "restore keeps live questions");
});

Deno.test("caps enforced: 51st task and 11th question dropped, over-long text truncated with a marker", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const tasks = Array.from({ length: 51 }, (_, i) => ({ id: `t${i}`, title: `task ${i}`, status: "pending", seq: i }));
  const questions = Array.from({ length: 11 }, (_, i) => ({ id: `q${i}`, text: `question ${i}?`, status: "open", seq: i }));
  // Over-long fields on the kept entries: title 401+, evidence 4001+,
  // question text 2001+, one option 201+, 9 options, answer 4001+.
  tasks[0].title = "T".repeat(450);
  (tasks[0] as Msg).evidence = "E".repeat(4100);
  questions[0].text = "Q".repeat(2100);
  (questions[0] as Msg).options = [...Array.from({ length: 9 }, (_, i) => `opt ${i}`), "O".repeat(250)];
  (questions[0] as Msg).answer = "A".repeat(4100);
  (questions[0] as Msg).status = "answered";
  const conv = { messages: [{ role: "assistant", content: "c", _m: { tasks, questions } }], savedAt: 0 };
  const { api } = loadPersistence(source, conv);
  const saved = api.persistedConv();
  const tl = (saved.messages[0] as Msg)._m.timeline as Msg;
  assert(tl.tasks.length === 50, `expected 50 persisted tasks, got ${tl.tasks.length}`);
  assert(tl.tasks[49].id === "t49", "50th task kept, 51st dropped");
  assert(tl.questions.length === 10, `expected 10 persisted questions, got ${tl.questions.length}`);
  assert(tl.questions[9].id === "q9", "10th question kept, 11th dropped");
  // Truncation keeps a marker and the saved payload still parses as JSON.
  assert(tl.tasks[0].title === "T".repeat(400) + MARK, "over-long title truncated with a marker");
  assert(tl.tasks[0].evidence === "E".repeat(4000) + MARK, "over-long evidence truncated with a marker");
  assert(tl.questions[0].text === "Q".repeat(2000) + MARK, "over-long question text truncated with a marker");
  assert(tl.questions[0].options.length === 8, "options capped at 8");
  assert(tl.questions[0].options[7] === "opt 7", "9th option dropped, first 8 kept");
  assert(tl.questions[0].answer === "A".repeat(4000) + MARK, "over-long answer truncated with a marker");
  JSON.parse(JSON.stringify(saved)); // never silent mid-JSON corruption
  // A long option is truncated, not dropped, and re-save is stable.
  const conv2 = { messages: [{ role: "assistant", content: "c", _m: { questions: [{ id: "q0", text: "t?", options: ["O".repeat(250)], status: "open", seq: 0 }] } }], savedAt: 0 };
  const { api: api2 } = loadPersistence(source, conv2);
  const tl2 = (api2.persistedConv().messages[0] as Msg)._m.timeline as Msg;
  eq(tl2.questions[0].options, ["O".repeat(200) + MARK], "over-long option truncated with a marker");
  eq(JSON.stringify((api2.persistedConv().messages[0] as Msg)._m.timeline), JSON.stringify(tl2), "truncated snapshot re-saves identically");
});

Deno.test("malformed entries are dropped, never repaired with an invented value", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  const conv = {
    messages: [{
      role: "assistant", content: "c",
      _m: {
        tasks: [
          { id: "ok", title: "Good task", status: "pending", seq: 0 },
          { title: "No id", status: "pending", seq: 1 },
          { id: "bad-status", title: "Bad status", status: "running", seq: 2 },
          { id: "no-title", status: "pending", seq: 3 },
          null,
          "not an object",
        ],
        questions: [
          { id: "ok-q", text: "Good question?", status: "open", seq: 0 },
          { id: "bad-q", text: "Bad status?", status: "waiting", seq: 1 },
          { text: "No id?", status: "open", seq: 2 },
        ],
      },
    }],
    savedAt: 0,
  };
  const { api } = loadPersistence(source, conv);
  const saved = api.persistedConv();
  const tl = (saved.messages[0] as Msg)._m.timeline as Msg;
  eq(tl.tasks.map((t: Msg) => t.id), ["ok"], "only the well-formed task survives");
  eq(tl.questions.map((q: Msg) => q.id), ["ok-q"], "only the well-formed question survives");
});

Deno.test("mid-stream save during a task-status update leaves live display state identical", async () => {
  const source = await readUiBundle("ui/chat-persistence");
  // A turn mid-stream: one task in flight, reader has opened the tool
  // group and the first call row (session-only open state, never persisted).
  const m: Msg = {
    role: "assistant",
    content: "Working through the list.",
    tool_calls: [
      { id: "c1", type: "function", function: { name: "fs_read", arguments: '{"path":"index.html"}' } },
    ],
    _m: {
      live: true,
      tasks: [
        { id: "t1", title: "Draft the schema", status: "done", seq: 0 },
        { id: "t2", title: "Wire the board", status: "active", seq: 1 },
      ],
      questions: [{ id: "q1", text: "Which backend?", status: "open", seq: 0 }],
      tcOpen: true,
      tcRows: { c1: true },
    },
  };
  const conv = { messages: [{ role: "user", content: "build it" }, m], savedAt: 0 };
  const { api, saved } = loadPersistence(source, conv);

  // The status update arrives, exactly as the agent loop records it.
  m._m.tasks[1].status = "done";
  m._m.tasks[1].evidence = "board wired, tests green";
  m._m.questions[0].status = "answered";
  m._m.questions[0].answer = "task board";
  m._m.questions[0].answerSeq = 2;
  const liveSnapshot = JSON.stringify(m._m);

  // A save mid-stream must not mutate the live display state.
  const savesBefore = saved.length;
  api.saveConv();
  assert(saved.length === savesBefore + 1, "the mid-stream save ran");
  eq(JSON.stringify(m._m), liveSnapshot, "save did not mutate the live _m (tasks, questions, tcOpen, tcRows)");
  assert(m._m.tcOpen === true && m._m.tcRows.c1 === true, "reader open state identical after the save");
  const savedTl = (saved.at(-1) as { messages: Array<Msg> }).messages[1]._m.timeline as Msg;
  eq(savedTl.tasks[1].status, "done", "save persisted the updated task status");
  eq(savedTl.tasks[1].evidence, "board wired, tests green", "save persisted the new evidence");
  eq(savedTl.questions[0].status, "answered", "save persisted the answered question");
  eq(savedTl.questions[0].answer, "task board", "save persisted the answer");
  eq(savedTl.questions[0].answerSeq, 2, "save persisted the answer sequence");
  // A second mid-stream save still changes nothing live and is identical.
  api.saveConv();
  eq(JSON.stringify(m._m), liveSnapshot, "a second mid-stream save still changes nothing live");
  eq(JSON.stringify((saved.at(-1) as { messages: Array<Msg> }).messages[1]._m.timeline), JSON.stringify(savedTl), "a second mid-stream save is identical");
});
