// Acceptance tests for Packet D (questions feature) — POST-HOC build.
//
// STEP-1 finding (see toolbox/ask-user.ts): no wait-for-human mechanism
// exists for a registered builtin tool, so the interactive card was NOT
// built. These tests pin the post-hoc contract instead:
//  - ask_user validates, registers, and answers server-side with an
//    explicit record-only acknowledgement (answer null, never a user reply);
//  - the partition mechanism exists but only via caller-declared names the
//    dashboard never sends, so an ask_user call is server-owned by default;
//  - question entries derive from ask_user calls + tool results joined
//    EXACTLY by tool_call_id, never heuristically;
//  - stale marking on turn end / retry / new turn; skip flow; free-text
//    with no options; empty options render no dead buttons;
//  - an answer stored only in _m never appears in wireHistory() output.
import { askUserAck, askUserTool, normalizeAskUserArgs } from "../toolbox/ask-user.ts";
import { toolboxTools } from "../toolbox/index.ts";
import { DEFAULT_AUTO_TOOLS, partitionToolCalls } from "../tool-plane/partition.ts";
import { app } from "../main.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) {
    throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function throws(fn: () => unknown, re: RegExp, message = ""): void {
  try {
    fn();
  } catch (e) {
    assert(re.test(String((e as Error)?.message ?? e)), `${message} wrong error: ${e}`);
    return;
  }
  throw new Error(`${message} expected throw ${re}`);
}

const esc = (value: unknown) =>
  String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

type QApi = {
  deriveQuestions: (m: unknown, i: number, messages?: unknown[]) => Array<Record<string, any>>;
  questionEntryHtml: (q: unknown, m: unknown, ctx?: Record<string, unknown>) => string;
  parseAskUserArgs: (raw: unknown) => Record<string, unknown> | null;
  parseAskUserResult: (raw: unknown) => Record<string, unknown> | null;
};

async function loadQuestionsApi(): Promise<QApi> {
  const src = await Deno.readTextFile(new URL("../ui/chat-render-questions.js", import.meta.url));
  const fn = new Function(
    "conv",
    "esc",
    `${src}\n; return { deriveQuestions, questionEntryHtml, parseAskUserArgs, parseAskUserResult };`,
  );
  return fn({ messages: [] }, esc) as QApi;
}

