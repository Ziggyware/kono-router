// Question cards for the chat transcript — POST-HOC rendering only.
//
// STEP-1 FINDING (Packet D): no wait-for-human mechanism exists for a
// registered builtin tool (see toolbox/ask-user.ts), so this slice renders
// questions AFTER the fact, from the record that already exists: an
// `ask_user` call in `m.tool_calls` plus the following `role:"tool"`
// message joined by the exact `tool_call_id`. Nothing here is interactive:
// there are no buttons, inputs, or submit path — the user answers by
// replying in chat, and the model asks the same question in prose. A card
// is therefore READ-ONLY by construction: a stale tap cannot submit
// anything because there is nothing to tap.
//
// Entry shape (the `_m.timeline.questions` row documented in
// ui/chat-persistence.js, cap 10/turn):
//   { id, text, options?, status, answer?, seq, answerSeq? }
//   status: open | answered | stale | skipped
//   text ≤2000, options ≤8 × ≤200, answer ≤4000.
// Derivation rules:
// - One entry per `ask_user` call, in call order; duplicate questions stay
//   distinct because each is keyed by its own tool call id.
// - The answer joins EXACTLY by `tool_call_id` to the contiguous
//   `role:"tool"` block after the assistant message — never by text, never
//   by position, never to a previous question's result. A tool result is an
//   answer only when its JSON carries a non-empty string `answer` (or
//   `skipped: true`); the server's record-only acknowledgement
//   (`{recorded:true, answer:null}`) is NOT an answer.
// - An unanswered question is `open` only while its turn is still live
//   (`m._m.live`) with no later user message, no partial flag and no error.
//   Once the turn ends — retry, new turn, abort, reload — it is `stale`,
//   not actionable. Answered/skipped entries keep their state.
// - Stored `_m.timeline.questions` rows are carried forward only for the
//   same id when the live record has no answer (live wins per field), and
//   stored-only rows survive when `tool_calls` were trimmed away.
// - `wireHistory()` never sees `_m`: answers stored only there reach the
//   model only via the `role:"tool"` message (see tests/chat_questions_test.ts).
// The plumbing packet calls `questionEntryHtml(question, m, ctx)` per entry
// (key `question:<toolCallId>`); `deriveQuestions(m, i, messages)` builds
// the entries. `ctx` is the timeline ctx ({live, cap, ...}); only `live`
// is read here and only as a display hint.
const QUESTION_TEXT_MAX = 2000;
const QUESTION_OPTIONS_MAX = 8;
const QUESTION_OPTION_MAX = 200;
const QUESTION_ANSWER_MAX = 4000;
const QUESTIONS_PER_TURN = 10;

