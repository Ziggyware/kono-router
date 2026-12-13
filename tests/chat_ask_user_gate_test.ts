// Acceptance tests — wait-for-human ask_user gate (Packet A).
//
// A held ask_user call suspends until the human answers, skips, or the
// question times out; the answer resolves exactly once; a restart loses
// neither the question nor the answer (persisted record + checkpoint
// injection on resume). UI card behavior is exercised against a minimal
// in-test DOM (jsdom is not installed in this repo; same approach as
// tests/chat_questions_live_test.ts).
//
// Run: deno test --unstable-kv -A tests/chat_ask_user_gate_test.ts
import { app } from "../main.ts";
import {
  answerQuestion,
  askUserGateEnabled,
  expireQuestion,
  listRunQuestions,
  mergeQuestionOutcome,
  openQuestion,
  questionResultContent,
  readQuestion,
  waitForAnswer,
} from "../routes/chat/ask-user-gate.ts";
import { buildResumeMessages } from "../routes/chat/runs.ts";
import { saveRunCheckpoint, type RunCheckpoint } from "../routes/chat/checkpoint.ts";
import { ownerKey } from "../routes/protocols/shared.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const runId = () => `ask-test-${crypto.randomUUID()}`;
const call = (id: string, args: unknown) => ({
  id,
  name: "ask_user",
  arguments: JSON.stringify(args),
});

test("ask gate: opt-in is explicit — only kono_ask_user:true enables it", () => {
  assert(askUserGateEnabled({ kono_ask_user: true }));
  assert(!askUserGateEnabled({}));
  assert(!askUserGateEnabled({ kono_ask_user: false }));
  assert(!askUserGateEnabled({ kono_ask_user: "yes" }));
  assert(!askUserGateEnabled(null));
});

test("ask gate: suspend -> answer -> resume carries the human's words", async () => {
  const run = runId();
  const record = await openQuestion({
    runId: run, owner: "owner-a",
    call: call("c1", { question: "Deploy?", options: ["Yes", "No"], kind: "confirm" }),
    timeoutMs: 60_000,
  });
  assert(record.status === "pending" && record.options.length === 2);
  // The waiting loop suspends; the answer lands from "another request".
  const waiting = waitForAnswer(run, "c1", { pollMs: 5 });
  const answered = await answerQuestion({ runId: run, callId: "c1", owner: "owner-a", answer: "Yes" });
  assert(answered.ok, "answer must land");
  const resolved = await waiting;
  assert(resolved.status === "answered" && resolved.answer === "Yes");
  const content = JSON.parse(questionResultContent(resolved));
  assert(content.answered === true && content.answer === "Yes");
});

test("ask gate: duplicate and stale answers are rejected, first wins", async () => {
  const run = runId();
  await openQuestion({ runId: run, owner: "o", call: call("c1", { question: "Q?" }), timeoutMs: 60_000 });
  assert((await answerQuestion({ runId: run, callId: "c1", owner: "o", answer: "first" })).ok);
  const dup = await answerQuestion({ runId: run, callId: "c1", owner: "o", answer: "second" });
  assert(!dup.ok && dup.code === "question_already_resolved", `dup: ${JSON.stringify(dup)}`);
  assert((await readQuestion(run, "c1"))?.answer === "first", "first answer stands");
  const skipLate = await answerQuestion({ runId: run, callId: "c1", owner: "o", skipped: true });
  assert(!skipLate.ok && skipLate.code === "question_already_resolved");
});

test("ask gate: foreign owner and unknown question are indistinguishable", async () => {
  const run = runId();
  await openQuestion({ runId: run, owner: "owner-a", call: call("c1", { question: "Q?" }), timeoutMs: 60_000 });
  const foreign = await answerQuestion({ runId: run, callId: "c1", owner: "owner-b", answer: "x" });
  assert(!foreign.ok && foreign.code === "question_not_found");
  const unknown = await answerQuestion({ runId: run, callId: "nope", owner: "owner-a", answer: "x" });
  assert(!unknown.ok && unknown.code === "question_not_found");
  assert((await readQuestion(run, "c1"))?.status === "pending", "foreign answer must not land");
});