function loadPersistence(conv: { messages: unknown[] }) {
  return Deno.readTextFile(new URL("../ui/chat-persistence.js", import.meta.url)).then((source) => {
    const store = {
      get: (_k: string, dflt: unknown) => dflt,
      set: (_k: string, _v: unknown) => true,
    };
    return new Function(
      "conv",
      "store",
      "addEventListener",
      "document",
      "setTimeout",
      "clearTimeout",
      "fetch",
      "toast",
      "apiBase",
      "headers",
      "req",
      "renderThread",
      "updateModelHint",
      "sessionId",
      "messageCreated",
      "netNote",
      `${source}\n; return { persistedConv, restoreTimeline, restoreTimelines, saveConv, wireHistory };`,
    )(
      conv,
      store,
      () => {},
      { addEventListener: () => {} },
      () => 0,
      () => {},
      async () => {
        throw new Error("no fetch in tests");
      },
      () => {},
      () => "",
      () => ({}),
      async () => {
        throw new Error("no req in tests");
      },
      () => {},
      () => {},
      () => "test-session",
      (m: { _m?: { created?: number } }) =>
        (typeof m?._m?.created === "number" ? m._m.created : null),
      (e: unknown) => String(e),
    ) as {
      wireHistory: (list: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
      persistedConv: (lean?: boolean) => { savedAt: number; messages: Array<Record<string, unknown>> };
    };
  });
}

const askCall = (id: string, args: unknown, name = "ask_user") => ({
  id,
  type: "function",
  function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
});
const toolMsg = (id: string, content: unknown) => ({
  role: "tool",
  tool_call_id: id,
  name: "ask_user",
  content: typeof content === "string" ? content : JSON.stringify(content),
});
const assistant = (calls: unknown[], live = false, extraM: Record<string, unknown> = {}) => ({
  role: "assistant",
  content: "working",
  tool_calls: calls,
  _m: { live, ...extraM },
});

// ---- tool definition + registration ---------------------------------------

Deno.test("ask_user: args validate (caps, kinds, empty options dropped)", () => {
  const v = normalizeAskUserArgs({ question: "Pick one?", options: ["a", "", "b"], kind: "choice" });
  eq(v.question, "Pick one?");
  eq(JSON.stringify(v.options), JSON.stringify(["a", "b"]));
  eq(v.kind, "choice");
  eq(normalizeAskUserArgs({ question: "Why?" }).kind, "free_text", "no options defaults to free_text");
  throws(() => normalizeAskUserArgs({}), /non-empty "question"/, "missing question");
  throws(() => normalizeAskUserArgs({ question: "x".repeat(2001) }), /at most 2000/, "question cap");
  throws(
    () => normalizeAskUserArgs({ question: "q", options: Array.from({ length: 9 }, (_, i) => `o${i}`) }),
    /at most 8/,
    "options cap",
  );
  throws(() => normalizeAskUserArgs({ question: "q", options: ["ok", 7] }), /must be strings/, "option type");
  throws(() => normalizeAskUserArgs({ question: "q", kind: "maybe" }), /choice.*confirm.*free_text/, "kind enum");
});

Deno.test("ask_user: run() returns a record-only acknowledgement, never an answer", async () => {
  const ctx = {
    signal: new AbortController().signal,
    now: Date.now(),
    deadlineMs: Date.now() + 1000,
    locals: {},
  } as Parameters<(typeof askUserTool)["run"]>[1];
  const out = await askUserTool.run({ question: "Deploy?", options: ["yes", "no"], kind: "confirm" }, ctx) as Record<string, unknown>;
  eq(out.recorded, true);
  eq(out.answer, null, "no human answer is attached");
  eq(out.kind, "confirm");
  assert(typeof out.note === "string" && /NOT answered/.test(out.note), "note says the user has not answered");
  eq(JSON.stringify(askUserAck({ question: "q?", kind: "free_text" }).options), "[]");
});

Deno.test("ask_user: registered in the toolbox, listed to models, NOT in the auto set", async () => {
  const specs = toolboxTools({ validateJson: (_i: unknown, _s: unknown) => ({ ok: true, value: {}, issues: [] }) });
  const found = specs.find((s) => s.name === "ask_user");
  assert(found, "ask_user must be registered via toolboxTools()");
  eq(found?.kind, "task");
  assert(!DEFAULT_AUTO_TOOLS.includes("ask_user"),
    "deliberately NOT auto-listed: the model must not be invited to call a question tool that cannot wait for a human");
  // Live registry proof through the real app.
  const list = await app.fetch(new Request("https://router.test/v1/tools", { headers: { "x-kono-session": "t" } }));
  const body = await list.json() as { data: Array<{ name: string }> };
  assert(body.data.some((t) => t.name === "ask_user"), "GET /v1/tools lists ask_user");
});

Deno.test("ask_user: POST /v1/tools/execute runs it server-side (record-only)", async () => {
  const res = await app.fetch(new Request("https://router.test/v1/tools/execute", {
    method: "POST",
    headers: { "content-type": "application/json", "x-kono-session": "t" },
    body: JSON.stringify({ name: "ask_user", arguments: { question: "Ship it?", options: ["yes", "no"] } }),
  }));
  const body = await res.json() as { results: Array<{ ok: boolean; result: Record<string, unknown> }> };
  eq(body.results.length, 1);
  eq(body.results[0].ok, true);
  eq(body.results[0].result.recorded, true);
  eq(body.results[0].result.answer, null);
});

// ---- STEP-1 mechanism, pinned ---------------------------------------------

Deno.test("client-execution mechanism: partition only trusts caller-declared names", () => {
  const calls = [askCall("call_1", { question: "Go?" })];
  // The dashboard never declares client tools (tools:"auto"), so by default
  // an ask_user call is the router's: it executes server-side, unhanded.
  const def = partitionToolCalls(calls, {});
  eq(def.mine.length, 1, "default: ask_user is mine (server executes it)");
  eq(def.theirs.length, 0);
  // The mechanism exists, but only when the caller declares the name —
  // which requires a dashboard + auto-answer change this packet cannot make.
  const declared = partitionToolCalls(calls, { clientNames: ["ask_user"] });
  eq(declared.theirs.length, 1, "declared: ask_user is theirs (handed to the client)");
  eq(declared.mine.length, 0, "all-or-nothing: a client call hands back the whole round");
});

// ---- derivation ------------------------------------------------------------

Deno.test("deriveQuestions: two calls stay distinct by call id; exact join only", async () => {
  const api = await loadQuestionsApi();
  const m = assistant([
    askCall("call_1", { question: "First?" }),
    askCall("call_2", { question: "Second?", options: ["a", "b"] }),
  ], true);
  const messages = [m, toolMsg("call_2", { answer: "b" })];
  const qs = api.deriveQuestions(m, 0, messages);
  eq(qs.length, 2, "one entry per call");
  eq(qs[0].id, "call_1");
  eq(qs[0].status, "open", "no result for call_1");
  eq(qs[1].id, "call_2");
  eq(qs[1].status, "answered", "result joined by exact tool_call_id");
  eq(qs[1].answer, "b");
  eq(qs[1].seq, 1);
  // A result for an unknown id attaches to nothing; a result BEFORE the
  // assistant message is not in the following tool block and never joins.
  const stray = assistant([askCall("call_9", { question: "Ninth?" })], true);
  const qs2 = api.deriveQuestions(stray, 1, [toolMsg("call_9", { answer: "x" }), stray]);
  eq(qs2[0].status, "open", "pre-message result does not join");
});

Deno.test("deriveQuestions: record-only acknowledgement is NOT an answer; real answer + skip flow", async () => {
  const api = await loadQuestionsApi();
  const ack = { recorded: true, question: "Go?", options: [], kind: "free_text", answer: null };
  const m = assistant([askCall("call_1", { question: "Go?" })], true);
  const qs = api.deriveQuestions(m, 0, [m, toolMsg("call_1", ack)]);
  eq(qs[0].status, "open", "acknowledgement carries no answer");
  assert(!("answer" in qs[0]), "no answer field from an acknowledgement");
  const m2 = assistant([askCall("call_1", { question: "Go?" })], true);
  const qs2 = api.deriveQuestions(m2, 0, [m2, toolMsg("call_1", { skipped: true })]);
  eq(qs2[0].status, "skipped");
  const m3 = assistant([askCall("call_1", { question: "Go?" })], true);
  const qs3 = api.deriveQuestions(m3, 0, [m3, toolMsg("call_1", { answer: "  " })]);
  eq(qs3[0].status, "open", "blank answer is not an answer");
});

Deno.test("deriveQuestions: stale on turn end, retry, new turn; open only while live", async () => {
  const api = await loadQuestionsApi();
  const calls = [askCall("call_1", { question: "Go?" })];
  const live = api.deriveQuestions(assistant(calls, true), 0, [assistant(calls, true)]);
  eq(live[0].status, "open", "live turn, no later user message");
  const done = api.deriveQuestions(assistant(calls, false), 0, [assistant(calls, false)]);
  eq(done[0].status, "stale", "turn ended (live false)");
  const retried = api.deriveQuestions(
    assistant(calls, true, { error: "stopped" }),
    0,
    [assistant(calls, true, { error: "stopped" })],
  );
  eq(retried[0].status, "stale", "aborted turn");
  const newTurn = assistant(calls, true);
  const qs = api.deriveQuestions(newTurn, 0, [newTurn, { role: "user", content: "never mind" }]);
  eq(qs[0].status, "stale", "a later user message ends the turn");
  // Answered entries keep their state across turn end.
  const m = assistant(calls, false);
  const answered = api.deriveQuestions(m, 0, [m, toolMsg("call_1", { answer: "yes" })]);
  eq(answered[0].status, "answered", "answered survives turn end");
});

Deno.test("deriveQuestions: free-text with no options; empty options render no dead buttons", async () => {
  const api = await loadQuestionsApi();
  const m = assistant([askCall("call_1", { question: "Why?" })], true);
  const qs = api.deriveQuestions(m, 0, [m]);
  eq(qs.length, 1);
  assert(!qs[0].options, "no options key for a free-text question");
  const html = api.questionEntryHtml(qs[0], m, {});
  assert(html.includes("Why?"), "question text renders");
  assert(!html.includes("tl-q-opts"), "no options container without options");
  assert(!html.includes("<button") && !html.includes("<input") && !html.includes("<textarea"),
    "post-hoc card has no submittable controls");
  const m2 = assistant([askCall("call_1", { question: "Pick?", options: [] })], true);
  const qs2 = api.deriveQuestions(m2, 0, [m2]);
  const html2 = api.questionEntryHtml(qs2[0], m2, {});
  assert(!html2.includes("tl-q-opts"), "empty options array renders no options container");
});

Deno.test("deriveQuestions: caps (10/turn, text 2000, options 8x200, answer 4000) + stored overlay", async () => {
  const api = await loadQuestionsApi();
  const many = Array.from({ length: 11 }, (_, i) => askCall(`call_${i}`, { question: `Q${i}?` }));
  const m = assistant(many, true);
  eq(api.deriveQuestions(m, 0, [m]).length, 10, "cap 10 per turn");
  const long = assistant([askCall("c1", {
    question: "x".repeat(2001),
    options: Array.from({ length: 9 }, () => "y".repeat(201)),
  })], true);
  const q = api.deriveQuestions(long, 0, [long])[0];
  eq(q.text.length, 2000, "question truncated to 2000");
  eq(q.options.length, 8, "options truncated to 8");
  eq(q.options[0].length, 200, "option truncated to 200");
  const mAns = assistant([askCall("c1", { question: "Q?" })], true);
  const qa = api.deriveQuestions(mAns, 0, [mAns, toolMsg("c1", { answer: "z".repeat(4001) })])[0];
  eq(qa.answer.length, 4000, "answer truncated to 4000");
  // Stored answer for the same id survives when the live result is ack-only.
  const stored = assistant([askCall("c1", { question: "Q?" })], true, {
    timeline: { questions: [{ id: "c1", text: "Q?", status: "answered", answer: "stored-yes", seq: 0, answerSeq: 4 }] },
  });
  const qs = api.deriveQuestions(stored, 0, [stored, toolMsg("c1", { recorded: true, answer: null })]);
  eq(qs[0].status, "answered", "stored answer adopted");
  eq(qs[0].answer, "stored-yes");
  // Stored-only rows survive when tool_calls were trimmed away.
  const trimmed = { role: "assistant", content: "done", tool_calls: [], _m: { live: false, timeline: { questions: [{ id: "c-old", text: "Old?", status: "open", seq: 0 }] } } };
  const qs2 = api.deriveQuestions(trimmed, 0, [trimmed]);
  eq(qs2.length, 1, "stored-only row survives");
  eq(qs2[0].status, "stale", "stored open row goes stale once the turn is over");
});

Deno.test("deriveQuestions: id-less and malformed calls are skipped, never invented", async () => {
  const api = await loadQuestionsApi();
  const bad = { type: "function", function: { name: "ask_user", arguments: "{not json" } };
  const noId = { type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "Q?" }) } };
  const other = askCall("call_x", { question: "Q?" }, "fs_read");
  const m = assistant([bad, noId, other], true);
  eq(api.deriveQuestions(m, 0, [m]).length, 0, "no entry without a valid call id + parseable args");
});

