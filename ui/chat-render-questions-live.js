// Live in-place updates for question cards (companion to
// ui/chat-render-questions.js). Same post-hoc scope: no submit path exists,
// so this file NEVER creates a button, input, or textarea, and NEVER posts
// anything. It only mutates an existing card node in place when the record
// behind it changes.
//
// - `tlUpdateQuestion(node, entry, m)`: attach/update the answer row, the
//   status line, the stale class and the option chips, preserving node
//   identity (the same element object the reader is looking at). An answer
//   arriving before its question renders is buffered by question id
//   (`tlBufferQuestionAnswer`) and attaches once the question arrives —
//   keyed exactly, so it can never land on the previous question.
// - Stale is one-way against `open` only: once a card carries `tl-q-stale`,
//   an `open` entry never revives it, and no submittable control ever
//   appears on it — but a recorded answer (exact join, or a buffered one)
//   always wins and un-stales the card, because the answer is real data,
//   not a re-arming of the question.
// The plumbing packet creates the node from `questionEntryHtml` (key
// `question:<toolCallId>`) and calls this on every re-derive.
const tlQuestionAnswerBuffer = new Map();
const TL_QUESTION_BUFFER_MAX = 20;

/** Buffer an answer that arrived before its question node exists. */
function tlBufferQuestionAnswer(id, entry) {
  if (typeof id !== "string" || !id || !entry || typeof entry !== "object") return;
  if (entry.status !== "answered" && entry.status !== "skipped") return;
  if (!tlQuestionAnswerBuffer.has(id) && tlQuestionAnswerBuffer.size >= TL_QUESTION_BUFFER_MAX) {
    tlQuestionAnswerBuffer.delete(tlQuestionAnswerBuffer.keys().next().value);
  }
  tlQuestionAnswerBuffer.set(id, { status: entry.status, ...(typeof entry.answer === "string" ? { answer: entry.answer } : {}), ...(typeof entry.answerSeq === "number" ? { answerSeq: entry.answerSeq } : {}) });
}

/** Test aid: how many answers are buffered, awaiting their question. */
function tlQuestionBufferSize() { return tlQuestionAnswerBuffer.size; }

/** Status line for a question entry (twin lives in ui/chat-render-questions.js). */
function tlQuestionStatusText(entry) {
  if (entry.status === "answered") return "Answered";
  if (entry.status === "skipped") return "Skipped by the user";
  if (entry.status === "timed_out") return "Timed out — no answer";
  if (entry.status === "stale") return "No longer answerable here — reply in chat";
  return "Awaiting reply — answer in chat";
}

function tlQuestionCardEl(node) {
  if (!node || typeof node !== "object") return null;
  if (typeof node.classList?.contains === "function" && node.classList.contains("tl-q-card")) return node;
  if (typeof node.querySelector === "function") return node.querySelector(".tl-q-card");
  return null;
}

function tlSetText(el, text) {
  if (!el) return false;
  const next = String(text ?? "");
  if (el.textContent !== next) el.textContent = next;
  return true;
}

/**
 * Update a question card in place. Returns true when a card was found and
 * updated, false when `node` holds no question card. Never replaces the
 * node, never creates a submittable control, never revives a stale card
 * back to open (a recorded answer still applies).
 */
function tlUpdateQuestion(node, entry, m) {
  const card = tlQuestionCardEl(node);
  if (!card || !entry || typeof entry !== "object") return false;
  const id = typeof entry.id === "string" ? entry.id : card.getAttribute?.("data-qid") ?? "";
  const wasStale = typeof card.classList?.contains === "function" && card.classList.contains("tl-q-stale");
  // Drain the buffer: an answer that arrived before this question rendered.
  // A recorded answer always wins — even over a stale card.
  let effective = entry;
  if (id && tlQuestionAnswerBuffer.has(id) && entry.status !== "answered" && entry.status !== "skipped") {
    const buffered = tlQuestionAnswerBuffer.get(id);
    effective = { ...entry, status: buffered.status, ...(buffered.answer !== undefined ? { answer: buffered.answer } : {}), ...(buffered.answerSeq !== undefined ? { answerSeq: buffered.answerSeq } : {}) };
    tlQuestionAnswerBuffer.delete(id);
  }
  // Stale is one-way against `open` only: a recorded answer un-stales.
  const status = effective.status === "answered" || effective.status === "skipped" || effective.status === "timed_out" ? effective.status
    : (effective.status === "stale" || wasStale) ? "stale" : "open";
  if (typeof card.setAttribute === "function") card.setAttribute("data-q-status", status);
  if (typeof card.classList?.toggle === "function") card.classList.toggle("tl-q-stale", status === "stale");
  if (typeof card.querySelector === "function") {
    tlSetText(card.querySelector(".tl-q-text"), typeof effective.text === "string" ? effective.text : "");
    // Option chips: rebuild only when the set actually changed, so chip
    // node identity survives answer-only updates.
    const optsEl = card.querySelector(".tl-q-opts");
    const want = Array.isArray(effective.options) ? effective.options.filter((x) => typeof x === "string" && x.trim()).slice(0, 8) : [];
    const have = optsEl ? [...optsEl.querySelectorAll(".tl-q-opt")].map((el) => el.textContent) : null;
    const changed = have === null ? want.length > 0 : (have.length !== want.length || have.some((t, j) => t !== want[j]));
    if (changed && typeof document !== "undefined" && typeof document.createElement === "function") {
      if (optsEl) optsEl.remove();
      if (want.length) {
        const div = document.createElement("div");
        div.className = "tl-q-opts";
        div.innerHTML = want.map((o) => `<span class="tl-q-opt">${esc(o)}</span>`).join("");
        const textEl = card.querySelector(".tl-q-text");
        if (textEl && textEl.parentNode) textEl.parentNode.insertBefore(div, textEl.nextSibling ?? null);
        else card.appendChild(div);
      }
    }
    // Answer row: lives INSIDE the card, never a disconnected message.
    let ansEl = card.querySelector(".tl-q-answer");
    if (status === "answered" && typeof effective.answer === "string" && effective.answer) {
      if (!ansEl && typeof document !== "undefined" && typeof document.createElement === "function") {
        ansEl = document.createElement("p");
        ansEl.className = "tl-q-answer";
        const anchor = card.querySelector(".tl-q-opts") ?? card.querySelector(".tl-q-text");
        if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(ansEl, anchor.nextSibling ?? null);
        else card.appendChild(ansEl);
      }
      tlSetText(ansEl, effective.answer);
    } else if (ansEl) ansEl.remove();
    tlSetText(card.querySelector(".tl-q-status"), tlQuestionStatusText({ status }));
  }
  return true;
}
// ---- end question live updates ----