/** Tolerant twin of `normalizeAskUserArgs` (toolbox/ask-user.ts): returns null, never throws. */
function parseAskUserArgs(raw) {
  if (typeof raw !== "string" || !raw) return null;
  let o = null;
  try { o = JSON.parse(raw); } catch { return null; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const text = typeof o.question === "string" ? o.question : "";
  if (!text.trim()) return null;
  const options = Array.isArray(o.options)
    ? o.options.filter((x) => typeof x === "string" && x.trim()).slice(0, QUESTION_OPTIONS_MAX).map((x) => x.slice(0, QUESTION_OPTION_MAX))
    : undefined;
  const kind = o.kind === "choice" || o.kind === "confirm" || o.kind === "free_text"
    ? o.kind : (options && options.length ? "choice" : "free_text");
  return { text: text.slice(0, QUESTION_TEXT_MAX), options: options && options.length ? options : undefined, kind };
}

/** A tool result is an answer only for a real `answer` string or `skipped: true`. */
function parseAskUserResult(raw) {
  let o = null;
  if (typeof raw === "string" && raw) { try { o = JSON.parse(raw); } catch { return null; } }
  else if (raw && typeof raw === "object") o = raw;
  else return null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  if (o.skipped === true) return { skipped: true };
  if (o.timed_out === true) return { timedOut: true };
  if (typeof o.answer === "string" && o.answer.trim()) {
    return { answer: o.answer.slice(0, QUESTION_ANSWER_MAX) };
  }
  return null;
}

function questionIsAskUser(t) {
  const name = t?.function?.name ?? t?.name ?? "";
  return typeof name === "string" && name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") === "ask_user";
}

/** Status line for a question entry (twin lives in ui/chat-render-questions-live.js). */
function questionStatusText(entry) {
  if (entry.status === "answered") return "Answered";
  if (entry.status === "skipped") return "Skipped by the user";
  if (entry.status === "timed_out") return "Timed out — no answer";
  if (entry.status === "stale") return "No longer answerable here — reply in chat";
  return "Awaiting reply — answer in chat";
}

/**
 * Derive this turn's question entries from the assistant message at index
 * `i` in `messages` (defaults to the dashboard `conv.messages`). Pure:
 * no DOM, no network, no mutation of the inputs.
 */
function deriveQuestions(m, i, messages) {
  const list = Array.isArray(messages) ? messages : (typeof conv !== "undefined" && Array.isArray(conv.messages) ? conv.messages : []);
  const k = m?._m ?? {};
  const laterUser = list.slice(i + 1).some((x) => x?.role === "user");
  const turnLive = k.live === true && !laterUser && !k.partial && !k.error;
  // Exact join: the contiguous role:"tool" block after this message, by id.
  const results = new Map();
  for (let j = i + 1; j < list.length && list[j]?.role === "tool"; j++) {
    const msg = list[j];
    if (msg.tool_call_id && !results.has(msg.tool_call_id)) {
      results.set(msg.tool_call_id, { content: typeof msg.content === "string" ? msg.content : "", index: j });
    }
  }
  const stored = Array.isArray(k.timeline?.questions) ? k.timeline.questions : [];
  const storedById = new Map();
  for (const s of stored) if (s && typeof s.id === "string" && s.id && !storedById.has(s.id)) storedById.set(s.id, s);
  const entries = [];
  const seen = new Set();
  const calls = Array.isArray(m?.tool_calls) ? m.tool_calls : [];
  for (const t of calls) {
    if (entries.length >= QUESTIONS_PER_TURN) break;
    if (!questionIsAskUser(t)) continue;
    const id = typeof t.id === "string" && t.id ? t.id : "";
    if (!id || seen.has(id)) continue; // id-less calls carry no stable identity; never invent one
    seen.add(id);
    const args = parseAskUserArgs(t.function?.arguments ?? t.arguments ?? "");
    if (!args) continue;
    const res = results.get(id);
    const parsed = res ? parseAskUserResult(res.content) : null;
    const entry = { id, text: args.text, ...(args.options ? { options: args.options } : {}), status: "open", seq: entries.length };
    if (parsed?.answer !== undefined) { entry.status = "answered"; entry.answer = parsed.answer; entry.answerSeq = res.index; }
    else if (parsed?.skipped) { entry.status = "skipped"; entry.answerSeq = res.index; }
    else if (parsed?.timedOut) { entry.status = "timed_out"; entry.answerSeq = res.index; }
    else {
      // Live wins; a stored answer for the same id survives when the live
      // result is only the record-only acknowledgement.
      const s = storedById.get(id);
      if (s && s.status === "answered" && typeof s.answer === "string" && s.answer.trim()) {
        entry.status = "answered"; entry.answer = s.answer.slice(0, QUESTION_ANSWER_MAX);
        if (typeof s.answerSeq === "number") entry.answerSeq = s.answerSeq;
      } else if (s && s.status === "skipped") { entry.status = "skipped"; if (typeof s.answerSeq === "number") entry.answerSeq = s.answerSeq; }
      else if (!turnLive) entry.status = "stale";
    }
    entries.push(entry);
  }
  // Stored-only rows (tool_calls trimmed away) survive, in stored order.
  for (const s of stored) {
    if (entries.length >= QUESTIONS_PER_TURN) break;
    if (!s || typeof s.id !== "string" || !s.id || seen.has(s.id)) continue;
    if (typeof s.text !== "string" || !s.text.trim()) continue;
    seen.add(s.id);
    const entry = {
      id: s.id,
      text: s.text.slice(0, QUESTION_TEXT_MAX),
      ...(Array.isArray(s.options) ? { options: s.options.filter((x) => typeof x === "string").slice(0, QUESTION_OPTIONS_MAX).map((x) => x.slice(0, QUESTION_OPTION_MAX)) } : {}),
      status: s.status === "answered" && typeof s.answer === "string" && s.answer.trim() ? "answered"
        : s.status === "skipped" ? "skipped" : "stale",
      seq: entries.length,
    };
    if (entry.status === "answered") entry.answer = s.answer.slice(0, QUESTION_ANSWER_MAX);
    if (typeof s.answerSeq === "number") entry.answerSeq = s.answerSeq;
    entries.push(entry);
  }
  return entries;
}

/**
 * One question card. Read-only: options render as inert chips (spans, not
 * buttons), no free-text input, no Skip button — there is no submit path in
 * the post-hoc build, and a control that cannot submit must not look like
 * one. Visually distinct from prose and tool rows via the tl-q-* classes
 * (ui/dashboard.css). All model output is esc()'d.
 */
function questionEntryHtml(question, m, ctx) {
  const q = question ?? {};
  const id = typeof q.id === "string" ? q.id : "";
  const status = q.status === "answered" || q.status === "skipped" || q.status === "timed_out" || q.status === "stale" ? q.status : "open";
  const stale = status === "stale";
  const opts = Array.isArray(q.options) ? q.options.filter((x) => typeof x === "string" && x.trim()).slice(0, QUESTION_OPTIONS_MAX) : [];
  const parts = [`<p class="tl-q-text">${esc(typeof q.text === "string" ? q.text : "")}</p>`];
  if (opts.length) {
    parts.push(`<div class="tl-q-opts">${opts.map((o) => `<span class="tl-q-opt">${esc(o)}</span>`).join("")}</div>`);
  }
  if (status === "answered" && typeof q.answer === "string" && q.answer) {
    parts.push(`<p class="tl-q-answer">${esc(q.answer)}</p>`);
  }
  parts.push(`<div class="tl-q-status dim">${esc(questionStatusText({ status }))}</div>`);
  return `<div class="tl-q-card${stale ? " tl-q-stale" : ""}" data-tl-key="question:${esc(id)}" data-qid="${esc(id)}" data-q-status="${esc(status)}">${parts.join("")}</div>`;
}
// ---- end question rendering ----