test("ask gate: skip and timeout are explicit non-answers, never approval", async () => {
  const run = runId();
  await openQuestion({ runId: run, owner: "o", call: call("skip1", { question: "Q?" }), timeoutMs: 60_000 });
  const skipped = await answerQuestion({ runId: run, callId: "skip1", owner: "o", skipped: true });
  assert(skipped.ok && skipped.record.status === "skipped");
  const skipContent = JSON.parse(questionResultContent(skipped.record));
  assert(skipContent.skipped === true && skipContent.answer === null);

  await openQuestion({ runId: run, owner: "o", call: call("slow1", { question: "Q?" }), timeoutMs: 30 });
  const timedOut = await waitForAnswer(run, "slow1", { pollMs: 5 });
  assert(timedOut.status === "timed_out", `expected timed_out, got ${timedOut.status}`);
  const timeoutContent = JSON.parse(questionResultContent(timedOut));
  assert(timeoutContent.timed_out === true && timeoutContent.answer === null);
  assert(String(timeoutContent.note).includes("NOT approval"));
  // Answering after expiry is rejected as expired/already resolved.
  const late = await answerQuestion({ runId: run, callId: "slow1", owner: "o", answer: "too late" });
  assert(!late.ok, "late answer must not land");
});

test("ask gate: answering an expired pending question marks it timed_out", async () => {
  const run = runId();
  const opened = await openQuestion({
    runId: run, owner: "o", call: call("c1", { question: "Q?" }),
    timeoutMs: 1_000, now: 1_000_000,
  });
  const outcome = await answerQuestion({
    runId: run, callId: "c1", owner: "o", answer: "x", now: opened.expiresAt + 1,
  });
  assert(!outcome.ok && outcome.code === "question_expired");
  assert((await readQuestion(run, "c1"))?.status === "timed_out");
});

test("ask gate: re-opening the same call never re-arms or double-asks", async () => {
  const run = runId();
  const first = await openQuestion({ runId: run, owner: "o", call: call("c1", { question: "Q?" }), timeoutMs: 60_000 });
  const again = await openQuestion({ runId: run, owner: "o", call: call("c1", { question: "Q?" }), timeoutMs: 60_000 });
  assert(again.expiresAt === first.expiresAt, "original expiry stands");
  await answerQuestion({ runId: run, callId: "c1", owner: "o", answer: "done" });
  const replayed = await openQuestion({ runId: run, owner: "o", call: call("c1", { question: "Q?" }), timeoutMs: 60_000 });
  assert(replayed.status === "answered" && replayed.answer === "done", "replay sees the answer, not a new question");
  assert((await listRunQuestions(run)).length === 1);
});

test("ask gate: invalid arguments throw so the model sees the real error", async () => {
  const run = runId();
  let threw = false;
  try {
    await openQuestion({ runId: run, owner: "o", call: call("bad", { options: ["x"] }) });
  } catch { threw = true; }
  assert(threw, "missing question must throw");
  assert((await readQuestion(run, "bad")) === null, "no record for an invalid question");
});

test("ask gate: merge splices the answer back in call order", async () => {
  const run = runId();
  const record = await openQuestion({ runId: run, owner: "o", call: call("c2", { question: "Q?" }), timeoutMs: 60_000 });
  await answerQuestion({ runId: run, callId: "c2", owner: "o", answer: "blue" });
  const resolved = (await readQuestion(run, "c2"))!;
  assert(record.callId === "c2");
  const outcome = {
    loop: true,
    messages: [{ role: "tool", tool_call_id: "c1", name: "fs_read", content: "ok" }],
    executed: [{ id: "c1", name: "fs_read", ok: true, ms: 1, repaired: false }],
  };
  const merged = mergeQuestionOutcome(outcome, [
    { id: "c1", name: "fs_read", arguments: "{}" },
    { id: "c2", name: "ask_user", arguments: "{}" },
  ], new Map([["c2", resolved]]));
  assert(merged.messages.map((m) => String(m.tool_call_id)).join(",") === "c1,c2");
  assert(JSON.parse(String(merged.messages[1].content)).answer === "blue");
});