Deno.test("questionEntryHtml: escapes model output; statuses render distinctly", async () => {
  const api = await loadQuestionsApi();
  const evil = {
    id: "c1",
    text: "<script>alert(1)</script> & \"quoted\"",
    options: ["<b>bold</b>", "a & b"],
    status: "open",
    seq: 0,
  };
  const html = api.questionEntryHtml(evil, {}, {});
  assert(!html.includes("<script>"), "question text escaped");
  assert(html.includes("&lt;script&gt;"), "escaped text present");
  assert(!html.includes("<b>bold</b>"), "options escaped");
  assert(html.includes('data-qid="c1"'), "question id on the card");
  assert(html.includes('data-tl-key="question:c1"'), "plumbing key question:<id>");
  assert(html.includes("Awaiting reply"), "open status line");
  const answered = api.questionEntryHtml({ ...evil, status: "answered", answer: "my <reply>" }, {}, {});
  assert(answered.includes("tl-q-answer") && !answered.includes("my <reply>"), "answer row, escaped");
  const stale = api.questionEntryHtml({ ...evil, status: "stale" }, {}, {});
  assert(stale.includes("tl-q-stale") && stale.includes("No longer answerable"), "stale card + line");
  const skipped = api.questionEntryHtml({ ...evil, status: "skipped" }, {}, {});
  assert(skipped.includes("Skipped by the user"), "skipped line");
});

Deno.test("wireHistory: an answer stored only in _m never reaches the model", async () => {
  const conv = {
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "working",
        tool_calls: [askCall("call_1", { question: "Secret?" })],
        _m: {
          live: false,
          timeline: {
            questions: [{ id: "call_1", text: "Secret?", status: "answered", answer: "SECRET-ANSWER-ONLY-IN-M", seq: 0 }],
          },
        },
      },
    ],
  };
  const { wireHistory } = await loadPersistence(conv);
  const wired = JSON.stringify(wireHistory(conv.messages));
  assert(!wired.includes("SECRET-ANSWER-ONLY-IN-M"), "_m-only answer must not leak into wire history");
  assert(wired.includes("ask_user"), "the tool call itself still wires through");
});