// --- Restart / checkpoint recovery ---------------------------------------

function checkpointWithDanglingQuestion(run: string, owner: string): RunCheckpoint {
  return {
    version: 1, runId: run, owner, claim: null, status: "checkpointed",
    createdAt: 0, updatedAt: 0, seq: 1, messages: [
      { role: "user", content: "deploy it" },
      {
        role: "assistant", content: null,
        tool_calls: [{
          id: "c1", type: "function",
          function: { name: "ask_user", arguments: JSON.stringify({ question: "Deploy?" }) },
        }],
      },
    ],
    toolRound: 1, streamedText: "", streamedTextByteOffset: 0,
    tried: [], seenCalls: [], pendingToolCalls: [],
    stallRounds: 0, gateRounds: 0, lengthTurns: 0, lastEventSeq: 1,
    persistent: true,
  };
}

test("restart: answered question injects as the exact tool result on resume", async () => {
  const run = runId();
  await openQuestion({ runId: run, owner: "o", call: call("c1", { question: "Deploy?" }), timeoutMs: 60_000 });
  // Process "dies" while waiting; the human answers afterwards.
  await answerQuestion({ runId: run, callId: "c1", owner: "o", answer: "Yes, deploy" });
  const questions = await listRunQuestions(run);
  const { messages, pending } = buildResumeMessages(
    checkpointWithDanglingQuestion(run, "o"),
    new Map(questions.map((q) => [q.callId, q])),
  );
  const tool = (messages as Record<string, unknown>[]).find((m) => m.role === "tool");
  assert(tool && tool.tool_call_id === "c1", "answer injected against the exact call id");
  assert(JSON.parse(String(tool!.content)).answer === "Yes, deploy");
  assert(pending.length === 0, "resolved question is not pending");
  const assistant = (messages as Record<string, unknown>[]).find((m) => m.role === "assistant");
  assert(Array.isArray(assistant?.tool_calls), "the ask_user call itself is kept, not stripped");
});

test("restart: timed-out question injects the timeout result, not a re-ask", async () => {
  const run = runId();
  await openQuestion({ runId: run, owner: "o", call: call("c1", { question: "Deploy?" }), timeoutMs: 10 });
  await expireQuestion(run, "c1");
  const questions = await listRunQuestions(run);
  const { messages, pending } = buildResumeMessages(
    checkpointWithDanglingQuestion(run, "o"),
    new Map(questions.map((q) => [q.callId, q])),
  );
  const tool = (messages as Record<string, unknown>[]).find((m) => m.role === "tool");
  assert(tool && JSON.parse(String(tool.content)).timed_out === true);
  assert(pending.length === 0);
});

// --- Endpoints ------------------------------------------------------------

const BASE = "https://router.test";
let seq = 0;
const session = () => `ask-endpoint-${Date.now()}-${seq++}`;
function req(method: string, path: string, sess?: string, body?: unknown): Request {
  const headers: Record<string, string> = {};
  const routerKey = Deno.env.get("ROUTER_API_KEY");
  if (routerKey) headers.authorization = `Bearer ${routerKey}`;
  if (sess) headers["x-kono-session"] = sess;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(BASE + path, {
    method, headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}
async function ownerFor(sess: string): Promise<string> {
  const key = Deno.env.get("ROUTER_API_KEY");
  return await ownerKey({
    req: {
      header: (n: string) =>
        n === "authorization" && key ? `Bearer ${key}` : n === "x-kono-session" ? sess : undefined,
    },
  });
}
async function seedRunWithQuestion(sess: string, timeoutMs = 60_000): Promise<string> {
  const id = runId();
  const owner = await ownerFor(sess);
  const saved = await saveRunCheckpoint({
    runId: id, owner, claim: crypto.randomUUID(), status: "running",
    model: "free:auto",
    messages: checkpointWithDanglingQuestion(id, owner).messages,
    toolRound: 1, streamedText: "", tried: [], seenCalls: [],
    pendingToolCalls: [], stallRounds: 0, gateRounds: 0, lengthTurns: 0,
    lastEventSeq: 1,
  });
  assert(saved.ok, `seed save: ${saved.reason ?? ""}`);
  await openQuestion({
    runId: id, owner,
    call: call("c1", { question: "Deploy?", options: ["Yes", "No"] }),
    timeoutMs,
  });
  return id;
}

test("endpoint: answer lands once; duplicate is 409; foreign owner is 404", async () => {
  const sess = session();
  const id = await seedRunWithQuestion(sess);
  const foreign = await app.fetch(req("POST", `/v1/chat/runs/${id}/question-answer`, session(), { call_id: "c1", answer: "Yes" }));
  assert(foreign.status === 404, `foreign must be 404, got ${foreign.status}`);
  const res = await app.fetch(req("POST", `/v1/chat/runs/${id}/question-answer`, sess, { call_id: "c1", answer: "Yes" }));
  assert(res.status === 200, `answer 200, got ${res.status}: ${(await res.clone().text()).slice(0, 200)}`);
  const body = await res.json();
  assert(body.question.status === "answered" && body.question.answer === "Yes");
  assert(!("owner" in body.question), "owner key never leaks");
  const dup = await app.fetch(req("POST", `/v1/chat/runs/${id}/question-answer`, sess, { call_id: "c1", answer: "No" }));
  assert(dup.status === 409, `duplicate must be 409, got ${dup.status}`);
  assert((await dup.json()).error.code === "question_already_resolved");
  const unknown = await app.fetch(req("POST", `/v1/chat/runs/${id}/question-answer`, sess, { call_id: "nope", answer: "x" }));
  assert(unknown.status === 404, `unknown question 404, got ${unknown.status}`);
  const bad = await app.fetch(req("POST", `/v1/chat/runs/${id}/question-answer`, sess, { call_id: "c1" }));
  assert(bad.status === 400, `empty answer 400, got ${bad.status}`);
});

test("endpoint: resume refuses while a question is answerable, carrying it", async () => {
  const sess = session();
  const id = await seedRunWithQuestion(sess);
  const res = await app.fetch(req("POST", `/v1/chat/runs/${id}/resume`, sess, { stream: true }));
  assert(res.status === 409, `resume must refuse, got ${res.status}`);
  const body = await res.json();
  assert(body.error.code === "question_pending");
  assert(body.questions?.[0]?.call_id === "c1" && body.questions[0].question === "Deploy?");
  const list = await app.fetch(req("GET", `/v1/chat/runs/${id}/questions`, sess));
  assert(list.status === 200 && (await list.json()).questions[0].status === "pending");
  const foreignList = await app.fetch(req("GET", `/v1/chat/runs/${id}/questions`, session()));
  assert(foreignList.status === 404, "foreign listing is 404");
});

// --- UI card (minimal DOM harness; jsdom not installed) -------------------

class FakeEl {
  children: FakeEl[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(e: unknown) => void>>();
  className = "";
  textContent = "";
  hidden = false;
  disabled = false;
  value = "";
  type = "";
  placeholder = "";
  maxLength = 0;
  constructor(public tagName: string) {}
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  appendChild(child: FakeEl) { this.children.push(child); return child; }
  insertBefore(child: FakeEl, _ref: unknown) { this.children.unshift(child); return child; }
  remove() { /* detached by parent filter in paint */ }
  addEventListener(name: string, fn: (e: unknown) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  async click() {
    for (const fn of this.listeners.get("click") ?? []) await fn({});
  }
  focus() {}
  private walk(out: FakeEl[]) {
    for (const c of this.children) { out.push(c); c.walk(out); }
    return out;
  }
  querySelector(sel: string): FakeEl | null { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel: string): FakeEl[] {
    const all = this.walk([]);
    if (sel.startsWith(":scope > .")) {
      const cls = sel.slice(10);
      return this.children.filter((c) => c.className.split(" ").includes(cls));
    }
    if (sel.startsWith(".")) {
      const cls = sel.slice(1);
      return all.filter((c) => c.className.split(" ").includes(cls));
    }
    return all.filter((c) => c.tagName === sel);
  }
}

test("ui: question card renders tappable options, posts the tap, settles", async () => {
  const posted: Array<{ path: string; body: unknown }> = [];
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g.document, chatRequest: g.chatRequest, toast: g.toast, renderThread: g.renderThread };
  g.document = { createElement: (tag: string) => new FakeEl(tag) };
  g.toast = () => {};
  g.renderThread = () => {};
  g.chatRequest = async (path: string, opts: { body: unknown }) => {
    posted.push({ path, body: opts.body });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  try {
    const src = await Deno.readTextFile(new URL("../ui/chat-question-gate.js", import.meta.url));
    const gate = new Function(`${src}; return ChatQuestionGate;`)() as {
      onQuestion: (m: unknown, f: unknown) => void;
      onResult: (m: unknown, f: unknown) => void;
      paintQuestions: (el: unknown, m: unknown, now?: number) => void;
      stateLabel: (e: unknown, now?: number) => string;
    };
    const m: Record<string, unknown> = { role: "assistant", content: "", _m: {} };
    gate.onQuestion(m, {
      run_id: "run-1",
      question: {
        call_id: "c1", question: "Deploy <now>?", options: ["Yes", "No"],
        kind: "confirm", expires_at: Date.now() + 120_000,
      },
    });
    const el = new FakeEl("div");
    gate.paintQuestions(el, m);
    const card = el.querySelector(".q-card");
    assert(card, "card painted");
    assert(card!.querySelector(".q-text")?.textContent === "Deploy <now>?", "question is text, never markup");
    const options = card!.querySelectorAll("button").filter((b) => b.className === "q-opt");
    assert(options.length === 2 && options.every((b) => !b.disabled), "options tappable");
    assert(card!.querySelector(".q-input"), "free-text input present");
    assert(card!.querySelectorAll("button").some((b) => b.className === "q-skip"), "skip present");
    await options[0].click();
    assert(posted.length === 1, "one answer posted");
    assert(posted[0].path === "/v1/chat/runs/run-1/question-answer");
    assert(JSON.stringify(posted[0].body) === JSON.stringify({ call_id: "c1", answer: "Yes" }));
    gate.paintQuestions(el, m);
    assert(card!.getAttribute("data-q-state") === "answered", "card settles answered");
    assert(card!.querySelectorAll("button").every((b) => b.disabled), "controls disable after answering");
    // Timeout display is honest even before the server frame lands.
    const m2: Record<string, unknown> = { role: "assistant", content: "", _m: {} };
    gate.onQuestion(m2, {
      run_id: "run-2",
      question: { call_id: "c9", question: "Q?", options: [], kind: "free_text", expires_at: Date.now() - 1 },
    });
    const el2 = new FakeEl("div");
    gate.paintQuestions(el2, m2);
    assert(el2.querySelector(".q-card")?.getAttribute("data-q-state") === "timed_out");
    assert(gate.stateLabel({ state: "pending", expiresAt: Date.now() - 1 }).includes("Timed out"));
  } finally {
    Object.assign(g, saved);
  }
});

test("ui: dashboard opts in and never auto-executes ask_user", async () => {
  const complete = await Deno.readTextFile(new URL("../ui/chat-complete.js", import.meta.url));
  assert(complete.includes("kono_ask_user: true"), "dashboard sends the opt-in");
  assert(complete.includes("!== 'ask_user'"), "auto-answer path excludes ask_user");
  const stream = await Deno.readTextFile(new URL("../ui/chat-stream.js", import.meta.url));
  assert(stream.includes("'question'") && stream.includes("ChatQuestionGate.onQuestion"));
  const css = await Deno.readTextFile(new URL("../ui/dashboard.css", import.meta.url));
  assert(css.includes(".q-opt") && css.includes("min-height: 44px"), "44px tap targets");
});
